import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import express from 'express';
import { ValidationPipe, Logger } from '@nestjs/common';
import { setupSwagger } from './swagger';
import { RequestLoggingInterceptor } from './common/interceptors/request-logging.interceptor';

const startupLogger = new Logger('CloudFunction');
const jwtSecret = defineSecret('JWT_SECRET');
const smtpPassword = defineSecret('SMTP_PASS_LOCAL');
const swaggerPassword = defineSecret('SWAGGER_PASSWORD');

let nestServer: express.Express;

export const createNestServer = async (expressInstance: express.Express) => {
  const app = await NestFactory.create(
    AppModule,
    new ExpressAdapter(expressInstance),
  );

  app.enableCors({
    origin: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // Structured request logging — latency, status, path. Cloud Logging auto-collects.
  app.useGlobalInterceptors(new RequestLoggingInterceptor());

  setupSwagger(app);

  await app.init();
};

// Export Firebase Cloud Function 'api' with lazy loading to prevent discovery timeouts
export const api = onRequest(
  {
    region: 'us-central1',
    timeoutSeconds: 60,
    secrets: [jwtSecret, smtpPassword, swaggerPassword],
    // 256MB memory — NestJS + Firebase Admin SDK needs headroom above the 128MB default.
    memory: '256MiB',
    // Cap instances to protect Firestore quota under load spikes.
    maxInstances: 10,
  },
  async (req, res) => {
    // Firebase Functions only exposes bound secrets during invocation. Load it
    // before Nest ConfigModule initializes, and never start without it.
    try {
      const requiredSecrets = [
        ['JWT_SECRET', jwtSecret.value()],
        ['SMTP_PASS_LOCAL', smtpPassword.value()],
        ['SWAGGER_PASSWORD', swaggerPassword.value()],
      ] as const;
      for (const [name, value] of requiredSecrets) {
        if (!value) throw new Error(`${name} is empty`);
        process.env[name] = value;
      }
    } catch {
      startupLogger.error(
        '[SECURITY] A required Firebase secret is unavailable. Refusing to start the API.',
      );
      res.status(500).send('Server configuration error.');
      return;
    }

    if (!nestServer) {
      nestServer = express();
      await createNestServer(nestServer);
    }
    // Handle both /api prefix and direct path requests seamlessly
    if (req.url.startsWith('/api/') || req.url === '/api') {
      req.url = req.url.replace(/^\/api/, '') || '/';
    }
    return nestServer(req, res);
  },
);

// ============================================================
// SCHEDULED CLEANUP — purge expired revoked tokens daily.
// Runs at 03:00 UTC (low-traffic window). Each entry has
// expiresAt = logout time + 25h, so tokens older than 48h are
// always safe to delete.
// ============================================================
export const cleanupRevokedTokens = onSchedule(
  {
    region: 'us-central1',
    schedule: '0 3 * * *',
    timeoutSeconds: 120,
    memory: '128MiB',
  },
  async (event) => {
    const { getFirestore } = await import('firebase-admin/firestore');
    const { initializeApp, getApps, cert } = await import('firebase-admin/app');

    let db;
    const apps = getApps();
    if (apps.length > 0) {
      db = getFirestore(apps[0]);
    } else {
      const app = initializeApp({
        projectId: process.env.GOOGLE_PROJECT_ID || 'sereneflow-prod-bb1c6',
      });
      db = getFirestore(app);
    }

    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const snap = await db
      .collection('revokedTokens')
      .where('expiresAt', '<', cutoff)
      .get();

    if (snap.size === 0) {
      return;
    }

    const batch = db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
    console.log(`[cleanupRevokedTokens] Deleted ${snap.size} expired entries.`);
  },
);
