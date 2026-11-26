import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { ApiError } from '../lib/ApiError.js';
import { getJsonSetting, getSetting, setJsonSetting, setSetting } from './systemSettings.js';

/**
 * System Settings (SuperAdmin Phase 5), stored in the existing system_settings
 * table. Each value takes effect as documented on the Settings screen:
 *  - sessionTimeoutMinutes → length of NEW sign-ins (config.JWT_EXPIRES_MINUTES)
 *  - minPasswordLength     → sign-up, new staff accounts and password changes
 *  - loginLockoutAttempts  → failed sign-ins per account per 15 min (0 = off)
 *  - patientSignup         → online patient registration on/off
 *  - captureTimerSeconds   → the screening workflow target
 *  - captureShots          → exposures per eye (config.CAPTURE_SHOTS)
 *  - autoPrintAfterRelease → print the patient sheet when results are released
 * Report branding: clinic name (system_settings.unit_name, also on the
 * Dashboard), address line and logo, drawn in the report PDF header.
 * "Hold results for review" is not a setting: release is always required.
 */

export interface PortalSettings {
  sessionTimeoutMinutes: 30 | 60 | 480;
  minPasswordLength: 8 | 10 | 12;
  loginLockoutAttempts: 0 | 5 | 10;
  patientSignup: boolean;
  captureTimerSeconds: 150 | 180;
  captureShots: 1 | 3;
  autoPrintAfterRelease: boolean;
}

export interface Branding {
  name: string | null;
  address: string | null;
  logo: { mime: 'image/png' | 'image/jpeg'; b64: string } | null;
}

const KEY = 'portal_settings';
export const LOCKOUT_WINDOW_MS = 15 * 60_000;

type RuntimeConfig = Pick<AppConfig, 'JWT_EXPIRES_MINUTES' | 'CAPTURE_SHOTS'>;

/** Values before anything is saved: the environment's, where it has one. */
function defaults(env: RuntimeConfig): PortalSettings {
  return {
    sessionTimeoutMinutes: ([30, 60, 480] as const).includes(env.JWT_EXPIRES_MINUTES as 30) ? (env.JWT_EXPIRES_MINUTES as 30 | 60 | 480) : 60,
    minPasswordLength: 8,
    loginLockoutAttempts: 0,
    patientSignup: true,
    captureTimerSeconds: 150,
    captureShots: env.CAPTURE_SHOTS === 1 ? 1 : 3,
    autoPrintAfterRelease: false,
  };
}

/** The environment values at start-up, before saved settings are applied. */
let envSnapshot: RuntimeConfig | null = null;

export function getPortalSettings(db: Database.Database, config?: RuntimeConfig): PortalSettings {
  const base = defaults(envSnapshot ?? config ?? { JWT_EXPIRES_MINUTES: 60, CAPTURE_SHOTS: 3 });
  return { ...base, ...(getJsonSetting<Partial<PortalSettings>>(db, KEY) ?? {}) };
}

export function hasSavedSettings(db: Database.Database): boolean {
  return getJsonSetting(db, KEY) !== null;
}

/** Start-up: saved values that live in config. */
export function applyPortalSettings(db: Database.Database, config: RuntimeConfig): void {
  envSnapshot ??= { JWT_EXPIRES_MINUTES: config.JWT_EXPIRES_MINUTES, CAPTURE_SHOTS: config.CAPTURE_SHOTS };
  if (!hasSavedSettings(db)) return;
  const s = getPortalSettings(db, config);
  config.JWT_EXPIRES_MINUTES = s.sessionTimeoutMinutes;
  config.CAPTURE_SHOTS = s.captureShots;
}

export function savePortalSettings(db: Database.Database, config: RuntimeConfig, next: PortalSettings): void {
  setJsonSetting(db, KEY, next);
  config.JWT_EXPIRES_MINUTES = next.sessionTimeoutMinutes;
  config.CAPTURE_SHOTS = next.captureShots;
}

/** Enforced server-side wherever a password is chosen. */
export function assertPasswordPolicy(db: Database.Database, password: string): void {
  const min = getPortalSettings(db).minPasswordLength;
  if (password.length < min) throw new ApiError(400, 'VALIDATION', `Password must be at least ${min} characters`);
}

export function assertPatientSignupOpen(db: Database.Database): void {
  if (!getPortalSettings(db).patientSignup) {
    throw new ApiError(403, 'SIGNUP_DISABLED', 'Online sign-up is turned off. Please register at the health center.');
  }
}

/* -------------------------------------------------------------- branding --- */

export function getBranding(db: Database.Database): Branding {
  return {
    name: getSetting(db, 'unit_name') || null,
    address: getSetting(db, 'report_address') || null,
    logo: getJsonSetting<Branding['logo']>(db, 'report_logo'),
  };
}

export function saveBranding(db: Database.Database, b: { name: string | null; address: string | null; logo?: Branding['logo'] }): void {
  // A cleared value is removed, so the Dashboard falls back to the facility name.
  const put = (key: string, value: string | null) =>
    value ? setSetting(db, key, value) : db.prepare(`DELETE FROM system_settings WHERE key = ?`).run(key);
  put('unit_name', b.name);
  put('report_address', b.address);
  if (b.logo !== undefined) setJsonSetting(db, 'report_logo', b.logo);
}
