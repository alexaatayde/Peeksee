/**
 * P8 role-separation browser tests: ONE isolated backend serving the built PWA
 * on :3110 with its own SQLCipher database (backend/data-e2e-3110, git-ignored,
 * wiped on start). Mock camera, mock inference, no GPIO, SMTP unconfigured
 * (invitations stay queued: no email can leave). Synthetic accounts only.
 * Never points at a real Pi or a real database. Kills its child on exit.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const BACKEND_DIR = path.resolve(import.meta.dirname, '..', 'backend');
const PORT = 3110;
const dataDir = path.join(BACKEND_DIR, `data-e2e-${PORT}`);
fs.rmSync(dataDir, { recursive: true, force: true });
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith('SMTP_') || k === 'PI_BACKEND_URL') delete env[k];
const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
  cwd: BACKEND_DIR,
  env: {
    ...env,
    NODE_ENV: 'production',
    PORT: String(PORT),
    HARDWARE_MODE: 'mock',
    INFERENCE_MODE: 'mock',
    DB_PATH: path.join(dataDir, 'peeksee.db'),
    DATA_DIR: dataDir,
    DB_KEY: 'e2e-roles-db-key-0123456789abcdef',
    JWT_SECRET: 'e2e-roles-jwt-secret-0123456789abcdef',
    SUPERADMIN_EMAIL: 'superadmin@peeksee.local',
    SUPERADMIN_PASSWORD: 'superadmin123456',
    CLINIC_TIMEZONE: 'Asia/Manila',
    APP_BASE_URL: `http://127.0.0.1:${PORT}`,
    UNIT_CODE: 'PK01',
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const stop = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
process.on('exit', stop);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
child.on('exit', (code) => { if (code) console.error(`[e2e-roles] backend exited with ${code}`); process.exit(code ?? 0); });
