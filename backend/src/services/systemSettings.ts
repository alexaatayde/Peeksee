import type Database from 'better-sqlite3-multiple-ciphers';

/** Read/write helpers for the key-value system_settings table (001_init). */

export function getSetting(db: Database.Database, key: string): string | null {
  return (db.prepare(`SELECT value FROM system_settings WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null;
}

export function setSetting(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value);
}

export function getJsonSetting<T>(db: Database.Database, key: string): T | null {
  const raw = getSetting(db, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function setJsonSetting(db: Database.Database, key: string, value: unknown): void {
  setSetting(db, key, JSON.stringify(value));
}
