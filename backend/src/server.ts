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
import { backfillPatientSheets } from './services/patientSheetBackfill.js';
import { createCameraService } from './services/camera/index.js';
import { createGpioService } from './services/gpio/index.js';
import { createImageProcessingService } from './services/imageProcessingService.js';
import { createInferenceService } from './services/inferenceService.js';
import { createPrinterService } from './services/printerService.js';
import { createEmailService, requeueUndelivered, startOutboxWorker } from './services/emailService.js';
import { applyStoredSmtpSettings } from './services/smtpSettings.js';
import { applyPendingRestore } from './services/backupService.js';
import { startBackupScheduler } from './services/backupScheduler.js';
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

  // A restore staged from the Backup screen is applied before the database opens.
  const restore = applyPendingRestore(config, (msg, extra) => console.log(`[restore] ${msg}`, extra ?? ''));
  if (restore) console.log(`[restore] ${restore.ok ? 'restored' : 'FAILED, original data kept'}: ${restore.backupId}${restore.error ? ` — ${restore.error}` : ''}`);
  const db = openDatabase(config);
  // SMTP settings saved from the SuperAdmin Email screen win over SMTP_* (Phase 4).
  const smtpSource = applyStoredSmtpSettings(db, config);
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
  // MOCK_CAMERA_FAIL only shapes the mock provider; the real provider never sees it
  // (and a failing real camera is reported, never replaced by mock frames).
  const camera = createCameraService(config, config.HARDWARE_MODE === 'mock' ? { fail: config.MOCK_CAMERA_FAIL } : {});
  const gpio = createGpioService(config);
  // A crash or power loss can leave an LED lit: start with both off.
  await gpio.shutdown?.();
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
      source: smtpSource,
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

  // Daily automatic backups (Backup & Restore → Automatic backups).
  const backupScheduler = startBackupScheduler(db, config, audit, (msg, extra) => logger.info(extra, msg));
  // After a restore is staged the process restarts; the swap runs at start-up.
  let restartForRestore: () => void = () => process.exit(EXIT_RESTART);
  const app = createApp({
    db, config, camera, gpio, imageProcessing, inference, printer, email, audit, logger: pinoHttp({ logger }),
    requestRestart: () => restartForRestore(),
  });
  const server = http.createServer(app);
  attachSocket(server, db, config);

  // Real vs simulated is never silent: a production unit running any mock
  // provider says so loudly at every start (results are labeled SIMULATED
  // and cannot be released to patients — see resultRelease.assertReleasable).
  if (config.NODE_ENV === 'production') {
    const mocked = Object.entries({
      HARDWARE_MODE: config.HARDWARE_MODE,
      INFERENCE_MODE: config.INFERENCE_MODE,
      GPIO_MODE: config.GPIO_MODE,
      PRINTER_MODE: config.PRINTER_MODE,
    })
      .filter(([, mode]) => mode === 'mock')
      .map(([key]) => key);
    if (mocked.length > 0) {
      logger.warn({ mocked }, 'PRODUCTION UNIT IS RUNNING MOCK PROVIDERS — captures/results are simulated and not clinical');
    }
  }
  if (config.HARDWARE_MODE === 'pi-camera-only') {
    logger.warn(
      'CAMERA-ONLY DEVELOPMENT MODE — real IMX219 camera, no illumination hardware, GPIO/LEDs never used. Every capture is marked "Development / Not for clinical use" and its results cannot be released.',
    );
  }
  if (config.CAMERA_TUNING_FILE || config.CAMERA_AWB_GAINS) {
    const tuning = {
      tuningFile: config.CAMERA_TUNING_FILE ?? '(camera default)',
      awbGains: config.CAMERA_AWB_GAINS ? config.CAMERA_AWB_GAINS.join(',') : '(automatic white balance)',
    };
    if (config.HARDWARE_MODE === 'mock') {
      logger.info(tuning, 'CAMERA_TUNING_FILE / CAMERA_AWB_GAINS are set but ignored: HARDWARE_MODE=mock');
    } else {
      logger.warn(
        tuning,
        'EXPERIMENTAL camera tuning active for preview and capture — values are not calibrated for the LED illumination/enclosure; image quality is not validated',
      );
    }
  }
  if (config.INFERENCE_MODE === 'onnx') {
    // Not fatal: the sidecar may still be starting. The UI shows the state.
    void inference.health().then((h) => {
      if (h === 'ok') logger.info('vision sidecar reachable, model loaded');
      else logger.warn({ code: h.code, error: h.error }, 'AI inference not ready — analysis will fail until the sidecar/model is available');
    });
  }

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
    // Released screenings from before patient sheets were generated at
    // release get their sheet once, in the background (released only;
    // services/patientSheetBackfill.ts).
    void backfillPatientSheets(db, config, audit)
      .then(({ generated, failed }) => {
        if (generated > 0 || failed > 0) {
          logger.info({ generated, failed }, 'patient information sheets generated for earlier released screenings');
        }
      })
      .catch((err: unknown) => logger.warn({ err }, 'patient information sheet backfill failed'));
  });

  const shutdown = (signal: string, exitCode = 0) => {
    logger.info({ signal }, 'shutting down');
    outboxWorker.stop();
    backupScheduler.stop();
    void gpio.shutdown?.();
    // Release the IMX219 (preview / still process) so a restart can open it.
    void camera.shutdown?.();
    server.close(() => {
      db.close();
      process.exit(exitCode);
    });
    setTimeout(() => process.exit(exitCode || 1), 5000).unref();
  };
  // Non-zero on purpose: systemd (Restart=on-failure) starts the backend again.
  restartForRestore = () => shutdown('restore staged — restarting to apply it', EXIT_RESTART);
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/** Exit code for "restart me" (restore staged); systemd restarts on any non-zero exit. */
const EXIT_RESTART = 75;

main().catch((err) => {
  // Boot failures: message only — no stack traces on the operator console by default.
  console.error(`peeksee backend failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
