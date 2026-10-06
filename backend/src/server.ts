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
import { seedSuperAdmin } from './seed/superadmin.js';
import { attachSocket } from './socket.js';

async function main(): Promise<void> {
  const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });
  const config = loadConfig();

  // Data dirs (captures live outside the static web root).
  fs.mkdirSync(path.resolve(config.DATA_DIR, 'captures'), { recursive: true });

  const db = openDatabase(config);
  const audit = createAuditService(db);
  await seedSuperAdmin(db, config, audit);
  const camera = createCameraService(config);
  const gpio = createGpioService(config);

  const app = createApp({ db, config, camera, gpio, audit, logger: pinoHttp({ logger }) });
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
      },
      'peeksee backend listening',
    );
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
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
