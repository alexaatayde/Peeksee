import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, openKeyed, SQLCIPHER_4 } from '../src/db/index.js';
import { makeTestConfig } from './helpers.js';

/**
 * Migration 028 (P6): patients.registration_source, and email_tokens gains
 * issued_by / revoked_at. Run against an ENCRYPTED file database at schema
 * 027 holding synthetic walk-in and online records, appointments,
 * screenings, consents, tokens and audit history.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, '../migrations');

let configs: ReturnType<typeof makeTestConfig>[] = [];
afterEach(() => {
  for (const c of configs) fs.rmSync(path.dirname(c.DB_PATH), { recursive: true, force: true });
  configs = [];
});

function encryptedPre028() {
  const config = makeTestConfig();
  configs.push(config);
  fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
  const db = openKeyed(config.DB_PATH, config.DB_KEY, false, SQLCIPHER_4)!;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.pragma('foreign_keys = OFF');
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (file >= '028') break;
    db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
    db.prepare(`INSERT INTO schema_migrations (name) VALUES (?)`).run(file);
  }
  db.pragma('foreign_keys = ON');
  db.prepare(`INSERT OR REPLACE INTO system_settings (key, value) VALUES ('unit_code', 'PK01')`).run();
  const user = db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status, email_verified) VALUES (?, 'h', ?, ?, 'active', 1)`);
  user.run('desk@x', 'Desk', 'healthworker'); // 1 staff
  user.run('online@x', 'Online Patient', 'patient'); // 2
  const patient = db.prepare(`INSERT INTO patients (full_name, dob, gender, email, user_id, created_by, updated_by) VALUES (?, '1950-01-01', 'male', ?, ?, ?, ?)`);
  patient.run('Walk In', null, null, 1, 1); // 1: staff-registered
  patient.run('Online Patient', 'online@x', 2, null, null); // 2: self-registered
  patient.run('Edited Later', null, null, null, 1); // 3: self-registered, later edited by staff
  db.prepare(`UPDATE patients SET address = 'edited' WHERE id = 1`).run(); // version 2
  db.prepare(`INSERT INTO appointments (patient_id, scheduled_at, status, created_by) VALUES (1, '2026-12-20T01:00:00.000Z', 'confirmed', 1)`).run();
  db.prepare(`INSERT INTO screenings (patient_id, operator_id, status) VALUES (1, 1, 'released')`).run();
  db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES (2, 'email_verification', ?, '2027-01-01T00:00:00.000Z')`).run('a'.repeat(64));
  db.close();
  return config;
}

/** Every table's rows, except the two the migration changes. */
function snapshot(db: Database.Database) {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[])
    .map((t) => t.name)
    .filter((t) => !['patients', 'email_tokens', 'schema_migrations'].includes(t));
  return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()]));
}

describe('migration 028 — registration source and invitation lifecycle', () => {
  it('classifies every record by who created it, without touching versions or any other table', () => {
    const config = encryptedPre028();
    const pre = openKeyed(config.DB_PATH, config.DB_KEY, false, SQLCIPHER_4)!;
    const before = snapshot(pre);
    const beforePatients = pre.prepare(`SELECT * FROM patients ORDER BY id`).all() as Record<string, unknown>[];
    const beforeTokens = pre.prepare(`SELECT * FROM email_tokens ORDER BY id`).all() as Record<string, unknown>[];
    pre.close();

    const db = openDatabase(config);
    const patients = db.prepare(`SELECT * FROM patients ORDER BY id`).all() as Record<string, unknown>[];
    expect(patients.map((p) => [p.id, p.registration_source])).toEqual([
      [1, 'walk_in'],
      [2, 'online'],
      [3, 'online'],
    ]);
    // Same rows, same values, same record versions: only the new column differs.
    expect(patients.map(({ registration_source: _s, ...rest }) => rest)).toEqual(beforePatients);
    expect(patients.map((p) => p.version)).toEqual(beforePatients.map((p) => p.version));
    const tokens = db.prepare(`SELECT * FROM email_tokens ORDER BY id`).all() as Record<string, unknown>[];
    expect(tokens.map(({ issued_by, revoked_at, ...rest }) => ({ rest, issued_by, revoked_at }))).toEqual(
      beforeTokens.map((rest) => ({ rest, issued_by: null, revoked_at: null })),
    );
    expect(snapshot(db)).toEqual(before);
    db.close();
  });

  it('constrains the new column, keeps the version trigger, applies once and stays encrypted', () => {
    const config = encryptedPre028();
    const db = openDatabase(config);
    expect(() => db.prepare(`UPDATE patients SET registration_source = 'kiosk' WHERE id = 1`).run()).toThrow(/CHECK/);
    const version = () => (db.prepare(`SELECT version FROM patients WHERE id = 2`).get() as { version: number }).version;
    const v0 = version();
    db.prepare(`UPDATE patients SET phone = '1' WHERE id = 2`).run();
    expect(version()).toBe(v0 + 1);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM schema_migrations WHERE name = '028_patient_registration_source.sql'`).get() as { n: number }).n).toBe(1);
    db.close();

    const again = openDatabase(config); // re-open: nothing re-applied, no duplicate-column error
    expect((again.prepare(`SELECT COUNT(*) AS n FROM schema_migrations WHERE name LIKE '028_%'`).get() as { n: number }).n).toBe(1);
    again.close();

    expect(fs.readFileSync(config.DB_PATH).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3');
    expect(openKeyed(config.DB_PATH, 'wrong-key', true, SQLCIPHER_4)).toBeNull();
  });
});
