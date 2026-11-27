import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadBackendEnvFile } from '../src/lib/envFile.js';
import { loadConfig } from '../src/config.js';

const dirs: string[] = [];
function envFile(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-env-'));
  dirs.push(dir);
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, contents);
  return file;
}
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('backend/.env loading', () => {
  it('development: loads the file and lets it override the environment', () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'development', DB_KEY: 'from-shell' };
    expect(loadBackendEnvFile(envFile('DB_KEY=from-file\nPORT=4000\n'), env)).toBe('loaded');
    expect(env).toMatchObject({ DB_KEY: 'from-file', PORT: '4000' });
  });

  it('production (systemd NODE_ENV): refuses to start while backend/.env exists', () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', DB_KEY: 'pi-key' };
    expect(() => loadBackendEnvFile(envFile('DB_KEY=dev-key\n'), env)).toThrow(/Refusing to start.*NODE_ENV=production.*DB_KEY/);
    expect(env.DB_KEY).toBe('pi-key'); // untouched
  });

  it('production declared inside the file is refused too', () => {
    expect(() => loadBackendEnvFile(envFile('NODE_ENV=production\nDB_KEY=x\n'), {})).toThrow(/Refusing to start/);
  });

  it('production without the file starts normally', () => {
    expect(loadBackendEnvFile('/nonexistent/peeksee/.env', { NODE_ENV: 'production' })).toBe('absent');
  });
});

describe('SMTP settings are optional, all-or-nothing', () => {
  const base = { DB_KEY: 'k'.repeat(16), JWT_SECRET: 's'.repeat(16), SUPERADMIN_EMAIL: 'sa@peeksee.test', SUPERADMIN_PASSWORD: 'password-1' };
  it('starts with no SMTP settings (email off, messages queued)', () => {
    expect(loadConfig({ ...base }).SMTP_HOST).toBeUndefined();
  });
  it('starts with all five', () => {
    const smtp = { SMTP_HOST: 'h', SMTP_PORT: '587', SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_FROM: 'f@peeksee.test' };
    expect(loadConfig({ ...base, ...smtp }).SMTP_PORT).toBe(587);
  });
  it('refuses a partial set and names what is missing', () => {
    expect(() => loadConfig({ ...base, SMTP_HOST: 'h', SMTP_USER: 'u' })).toThrow(/Incomplete SMTP settings — missing: SMTP_PORT, SMTP_PASS, SMTP_FROM/);
  });
});
