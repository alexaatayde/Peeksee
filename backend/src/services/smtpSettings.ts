import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { decryptSecret, encryptSecret } from '../lib/secrets.js';
import { getJsonSetting, setJsonSetting } from './systemSettings.js';

/**
 * SMTP settings saved from the SuperAdmin Email screen (Phase 4). The SMTP_*
 * environment variables are the starting point; once a SuperAdmin saves
 * settings they are stored in system_settings (password encrypted, see
 * lib/secrets) and win over the environment, now and on later starts. The
 * email service reads them from config (emailService.reconfigure()).
 */

const KEY = 'smtp';
const SECRET_NAME = 'smtp.pass';

export interface StoredSmtp {
  host: string;
  port: number;
  user: string;
  from: string;
  passEnc: string;
  appBaseUrl: string | null;
  savedAt: string;
  savedBy: string;
}

type SmtpConfig = Pick<AppConfig, 'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_USER' | 'SMTP_PASS' | 'SMTP_FROM' | 'APP_BASE_URL' | 'DB_KEY'>;

export function storedSmtp(db: Database.Database): StoredSmtp | null {
  return getJsonSetting<StoredSmtp>(db, KEY);
}

/** Start-up: put saved settings into config. Returns where SMTP settings come from. */
export function applyStoredSmtpSettings(db: Database.Database, config: SmtpConfig): 'settings' | 'env' | 'none' {
  const saved = storedSmtp(db);
  if (saved) {
    let pass: string;
    try {
      pass = decryptSecret(config.DB_KEY, SECRET_NAME, saved.passEnc);
    } catch {
      // Wrong key or tampered value: fall back to the environment rather than guess.
      return config.SMTP_HOST ? 'env' : 'none';
    }
    config.SMTP_HOST = saved.host;
    config.SMTP_PORT = saved.port;
    config.SMTP_USER = saved.user;
    config.SMTP_PASS = pass;
    config.SMTP_FROM = saved.from;
    config.APP_BASE_URL = saved.appBaseUrl ?? undefined;
    return 'settings';
  }
  return config.SMTP_HOST ? 'env' : 'none';
}

export function saveSmtpSettings(
  db: Database.Database,
  config: SmtpConfig,
  next: { host: string; port: number; user: string; pass: string; from: string; appBaseUrl: string | null },
  savedBy: string,
): void {
  const record: StoredSmtp = {
    host: next.host,
    port: next.port,
    user: next.user,
    from: next.from,
    passEnc: encryptSecret(config.DB_KEY, SECRET_NAME, next.pass),
    appBaseUrl: next.appBaseUrl,
    savedAt: new Date().toISOString(),
    savedBy,
  };
  setJsonSetting(db, KEY, record);
  config.SMTP_HOST = next.host;
  config.SMTP_PORT = next.port;
  config.SMTP_USER = next.user;
  config.SMTP_PASS = next.pass;
  config.SMTP_FROM = next.from;
  config.APP_BASE_URL = next.appBaseUrl ?? undefined;
}

/** "p0***@gmail.com" — enough to recognise an address without exposing it. */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 1) return '***';
  const local = address.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length - 1) || 1)}***${address.slice(at)}`;
}
