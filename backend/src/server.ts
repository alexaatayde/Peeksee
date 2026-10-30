import './loadEnv.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pino } from 'pino';
import { pinoHttp } from 'pino-http';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { findUserByEmail, openDatabase } from './db/index.js';
import { createFileVault, findPlaintextFiles } from './lib/fileVault.js';
import { createAuditService } from './services/auditService.js';
import { createCameraService } from './services/camera/index.js';
import { createGpioService } from './services/gpio/index.js';
import { createImageProcessingService } from './services/imageProcessingService.js';
import { createInferenceService } from './services/inferenceService.js';
import { createPrinterService } from './services/printerService.js';
import { createEmailService, requeueUndelivered, startOutboxWorker } from './services/emailService.js';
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
  // Patient files (captures, derived images, report PDFs) are encrypted at
  // rest with a key derived from DB_KEY. Production refuses to run with any
  // unencrypted one left over; development warns.
  const plaintextFiles = findPlaintextFiles(createFileVault(config), config.DATA_DIR);
  if (plaintextFiles.length > 0) {
    const msg = `${plaintextFiles.length} unencrypted patient file(s) under ${config.DATA_DIR} — run "npm run files:encrypt"`;
    if (config.NODE_ENV === 'production') {
      logger.fatal({ count: plaintextFiles.length }, msg);
      process.exit(1);
    }
    logger.warn({ count: plaintextFiles.length }, msg);
  }
  const audit = createAuditService(db);
  await seedSuperAdmin(db, config, audit);
  // Startup only creates the SuperAdmin. If .env names dev test accounts that
  // are not in the database, every sign-in with them fails with
  // INVALID_CREDENTIALS — say so once, naming only the env variable.
  if (config.NODE_ENV !== 'production') {
    const missing = ['SEED_ADMIN_EMAIL', 'SEED_HEALTHWORKER_EMAIL', 'SEED_PATIENT_EMAIL'].filter((key) => {
      const value = process.env[key];
      return value && !findUserByEmail(db, value);
    });
    if (missing.length > 0) {
      logger.warn({ missing }, 'dev test accounts from .env are not in the database — run `npm run seed:dev` to create them');
    }
  }
  // MOCK_CAMERA_FAIL only shapes the mock provider; the real provider never sees it.
  const camera = createCameraService(config, config.HARDWARE_MODE === 'mock' ? { fail: config.MOCK_CAMERA_FAIL } : {});
  const gpio = createGpioService(config);
  const imageProcessing = createImageProcessingService(config);
  const inference = createInferenceService(config);
  const printer = createPrinterService(config);
  // Send/retry failures log the full SMTP error (code, responseCode,
  // response, command, message) through pino.
  const email = createEmailService(db, config, audit, (level, msg, extra) => logger[level](extra, msg));

  if (!email.configured) {
    // Optional: an offline unit runs without a relay. Registration and
    // sign-in do not depend on email; messages wait in the outbox.
    logger.warn('Email is OFF (no SMTP_* settings) — verification emails are queued and sent once SMTP is configured');
  } else {
    // Show which SMTP account is in use. Never logs the password itself,
    // only whether it is set.
    logger.info(
    {
      SMTP_HOST: config.SMTP_HOST,
      SMTP_PORT: config.SMTP_PORT,
      SMTP_SECURE: config.SMTP_PORT === 465,
      SMTP_USER: config.SMTP_USER,
      SMTP_FROM: config.SMTP_FROM,
      SMTP_PASS: { set: Boolean(config.SMTP_PASS) },
    },
    'SMTP settings in use',
    );
    // transporter.verify(): connects, upgrades with STARTTLS (587) or TLS
    // (465), and logs in. Not fatal: mail queues and retries, and with no
    // network it simply waits until the unit is online.
    const smtpCheck = await email.check();
    if (smtpCheck.ok) {
      logger.info('SMTP verify OK — logged in to the relay');
    } else {
      const offline = smtpCheck.failure?.stage === 'dns' || smtpCheck.failure?.stage === 'connect';
      logger[offline ? 'warn' : 'error'](
        { reason: smtpCheck.reason, ...smtpCheck.error, stage: smtpCheck.failure?.stage, hint: smtpCheck.failure?.hint },
        offline
          ? 'SMTP unreachable (offline?) — emails stay queued and are sent when the network returns'
          : 'SMTP verify FAILED — emails will queue and retry in the background',
      );
    }
  }
  // Emails that failed under an older config retry now with this one.
  const requeued = requeueUndelivered(db, config.EMAIL_VERIFICATION_TTL_MINUTES);
  if (requeued > 0) logger.info({ requeued }, 'undelivered emails re-queued for retry with current SMTP settings');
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
