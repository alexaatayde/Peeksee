import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { applyUnitCode } from './displayIds.js';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/** Escape a string for safe embedding in a SQL pragma value (single quotes doubled). */
function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function openDatabase(
  config: Pick<AppConfig, 'DB_PATH' | 'DB_KEY'> & { UNIT_CODE?: string },
  opts: { readonly?: boolean } = {},
): Database.Database {
  if (!config.DB_PATH.startsWith('file:') && !opts.readonly) {
    const dir = path.dirname(path.resolve(config.DB_PATH));
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new Database(config.DB_PATH, { readonly: opts.readonly === true });
  try {
    // Cipher BEFORE key: SQLite3MultipleCiphers interprets `key` under the
    // codec that is active at the time (default = ChaCha20/sqleet), so the
    // sqlcipher codec must be selected first. sqlQuote doubles single
    // quotes, so any quote in the passphrase survives the pragma string.
    db.pragma('cipher = sqlcipher');
    db.pragma(`key = ${sqlQuote(config.DB_KEY)}`);
    db.pragma('foreign_keys = ON');
    // Prove the key actually worked: any read fails immediately with a wrong key.
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    migrate(db);
    // Unit code for display Patient IDs (and one-time P### conversion).
    if (config.UNIT_CODE && !opts.readonly) applyUnitCode(db, config.UNIT_CODE);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Applies numbered .sql files in order; tracks them in schema_migrations. */
export function migrate(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied = new Set(
    (db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name),
  );

  const insert = db.prepare('INSERT INTO schema_migrations (name) VALUES (?)');
  // FK enforcement is off while migrations run (table rebuilds like 003 must
  // be able to drop parents with live child rows); it is re-enabled and
  // validated immediately after.
  const fkWasOn = (db.pragma('foreign_keys', { simple: true }) as number) === 1;
  if (fkWasOn) db.pragma('foreign_keys = OFF');
  try {
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      const run = db.transaction(() => {
        db.exec(sql);
        insert.run(file);
      });
      run();
    }
  } finally {
    if (fkWasOn) {
      db.pragma('foreign_keys = ON');
      const violations = db.pragma('foreign_key_check') as { table: string; rowid: number }[];
      if (violations.length > 0) {
        throw new Error(`foreign_key_check failed after migrations: ${JSON.stringify(violations.slice(0, 3))}`);
      }
    }
  }
}

export interface UserRow {
  id: number;
  email: string;
  password_hash: string;
  full_name: string;
  phone: string | null;
  role: string;
  status: string;
  facility_id: number | null;
  patient_id: number | null;
  last_login_at: string | null;
  /** Patient email verification (migration 007): 0 = unverified, 1 = verified
   *  (via the emailed link or an Admin manual override). */
  email_verified: number;
  email_verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export function findUserByEmail(db: Database.Database, email: string): UserRow | undefined {
  return db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email) as UserRow | undefined;
}

export function findUserById(db: Database.Database, id: number): UserRow | undefined {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
}

export interface PublicUser {
  id: number;
  email: string;
  fullName: string;
  phone: string | null;
  role: string;
  status: string;
  facilityCode: string | null;
  lastLoginAt: string | null;
}

export function toPublicUser(row: UserRow, facilityCode?: string | null): PublicUser {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    status: row.status,
    facilityCode: facilityCode ?? null,
    lastLoginAt: row.last_login_at,
  };
}

/** Public shape with the facility code resolved from facilities. */
export function toPublicUserResolved(db: Database.Database, row: UserRow): PublicUser {
  const facilityCode =
    row.facility_id != null
      ? (db.prepare('SELECT code FROM facilities WHERE id = ?').get(row.facility_id) as
          | { code: string }
          | undefined)?.code
      : null;
  return toPublicUser(row, facilityCode);
}
