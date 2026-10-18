/**
 * E2E "CI mode" server farm: four isolated backend instances serving the
 * built PWA (frontend/dist) + API, one per forced-failure scenario:
 *
 *   3100  all mocks            — the happy-path integration test
 *   3101  MOCK_CAMERA_FAIL     — camera-error UI state
 *   3102  MOCK_PRINTER_FAIL    — printer-error UI state
 *   3103  INFERENCE_MODE=onnx  — sidecar/model-unavailable UI state
 *
 * Each instance gets its own SQLCipher DB. The frontend must be built first
 * (`npm run build --workspace frontend`). Kills its children on exit.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const BACKEND_DIR = path.resolve(import.meta.dirname, '..', 'backend');

const CONFIGS = [
  { port: 3100, env: {} },
  { port: 3101, env: { MOCK_CAMERA_FAIL: 'true' } },
  { port: 3102, env: { MOCK_PRINTER_FAIL: 'true' } },
  // No Python sidecar in CI: onnx mode against a dead port surfaces the
  // "vision sidecar not reachable" failure state (the backend's unit tests
  // cover the live-sidecar MODEL_UNAVAILABLE path with a fake sidecar).
  { port: 3103, env: { INFERENCE_MODE: 'onnx', SIDECAR_URL: 'http://127.0.0.1:9' } },
];

const children = [];

function startServer(cfg) {
  const dataDir = path.join(BACKEND_DIR, `data-e2e-${cfg.port}`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: BACKEND_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(cfg.port),
      DB_PATH: path.join(dataDir, 'peeksee.db'),
      DATA_DIR: dataDir,
      DB_KEY: 'e2e-db-key-0123456789abcdef',
      JWT_SECRET: 'e2e-jwt-secret-0123456789abcdef',
      SUPERADMIN_EMAIL: 'superadmin@peeksee.local',
      SUPERADMIN_PASSWORD: 'superadmin123456',
      LOG_LEVEL: 'warn',
      ...cfg.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[${cfg.port}] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[${cfg.port}] ${d}`));
  children.push(child);
  return child;
}

async function waitForHealth(port, timeoutMs = 90_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server on ${port} did not become healthy in time`);
}

function killAll() {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

const main = async () => {
  for (const cfg of CONFIGS) {
    const child = startServer(cfg);
    child.on('exit', (code) => {
      if (code !== null && code !== 0) console.error(`[${cfg.port}] exited with ${code}`);
    });
  }
  for (const cfg of CONFIGS) {
    await waitForHealth(cfg.port);
    console.log(`[e2e] http://127.0.0.1:${cfg.port} healthy`);
  }
  console.log('[e2e] all servers ready');
};

process.on('exit', killAll);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

main().catch((err) => {
  console.error(err.message);
  killAll();
  process.exit(1);
});
