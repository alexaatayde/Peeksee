import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { pinoHttp, type HttpLogger } from 'pino-http';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from './config.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { errorHandler } from './middleware/error.js';
import { createSameOriginGuard } from './middleware/sameOrigin.js';
import { createAuthRouter } from './routes/auth.js';
import { createAuditLogsRouter } from './routes/audit-logs.js';
import { createCameraRouter } from './routes/camera.js';
import { createDashboardRouter } from './routes/dashboard.js';
import { createGpioRouter } from './routes/gpio.js';
import { createMetaRouter } from './routes/meta.js';
import { createPatientsRouter } from './routes/patients.js';
import { createConsentsRouter } from './routes/consents.js';
import { createScreeningsRouter } from './routes/screenings.js';
import { createSettingsRouter } from './routes/settings.js';
import { createSyncRouter } from './routes/sync.js';
import { createUsersRouter } from './routes/users.js';
import { createAuditService, type AuditService } from './services/auditService.js';
import type { CameraService } from './services/camera/index.js';
import type { EmailService } from './services/emailService.js';
import type { GpioProvider } from './services/gpio/index.js';
import type { ImageProcessingProvider } from './services/imageProcessingService.js';
import type { InferenceProvider } from './services/inferenceService.js';
import type { PrinterProvider } from './services/printerService.js';
import { createPrintRouter } from './routes/print.js';

export interface AppDeps {
  db: Database.Database;
  config: AppConfig;
  camera: CameraService;
  gpio: GpioProvider;
  imageProcessing: ImageProcessingProvider;
  inference: InferenceProvider;
  printer: PrinterProvider;
  email: EmailService;
  audit?: AuditService;
  logger?: HttpLogger | false;
}

/** Assembles the Express app. Testable: inject db/camera/config; logger off in tests. */
export function createApp(deps: AppDeps): express.Express {
  const { db, config, camera, gpio, imageProcessing, inference, printer, email } = deps;
  const audit = deps.audit ?? createAuditService(db);
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', false);
  // Security headers (Increment 4). The CSP allows the styles the Stitch
  // layout carries inline and the data: images inside the vendored logo.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'img-src': ["'self'", 'data:', 'blob:'],
          'connect-src': ["'self'", 'ws:', 'wss:'],
          'font-src': ["'self'", 'data:'],
        },
      },
    }),
  );
  // CSRF for cookie auth: SameSite=Strict already scopes the cookie; this
  // guard rejects cross-origin mutating requests outright (Origin/Referer
  // must match the Host when present).
  app.use(createSameOriginGuard({ skip: (req) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' }));
  if (deps.logger !== false) {
    app.use(deps.logger ?? pinoHttp({ autoLogging: { ignore: (req) => req.url === '/api/health' } }));
  }
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  const { attachUser } = createAuthMiddleware(db, config);
  app.use(attachUser);

  app.use('/api/auth', createAuthRouter(db, config, audit, email));
  app.use('/api/camera', createCameraRouter(db, config, camera, audit));
  app.use('/api/gpio', createGpioRouter(db, config, gpio, audit));
  app.use('/api/consents', createConsentsRouter());
  app.use('/api/patients', createPatientsRouter(db, config, audit, email));
  app.use('/api/screenings', createScreeningsRouter(db, config, camera, gpio, imageProcessing, inference, printer, audit));
  app.use('/api/print', createPrintRouter(db, config, printer));
  app.use('/api/users', createUsersRouter(db, config, audit));
  app.use('/api/dashboard', createDashboardRouter(db, config));
  app.use('/api/audit-logs', createAuditLogsRouter(db, config, audit));
  app.use('/api/settings', createSettingsRouter(db, config, audit));
  app.use('/api/sync', createSyncRouter(db, config, audit));
  app.use('/api', createMetaRouter(db, config, camera, inference, printer));

  // Unknown API routes → 404 JSON (never fall through to static/markup).
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  // Production: serve the built PWA. In dev the Vite server proxies /api here.
  if (config.NODE_ENV === 'production') {
    const dist = path.resolve(process.cwd(), '..', 'frontend', 'dist');
    if (fs.existsSync(dist)) {
      app.use(express.static(dist));
      app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
    }
  }

  app.use(errorHandler);
  return app;
}
