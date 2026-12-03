import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { FirebaseService } from '../../firebase';
import * as jwt from 'jsonwebtoken';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class FirebaseAuthGuard implements CanActivate {
  constructor(
    private firebaseService: FirebaseService,
    private configService: ConfigService,
  ) {}

  /** Check if the token's jti has been added to the revokedTokens denylist (server-side logout). */
  private async isRevoked(jti: string | undefined): Promise<boolean> {
    if (!jti) return false;
    const firestore = this.firebaseService.firestore;
    if (!firestore) return false;
    try {
      const doc = await firestore.collection('revokedTokens').doc(jti).get();
      return doc.exists;
    } catch {
      // Fail open: a Firestore read failure should not block all requests
      return false;
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or invalid Authorization header');
    }

    const token = authHeader.split('Bearer ')[1];
    if (!token) {
      throw new UnauthorizedException('Token not provided');
    }

    const firebaseAuth = this.firebaseService.auth;
    if (firebaseAuth) {
      try {
        const decodedToken = await firebaseAuth.verifyIdToken(token);
        const ceoEmail = (this.configService.get<string>('CEO_EMAIL') || 'sereneflow27@gmail.com').toLowerCase();
        request.user = {
          uid: decodedToken.uid,
          email: decodedToken.email || '',
          name: decodedToken.name || decodedToken.email?.split('@')[0],
          avatar: null,
          role: (decodedToken.email || '').toLowerCase() === ceoEmail ? 'ceo' : 'user',
          isVerified: decodedToken.email_verified ?? true,
        };
        if (request.user.isVerified === false) {
          throw new UnauthorizedException('Email verification is required before using this account.');
        }
        return true;
      } catch (err) {
        // Re-throw real auth errors (e.g. isVerified check).
        // Only swallow Firebase token format failures to allow JWT fallback.
        if (err instanceof UnauthorizedException) throw err;
        // Fallback to local JWT token if Firebase token fails or in hybrid mode
      }
    }

    try {
      const secret = this.configService.get<string>('JWT_SECRET');
      if (!secret) {
        throw new UnauthorizedException('Server configuration error: JWT_SECRET not set.');
      }
      const decoded: any = jwt.verify(token, secret);
      const ceoEmail = (this.configService.get<string>('CEO_EMAIL') || 'sereneflow27@gmail.com').toLowerCase();

      // Check the server-side revocation denylist (populated by logout).
      // This prevents a stolen token from being used after the user logs out.
      if (await this.isRevoked(decoded.jti)) {
        throw new UnauthorizedException('Token has been revoked. Please sign in again.');
      }

      request.user = {
        uid: decoded.uid || decoded.sub,
        email: decoded.email,
        name: decoded.name || decoded.email?.split('@')[0],
        // Avatar is NOT stored in the JWT (large base64 would exceed HTTP/2 limits).
        // Fetched from Firestore on demand by profile/spaces services.
        avatar: null,
        role: (decoded.email || '').toLowerCase() === ceoEmail ? 'ceo' : 'user',
        isVerified: decoded.isVerified ?? true,
        // Expose jti so the logout handler can revoke this specific token.
        jti: decoded.jti,
      };
      if (request.user.isVerified === false) {
        throw new UnauthorizedException('Email verification is required before using this account.');
      }
      return true;
    } catch (e) {
      // Re-throw UnauthorizedException directly (e.g. revocation check, isVerified, missing secret).
      // Only wrap unknown errors as "Invalid or expired".
      if (e instanceof UnauthorizedException) throw e;
      throw new UnauthorizedException('Invalid or expired authentication token');
    }
  }
}
