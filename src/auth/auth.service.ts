import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FirebaseService } from '../firebase';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { VerifyEmailDto, ResendVerificationDto } from './dto/verify-email.dto';
import * as bcrypt from 'bcrypt';
import * as jwt from 'jsonwebtoken';
import * as nodemailer from 'nodemailer';
import { randomInt } from 'node:crypto';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private firebaseService: FirebaseService,
    private configService: ConfigService,
  ) {}

  private async sendEmail(to: string, subject: string, html: string) {
    const smtpHost = this.configService.get<string>('SMTP_HOST') || 'smtp.gmail.com';
    const smtpPort = parseInt(this.configService.get<string>('SMTP_PORT') || '587', 10);
    const smtpUser = this.configService.get<string>('SMTP_USER') || 'sereneflow27@gmail.com';
    let smtpPass = this.configService.get<string>('SMTP_PASS') || this.configService.get<string>('SMTP_PASS_LOCAL');
    if (smtpPass) {
      smtpPass = smtpPass.replace(/\s+/g, '');
    }

    const isProduction =
      process.env.NODE_ENV === 'production' ||
      process.env.APP_ENV === 'prod' ||
      process.env.GCLOUD_PROJECT === 'sereneflow-prod-bb1c6';

    if (smtpPass) {
      try {
        const transporter = nodemailer.createTransport({
          host: smtpHost,
          port: smtpPort,
          secure: smtpPort === 465,
          auth: { user: smtpUser, pass: smtpPass },
        });
        await transporter.sendMail({
          from: `"Serene Flow" <${smtpUser}>`,
          to,
          subject,
          html,
        });
        this.logger.log(`Email sent successfully to ${to} from ${smtpUser}`);
      } catch (err: any) {
        this.logger.error(`Error sending email to ${to}: ${err.message}`);
        throw new Error(`Unable to send ${subject} email to ${to}`);
      }
    } else if (isProduction) {
      // In production, missing SMTP credentials must never silently succeed.
      // A user who signed up but never received a verification email is stuck
      // with an unusable account. Throw so the caller can surface the error.
      this.logger.error('[SMTP] SMTP_PASS_LOCAL is not configured. Email delivery is not possible.');
      throw new Error('Email delivery is not configured. Please contact support at sereneflow27@gmail.com.');
    } else {
      // Local development only: log the mock and continue.
      this.logger.log(`[Email Mock - ${smtpUser}] To: ${to} | Subject: ${subject}`);
    }
  }

  private generateToken(payload: object): string {
    const secret = this.configService.get<string>('JWT_SECRET');
    if (!secret) {
      throw new Error('JWT_SECRET environment variable is not set. Cannot issue tokens.');
    }
    // Add a unique jti (JWT ID) so the token can be revoked on logout
    // by adding its jti to the Firestore revokedTokens collection.
    const jti = Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
    // 24-hour TTL — short enough to limit stolen-token exposure without
    // requiring frequent re-authentication for active users.
    return jwt.sign({ ...payload as object, jti }, secret, { expiresIn: '24h' });
  }

  /** Check if a token has been explicitly revoked (server-side logout). */
  async isTokenRevoked(jti: string): Promise<boolean> {
    if (!jti) return false;
    const firestore = this.firebaseService.firestore;
    if (!firestore) return false;
    try {
      const doc = await firestore.collection('revokedTokens').doc(jti).get();
      return doc.exists;
    } catch {
      // If Firestore check fails, fail open (don't block all logins)
      return false;
    }
  }

  async signup(dto: SignupDto) {
    const email = dto.email.toLowerCase().trim();
    const firestore = this.firebaseService.firestore;
    const ceoEmail = this.configService.get<string>('CEO_EMAIL') || 'sereneflow27@gmail.com';
    const role = email === ceoEmail.toLowerCase() ? 'ceo' : 'user';

    let existingUser: any = null;

    if (firestore) {
      const userRef = firestore.collection('users').doc(email);
      const doc = await userRef.get();
      if (doc.exists) {
        existingUser = doc.data();
      }
    } else {
      const users = this.firebaseService.getCollection('users');
      existingUser = users.get(email);
    }

    if (existingUser) {
      throw new ConflictException('An account with this email address already exists.');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 10);
    const verificationCode = randomInt(100000, 1_000_000).toString();
    const uid = 'usr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);

    const newUser = {
      uid,
      email,
      name: dto.name,
      avatar: dto.avatar || null,
      password: hashedPassword,
      isVerified: false,
      verificationCode,
      role,
      logins: 1,
      lastActive: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };

    if (firestore) {
      await firestore.collection('users').doc(email).set(newUser);
      // Also sync to Firebase Auth if initialized
      if (this.firebaseService.auth) {
        try {
          await this.firebaseService.auth.createUser({
            uid,
            email,
            password: dto.password,
            displayName: dto.name,
            emailVerified: false,
          });
        } catch (e) {
          // ignore sync duplicate error if exists
        }
      }
    } else {
      const users = this.firebaseService.getCollection('users');
      users.set(email, newUser);
    }

    // Send verification email
    try {
      await this.sendEmail(
        email,
        'Verify Your Serene Flow Account',
        `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;color:#1a1a2e">
<h2 style="color:#5C3A9F">Welcome to Serene Flow, ${dto.name}!</h2>
<p>Your email verification code is:</p>
<p style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#5C3A9F">${verificationCode}</p>
<p>Enter this code in the app to activate your account. It expires in 24 hours.</p>
<hr style="border:none;border-top:1px solid #eee;margin:24px 0"/>
<p style="font-size:11px;color:#999">This email was sent because you created a Serene Flow account. If you did not sign up, you can safely ignore this email. Serene Flow sends only transactional emails (account security codes). To delete your account and stop all emails, sign in and go to Profile → Delete Account, or email <a href="mailto:sereneflow27@gmail.com">sereneflow27@gmail.com</a>.</p>
</div>`,
      );
    } catch (e: any) {
      this.logger.warn(`Could not send verification email to ${email}: ${e.message}`);
    }

    const token = this.generateToken({ uid, email, role, isVerified: false });

    return {
      message: 'Account created successfully. Please verify your email.',
      token,
      user: {
        uid,
        email,
        name: dto.name,
        avatar: newUser.avatar,
        role,
        isVerified: false,
        lastActive: newUser.lastActive,
      },
    };
  }

  async login(dto: LoginDto) {
    const email = dto.email.toLowerCase().trim();
    const firestore = this.firebaseService.firestore;
    let user: any = null;

    if (firestore) {
      const doc = await firestore.collection('users').doc(email).get();
      if (doc.exists) {
        user = doc.data();
      }
    } else {
      const users = this.firebaseService.getCollection('users');
      user = users.get(email);
    }

    if (!user) {
      throw new UnauthorizedException('Invalid email or password credentials');
    }

    const isMatch = await bcrypt.compare(dto.password, user.password);
    if (!isMatch) {
      throw new UnauthorizedException('Invalid email or password credentials');
    }

    // Update logins count and last active timestamp
    user.logins = (user.logins || 0) + 1;
    user.lastActive = new Date().toISOString();

    if (firestore) {
      await firestore.collection('users').doc(email).update({
        logins: user.logins,
        lastActive: user.lastActive,
      });
    } else {
      const users = this.firebaseService.getCollection('users');
      users.set(email, user);
    }

    const ceoEmail = this.configService.get<string>('CEO_EMAIL') || 'sereneflow27@gmail.com';
    const role = email === ceoEmail.toLowerCase() ? 'ceo' : 'user';

    // Keep the stored role aligned with the configured CEO account so an old
    // CEO address cannot retain privileges after the account is changed.
    if (user.role !== role) {
      user.role = role;
      if (firestore) {
        await firestore.collection('users').doc(email).update({ role });
      } else {
        this.firebaseService.getCollection('users').set(email, user);
      }
    }

    const token = this.generateToken({
      uid: user.uid,
      email: user.email,
      name: user.name,
      role,
      isVerified: user.isVerified,
    });

    return {
      message: 'Logged in successfully',
      token,
      user: {
        uid: user.uid,
        email: user.email,
        name: user.name,
        avatar: user.avatar || null,
        role,
        isVerified: user.isVerified,
        logins: user.logins,
        lastActive: user.lastActive,
      },
    };
  }

  async logout(userPayload: any) {
    const firestore = this.firebaseService.firestore;
    // Revoke the token by writing its jti to the denylist.
    // The auth guard checks this on every request.
    const jti = userPayload?.jti;
    if (jti && firestore) {
      try {
        const expiresAt = new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString(); // 25h (1h past token TTL)
        await firestore.collection('revokedTokens').doc(jti).set({
          jti,
          userEmail: userPayload.email || null,
          revokedAt: new Date().toISOString(),
          // Store expiry so a Firestore TTL policy can auto-delete stale entries
          expiresAt,
        });
      } catch (err: any) {
        this.logger.warn(`Could not revoke token jti=${jti}: ${err.message}`);
      }
    }
    return { message: 'Logged out successfully' };
  }

  async forgotPassword(dto: ForgotPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    const firestore = this.firebaseService.firestore;
    let user: any = null;

    if (firestore) {
      const doc = await firestore.collection('users').doc(email).get();
      if (doc.exists) user = doc.data();
    } else {
      user = this.firebaseService.getCollection('users').get(email);
    }

    // Do not reveal whether an account exists.
    if (!user) {
      return { message: 'If an account with that email exists, a password reset code has been sent.' };
    }

    const resetCode = randomInt(100000, 1_000_000).toString();
    const resetCodeExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    if (firestore) {
      await firestore.collection('users').doc(email).update({ resetCode, resetCodeExpiresAt });
    } else {
      user.resetCode = resetCode;
      user.resetCodeExpiresAt = resetCodeExpiresAt;
      this.firebaseService.getCollection('users').set(email, user);
    }

    try {
      await this.sendEmail(
        email,
        'Serene Flow - Reset Your Password',
        `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;color:#1a1a2e">
<h2 style="color:#5C3A9F">Password Reset Request</h2>
<p>Your 6-digit password reset code is:</p>
<p style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#5C3A9F">${resetCode}</p>
<p>This code expires in <strong>1 hour</strong>. If you did not request a password reset, you can safely ignore this email — your password has not been changed.</p>
<hr style="border:none;border-top:1px solid #eee;margin:24px 0"/>
<p style="font-size:11px;color:#999">Serene Flow sends only transactional account security emails. To delete your account and stop all emails, sign in and go to Profile → Delete Account, or email <a href="mailto:sereneflow27@gmail.com">sereneflow27@gmail.com</a>.</p>
</div>`,
      );
    } catch (e: any) {
      this.logger.error(`Could not send password reset email to ${email}: ${e.message}`);
      throw new Error(
        'We were unable to deliver the reset email. Please check that your email address is correct and try again.',
      );
    }

    return { message: 'Password reset code sent successfully.' };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const email = dto.email.toLowerCase().trim();
    const firestore = this.firebaseService.firestore;
    let user: any = null;

    if (firestore) {
      const doc = await firestore.collection('users').doc(email).get();
      if (doc.exists) user = doc.data();
    } else {
      user = this.firebaseService.getCollection('users').get(email);
    }

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const expiresAt = user.resetCodeExpiresAt ? new Date(user.resetCodeExpiresAt).getTime() : 0;
    if (user.resetCode !== dto.code || !expiresAt || Date.now() > expiresAt) {
      throw new BadRequestException('Invalid or expired reset code');
    }

    const hashedPassword = await bcrypt.hash(dto.newPassword, 10);

    if (firestore) {
      await firestore.collection('users').doc(email).update({
        password: hashedPassword,
        resetCode: null,
        resetCodeExpiresAt: null,
      });
    } else {
      user.password = hashedPassword;
      delete user.resetCode;
      delete user.resetCodeExpiresAt;
      this.firebaseService.getCollection('users').set(email, user);
    }

    return { message: 'Password updated successfully. You can now log in with your new password.' };
  }

  async verifyEmail(dto: VerifyEmailDto) {
    const email = dto.email.toLowerCase().trim();
    const firestore = this.firebaseService.firestore;
    let user: any = null;

    if (firestore) {
      const doc = await firestore.collection('users').doc(email).get();
      if (doc.exists) user = doc.data();
    } else {
      user = this.firebaseService.getCollection('users').get(email);
    }

    if (!user) {
      throw new NotFoundException('Account not found');
    }

    if (user.isVerified) {
      throw new BadRequestException('Account email is already verified');
    }

    // Never accept a fixed or fallback verification code.
    if (user.verificationCode !== dto.code) {
      throw new BadRequestException('Invalid verification code');
    }

    user.isVerified = true;
    delete user.verificationCode;

    if (firestore) {
      await firestore.collection('users').doc(email).update({ isVerified: true, verificationCode: null });
      if (this.firebaseService.auth && user.uid) {
        try {
          await this.firebaseService.auth.updateUser(user.uid, { emailVerified: true });
        } catch {
          // Custom Firestore/JWT auth remains authoritative if Firebase Auth sync is unavailable.
        }
      }
    } else {
      this.firebaseService.getCollection('users').set(email, user);
    }

    const token = this.generateToken({
      uid: user.uid,
      email: user.email,
      name: user.name,
      role: user.role,
      isVerified: true,
    });

    return {
      message: 'Email verified successfully',
      token,
      user: {
        uid: user.uid,
        email: user.email,
        name: user.name,
        avatar: user.avatar || null,
        role: user.role,
        isVerified: true,
        logins: user.logins || 1,
        lastActive: user.lastActive,
        createdAt: user.createdAt,
      },
    };
  }

  async resendVerification(dto: ResendVerificationDto) {
    const email = dto.email.toLowerCase().trim();
    const firestore = this.firebaseService.firestore;
    let user: any = null;

    if (firestore) {
      const doc = await firestore.collection('users').doc(email).get();
      if (doc.exists) user = doc.data();
    } else {
      user = this.firebaseService.getCollection('users').get(email);
    }

    if (!user) {
      throw new NotFoundException('User account not found');
    }

    if (user.isVerified) {
      return { message: 'Account email is already verified' };
    }

    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
    user.verificationCode = verificationCode;

    if (firestore) {
      await firestore.collection('users').doc(email).update({ verificationCode });
    } else {
      this.firebaseService.getCollection('users').set(email, user);
    }

    await this.sendEmail(
      email,
      'Resent Email Verification Code - Serene Flow',
      `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;color:#1a1a2e">
<h2 style="color:#5C3A9F">Your new verification code</h2>
<p style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#5C3A9F">${verificationCode}</p>
<p>Enter this code in the Serene Flow app to verify your email address.</p>
<hr style="border:none;border-top:1px solid #eee;margin:24px 0"/>
<p style="font-size:11px;color:#999">Serene Flow sends only transactional account security emails. To delete your account and stop all emails, sign in and go to Profile → Delete Account, or email <a href="mailto:sereneflow27@gmail.com">sereneflow27@gmail.com</a>.</p>
</div>`,
    );

    return { message: 'Verification email resent successfully' };
  }
}
