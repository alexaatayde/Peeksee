import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import { execFileSync } from 'node:child_process';
import { migrate, openDatabase } from '../src/db/index.js';
import { makeTestConfig } from './helpers.js';

const hasSqlcipherCli = (() => {
  try {
    execFileSync('sqlcipher', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** True if the file opens with the sqlcipher codec at this legacy level. */
function openRaw(dbPath: string, key: string, legacy: number): boolean {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.pragma('cipher = sqlcipher');
    db.pragma(`legacy = ${legacy}`);
    db.pragma(`key = '${key}'`);
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** Runs migrations on an old-format (legacy = 0) file without converting it. */
function openRawMigrate(config: { DB_PATH: string; DB_KEY: string }): void {
  const db = new Database(config.DB_PATH);
  db.pragma('cipher = sqlcipher');
  db.pragma('legacy = 0');
  db.pragma(`key = '${config.DB_KEY}'`);
  migrate(db);
  db.close();
}

describe('SQLCipher database', () => {
  it('applies migrations idempotently and stores data encrypted', () => {
    const config = makeTestConfig();
    const db = openDatabase(config);
    db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status) VALUES (?, ?, ?, ?, 'active')`).run(
      'enc@test.local',
      'hash',
      'Enc User',
      'admin',
    );
    db.close();

    // Second open with the key: migrations must not re-run, data must be there.
    const db2 = openDatabase(config);
    const migrations = db2.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[];
    expect(migrations.map((m) => m.name)).toEqual([
      '001_init.sql',
      '002_patient_registrations.sql',
      '003_patients_screenings.sql',
      '004_ai_results_reports_print.sql',
      '005_sessions.sql',
      '006_email_verification.sql',
      '007_email_verification.sql',
      '008_auto_patient_id.sql',
      '009_results_release.sql',
      '010_patient_uuid_display_id.sql',
      '011_consents.sql',
      '012_link_codes.sql',
      '013_capture_source.sql',
      '014_appointments.sql',
      '015_password_reset.sql',
      '016_session_devices.sql',
      '017_facility_details.sql',
      '018_consent_notices.sql',
      '019_ai_result_capture_group.sql',
      '020_consent_request_id.sql',
      '021_pending_email.sql',
      '022_patient_version.sql',
      '023_screening_appointment.sql',
      '024_one_active_screening.sql',
      '025_camera_only_capture_source.sql',
      '026_healthworker_subrole.sql',
      '027_email_outbox_purpose.sql',
      '028_patient_registration_source.sql',
      '029_appointment_no_show.sql',
    ]);
    const user = db2.prepare(`SELECT email FROM users WHERE email = 'enc@test.local'`).get() as { email: string };
    expect(user.email).toBe('enc@test.local');
    db2.close();

    // Without the key, the file must be unreadable (exit criterion).
    const plain = new Database(config.DB_PATH);
    expect(() => plain.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow(/file is not a database/i);
    plain.close();

    fs.rmSync(path.dirname(config.DB_PATH), { recursive: true, force: true });
  });

  it('rejects the wrong key', () => {
    const config = makeTestConfig();
    const db = openDatabase(config);
    db.close();

    expect(() => openDatabase({ DB_PATH: config.DB_PATH, DB_KEY: 'wrong-key-0000000000000' })).toThrow();
    fs.rmSync(path.dirname(config.DB_PATH), { recursive: true, force: true });
  });

  it('audit_logs is append-only: UPDATE and DELETE raise', () => {
    const config = makeTestConfig();
    const db = openDatabase(config);
    const result = db
      .prepare(`INSERT INTO audit_logs (actor_id, action) VALUES (NULL, 'test.action')`)
      .run();
    const id = Number(result.lastInsertRowid);

    expect(() => db.prepare(`UPDATE audit_logs SET action = 'evil' WHERE id = ?`).run(id)).toThrow(/append-only/);
    expect(() => db.prepare(`DELETE FROM audit_logs WHERE id = ?`).run(id)).toThrow(/append-only/);
    expect((db.prepare(`SELECT action FROM audit_logs WHERE id = ?`).get(id) as { action: string }).action).toBe(
      'test.action',
    );
    db.close();
    fs.rmSync(path.dirname(config.DB_PATH), { recursive: true, force: true });
  });

  it('writes standard SQLCipher 4 files (not the SQLite3MC-only variant)', () => {
    const config = makeTestConfig();
    openDatabase(config).close();

    expect(openRaw(config.DB_PATH, config.DB_KEY, 4)).toBe(true);
    expect(openRaw(config.DB_PATH, config.DB_KEY, 0)).toBe(false);
    fs.rmSync(path.dirname(config.DB_PATH), { recursive: true, force: true });
  });

  it.skipIf(!hasSqlcipherCli)('is readable by the official sqlcipher CLI', () => {
    const config = makeTestConfig();
    openDatabase(config).close();

    const out = execFileSync('sqlcipher', ['-readonly', config.DB_PATH], {
      input: `PRAGMA key = '${config.DB_KEY}';\nSELECT count(*) FROM schema_migrations;\n`,
      encoding: 'utf8',
    });
    expect(out).toMatch(/^\d+$/m);
    fs.rmSync(path.dirname(config.DB_PATH), { recursive: true, force: true });
  });

  it('converts an old-format database once, keeping data and an encrypted backup', () => {
    const config = makeTestConfig();
    const old = new Database(config.DB_PATH);
    old.pragma('cipher = sqlcipher');
    old.pragma('legacy = 0');
    old.pragma(`key = '${config.DB_KEY}'`);
    old.exec(`CREATE TABLE keepme (v TEXT); INSERT INTO keepme VALUES ('still here');`);
    old.close();

    const db = openDatabase(config);
    expect((db.prepare('SELECT v FROM keepme').get() as { v: string }).v).toBe('still here');
    db.close();

    expect(openRaw(config.DB_PATH, config.DB_KEY, 4)).toBe(true);
    const dir = path.dirname(config.DB_PATH);
    const backups = fs.readdirSync(dir).filter((f) => f.includes('.pre-sqlcipher4-'));
    expect(backups).toHaveLength(1);
    // The backup is the untouched original: still old format, still encrypted.
    expect(openRaw(path.join(dir, backups[0]), config.DB_KEY, 0)).toBe(true);

    // Second open: already converted, no new backup.
    openDatabase(config).close();
    expect(fs.readdirSync(dir).filter((f) => f.includes('.pre-sqlcipher4-'))).toHaveLength(1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('read-only open of an old-format database reads it without converting', () => {
    const config = makeTestConfig();
    const writable = new Database(config.DB_PATH);
    writable.pragma('cipher = sqlcipher');
    writable.pragma('legacy = 0');
    writable.pragma(`key = '${config.DB_KEY}'`);
    writable.close();
    openRawMigrate(config); // give it the schema so read-only migrate() is a no-op

    const db = openDatabase(config, { readonly: true });
    db.prepare('SELECT count(*) FROM schema_migrations').get();
    db.close();
    expect(openRaw(config.DB_PATH, config.DB_KEY, 0)).toBe(true);
    fs.rmSync(path.dirname(config.DB_PATH), { recursive: true, force: true });
  });

  it('creates the database directory when missing', () => {
    const config = makeTestConfig();
    const dir = path.join(os.tmpdir(), `peeksee-nested-${Date.now()}`);
    const db = openDatabase({ DB_PATH: path.join(dir, 'sub', 'nested.db'), DB_KEY: config.DB_KEY });
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
