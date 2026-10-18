import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pino } from 'pino';
import { pinoHttp } from 'pino-http';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { openDatabase } from './db/index.js';
import { createAuditService } from './services/auditService.js';
import { createCameraService } from './services/camera/index.js';
import { createGpioService } from './services/gpio/index.js';
import { createImageProcessingService } from './services/imageProcessingService.js';
import { createInferenceService } from './services/inferenceService.js';
import { createPrinterService } from './services/printerService.js';
import { createEmailService, startOutboxWorker } from './services/emailService.js';
import { seedSuperAdmin } from './seed/superadmin.js';
import { attachSocket } from './socket.js';

async function main(): Promise<void> {
  // Log redaction (Increment 4): credentials and cookies never reach the logs.
  const logger = pino({
    level: process.env.LOG_LEVEL ?? 'info',
    redact: {
      paths: [
        'req.headers.cookie',
        'req.headers.authorization',
        'req.headers["set-cookie"]',
        'res.headers["set-cookie"]',
        'req.body.password',
        'req.body.oldPassword',
        'req.body.newPassword',
        '*.password',
      ],
      censor: '[redacted]',
    },
  });
  const config = loadConfig();

  // Data dirs (captures live outside the static web root).
  fs.mkdirSync(path.resolve(config.DATA_DIR, 'captures'), { recursive: true });
  fs.mkdirSync(path.resolve(config.DATA_DIR, 'reports'), { recursive: true });

  const db = openDatabase(config);
  const audit = createAuditService(db);
  await seedSuperAdmin(db, config, audit);
  // MOCK_CAMERA_FAIL only shapes the mock provider; the real provider never sees it.
  const camera = createCameraService(config, config.HARDWARE_MODE === 'mock' ? { fail: config.MOCK_CAMERA_FAIL } : {});
  const gpio = createGpioService(config);
  const imageProcessing = createImageProcessingService(config);
  const inference = createInferenceService(config);
  const printer = createPrinterService(config);
  const email = createEmailService(db, config, audit);

  // SMTP startup check: log whether the relay is reachable. Missing settings
  // or an unreachable relay are warnings only — the app keeps running and
  // sign-up answers honestly that the email could not be sent. No SMTP
  // credentials are logged, only the host.
  const smtpCheck = await email.check();
  if (smtpCheck.ok) {
    logger.info({ smtpHost: config.SMTP_HOST }, 'SMTP reachable — verification emails can be sent');
  } else if (email.configured) {
    logger.warn({ smtpHost: config.SMTP_HOST, reason: smtpCheck.reason }, 'SMTP check failed — verification emails will queue and retry in the background');
  } else {
    // One clear warning naming exactly which variables are missing (the
    // reason is built by resolveSmtpSettings; never any values). The app
    // keeps running — sign-up answers honestly that no email was sent.
    logger.warn({ reason: smtpCheck.reason }, 'SMTP not configured — verification emails cannot be sent');
  }
  // Background retry for queued outbox rows (offline units catch up later).
  const outboxWorker = startOutboxWorker(email, (msg, extra) => logger.info(extra, msg));

  const app = createApp({ db, config, camera, gpio, imageProcessing, inference, printer, email, audit, logger: pinoHttp({ logger }) });
  const server = http.createServer(app);
  attachSocket(server, db, config);

  server.listen(config.PORT, () => {
    logger.info(
      {
        port: config.PORT,
        modes: {
          hardware: config.HARDWARE_MODE,
          inference: config.INFERENCE_MODE,
          printer: config.PRINTER_MODE,
          gpio: config.GPIO_MODE,
        },
        sidecar: config.SIDECAR_URL,
      },
      'peeksee backend listening',
    );
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    outboxWorker.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  // Boot failures: message only — no stack traces on the operator console by default.
  console.error(`peeksee backend failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
