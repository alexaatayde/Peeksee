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
  const readonly = opts.readonly === true;
  let db = openKeyed(config.DB_PATH, config.DB_KEY, readonly, SQLCIPHER_4);
  if (!db) {
    // Not readable as standard SQLCipher 4: maybe a file written before the
    // `legacy = 4` fix (SQLite3MC-only variant). Convert it once.
    db = openKeyed(config.DB_PATH, config.DB_KEY, readonly, SQLITE3MC_DEFAULT);
    if (!db) {
      // Wrong key (or not a database at all) under both formats.
      throw new Error('Cannot open database: wrong DB_KEY or not a SQLCipher database');
    }
    if (!readonly) db = convertToSqlcipher4(db, config.DB_PATH, config.DB_KEY);
  }
  try {
    db.pragma('foreign_keys = ON');
    migrate(db);
    // Unit code for display Patient IDs (and one-time P### conversion).
    if (config.UNIT_CODE && !opts.readonly) applyUnitCode(db, config.UNIT_CODE);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * SQLite3MultipleCiphers' sqlcipher codec. `legacy = 4` gives files that
 * standard SQLCipher 4 tools (DB Browser for SQLCipher, the sqlcipher CLI)
 * open with "SQLCipher 4 defaults". The library default (`legacy = 0`) is a
 * variant only SQLite3MC can read — earlier databases were written that way.
 */
export const SQLCIPHER_4 = 4;
const SQLITE3MC_DEFAULT = 0;

/**
 * Opens the file with the sqlcipher codec at the given legacy level and
 * proves the key works with a read. Returns null if the file is not readable
 * that way (wrong key or other format); other errors are thrown.
 */
export function openKeyed(dbPath: string, key: string, readonly: boolean, legacy: number): Database.Database | null {
  const db = new Database(dbPath, { readonly });
  try {
    // Cipher and its settings BEFORE key: SQLite3MC applies `key` under the
    // codec configured at that moment (default = ChaCha20). sqlQuote doubles
    // single quotes, so any quote in the passphrase survives the pragma.
    db.pragma('cipher = sqlcipher');
    db.pragma(`legacy = ${legacy}`);
    db.pragma(`key = ${sqlQuote(key)}`);
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return db;
  } catch (err) {
    db.close();
    if ((err as { code?: string }).code === 'SQLITE_NOTADB') return null;
    throw err;
  }
}

/**
 * One-time conversion of an old-format file to standard SQLCipher 4, same
 * key. Keeps the original (still encrypted) next to it as a backup first.
 */
function convertToSqlcipher4(db: Database.Database, dbPath: string, key: string): Database.Database {
  const onDisk = !dbPath.startsWith('file:') && dbPath !== ':memory:';
  let backupPath: string | null = null;
  if (onDisk) {
    // Fold any WAL content into the main file so the copy is complete.
    db.pragma('wal_checkpoint(TRUNCATE)');
    backupPath = `${dbPath}.pre-sqlcipher4-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    fs.copyFileSync(dbPath, backupPath, fs.constants.COPYFILE_EXCL);
  }
  db.pragma('cipher = sqlcipher');
  db.pragma(`legacy = ${SQLCIPHER_4}`);
  db.pragma(`rekey = ${sqlQuote(key)}`);
  db.close();

  const converted = openKeyed(dbPath, key, false, SQLCIPHER_4);
  if (!converted) {
    throw new Error(
      `Database conversion to SQLCipher 4 failed${backupPath ? `; original kept at ${backupPath}` : ''}`,
    );
  }
  console.warn(
    `[db] converted ${dbPath} to standard SQLCipher 4 format${backupPath ? ` (backup: ${backupPath})` : ''}`,
  );
  return converted;
}

/** The migration files this build knows, in order (backup schema checks). */
export function migrationFiles(): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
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
  /** Migration 015: 1 = the next sign-in must set a new password. */
  must_change_password: number;
  /** Migration 015: when the temporary password from a reset stops working (ISO 8601); NULL = none. */
  temp_password_expires_at: string | null;
  /** Migration 021: a requested new email awaiting verification (patients); NULL = none. */
  pending_email?: string | null;
  /** Migration 026: Health Worker clinic role; NULL = not assigned (no clinic access). */
  subrole?: string | null;
  /** Migration 026: display only, never used for authorization. */
  professional_title?: string | null;
  subrole_assigned_at?: string | null;
  subrole_assigned_by?: number | null;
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
  /** True after a password reset with "require change": the client must
   *  send the user to the change-password screen. */
  mustChangePassword: boolean;
  /** Requested new email awaiting verification (patients, audit M1); null = none. */
  pendingEmail: string | null;
  /** Health Worker clinic role ('secretary' | 'doctor'); null = not assigned or not a Health Worker. */
  subrole: string | null;
  /** Display metadata only. */
  professionalTitle: string | null;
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
    mustChangePassword: row.must_change_password === 1,
    // A new address the account owner has not confirmed yet (audit M1).
    pendingEmail: row.pending_email ?? null,
    subrole: row.subrole ?? null,
    professionalTitle: row.professional_title ?? null,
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
