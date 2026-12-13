import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, openKeyed, SQLCIPHER_4 } from '../src/db/index.js';
import { makeTestConfig } from './helpers.js';

/**
 * Migration 029 (P7): appointments rebuilt to allow 'no_show'. Run against an
 * ENCRYPTED file database at schema 028 holding synthetic patients,
 * appointments of every status (with an id gap), linked screenings,
 * consents and audit history.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, '../migrations');

let configs: ReturnType<typeof makeTestConfig>[] = [];
afterEach(() => {
  for (const c of configs) fs.rmSync(path.dirname(c.DB_PATH), { recursive: true, force: true });
  configs = [];
});

function encryptedPre029() {
  const config = makeTestConfig();
  configs.push(config);
  fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
  const db = openKeyed(config.DB_PATH, config.DB_KEY, false, SQLCIPHER_4)!;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.pragma('foreign_keys = OFF');
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (file >= '029') break;
    db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
    db.prepare(`INSERT INTO schema_migrations (name) VALUES (?)`).run(file);
  }
  db.pragma('foreign_keys = ON');
  db.prepare(`INSERT OR REPLACE INTO system_settings (key, value) VALUES ('unit_code', 'PK01')`).run();
  db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status, email_verified, subrole) VALUES ('desk@x', 'h', 'Desk', 'healthworker', 'active', 1, 'secretary')`).run(); // 1
  db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status, email_verified, subrole) VALUES ('doc@x', 'h', 'Doc', 'healthworker', 'active', 1, 'doctor')`).run(); // 2
  const patient = db.prepare(`INSERT INTO patients (full_name, dob, gender, created_by, updated_by) VALUES (?, '1950-01-01', 'male', 1, 1)`);
  patient.run('Ana Synthetic'); // 1
  patient.run('Ben Synthetic'); // 2
  const appt = db.prepare(
    `INSERT INTO appointments (patient_id, scheduled_at, ends_at, status, notes, created_by, handled_by, client_uuid, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  );
  const slot = (d: number) => [`2026-12-0${d}T02:00:00.000Z`, `2026-12-0${d}T03:00:00.000Z`];
  appt.run(1, ...slot(1), 'completed', 'kept note', 2, '11111111-1111-4111-8111-111111111111', '2026-11-20 01:00:00', '2026-12-01 04:00:00'); // 1
  appt.run(1, ...slot(2), 'confirmed', null, 1, null, '2026-11-21 01:00:00', '2026-11-22 01:00:00'); // 2
  appt.run(2, ...slot(3), 'pending', null, null, null, '2026-11-22 01:00:00', '2026-11-22 01:00:00'); // 3
  appt.run(2, ...slot(4), 'cancelled', null, 1, null, '2026-11-23 01:00:00', '2026-11-24 01:00:00'); // 4
  appt.run(2, ...slot(5), 'declined', null, 1, null, '2026-11-23 01:00:00', '2026-11-24 01:00:00'); // 5
  appt.run(2, ...slot(6), 'pending', null, null, null, '2026-11-23 01:00:00', '2026-11-24 01:00:00'); // 6
  db.prepare(`DELETE FROM appointments WHERE id = 6`).run(); // id gap: 6 must never be reused
  appt.run(1, slot(7)[0], null, 'confirmed', null, 1, null, '2026-11-25 01:00:00', '2026-11-25 01:00:00'); // 7, no stored end
  appt.run(1, ...slot(8), 'cancelled', null, 1, null, '2026-11-26 01:00:00', '2026-11-26 01:00:00'); // 8
  db.prepare(`DELETE FROM appointments WHERE id = 8`).run(); // the highest id removed: 8 must never be reused either
  const screening = db.prepare(`INSERT INTO screenings (patient_id, operator_id, status, appointment_id) VALUES (?, 2, ?, ?)`);
  screening.run(1, 'released', 1);
  screening.run(1, 'cancelled', 2);
  screening.run(2, 'in_progress', null); // walk-in
  db.prepare(
    `INSERT INTO consents (uuid, patient_id, consent_type, decision, notice_version, method, signature_png, recorded_by)
     VALUES ('c-1', 1, 'care', 'granted', '2026-10-30', 'staff_assisted', x'89504e47', 1)`,
  ).run();
  db.prepare(`INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details) VALUES (1, 'appointment.updated', 'appointment', 2, '{"from":"pending","to":"confirmed"}')`).run();
  db.close();
  return config;
}

const allRows = (db: Database.Database, table: string) => db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
function snapshot(db: Database.Database) {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[])
    .map((t) => t.name)
    .filter((t) => t !== 'schema_migrations');
  return Object.fromEntries(tables.map((t) => [t, allRows(db, t)]));
}
const indexes = (db: Database.Database) =>
  db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'appointments' AND sql IS NOT NULL ORDER BY name`).all();
const seq = (db: Database.Database) => (db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'appointments'`).get() as { seq: number }).seq;

describe('migration 029 — appointment no_show', () => {
  it('keeps every appointment (ids, timestamps, links) and every other table exactly as it was', () => {
    const config = encryptedPre029();
    const pre = openKeyed(config.DB_PATH, config.DB_KEY, false, SQLCIPHER_4)!;
    const before = snapshot(pre);
    const beforeIndexes = indexes(pre);
    const beforeSeq = seq(pre);
    pre.close();

    const db = openDatabase(config); // runs 029, then PRAGMA foreign_key_check
    expect(snapshot(db)).toEqual(before);
    expect((before.appointments as { id: number }[]).map((a) => a.id)).toEqual([1, 2, 3, 4, 5, 7]);
    expect(indexes(db)).toEqual(beforeIndexes);
    expect(seq(db)).toBe(beforeSeq);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // Screenings still reach their appointment through the rebuilt table.
    const linked = db.prepare(`SELECT s.id, a.id AS appointment, a.status FROM screenings s JOIN appointments a ON a.id = s.appointment_id ORDER BY s.id`).all();
    expect(linked).toEqual([
      { id: 1, appointment: 1, status: 'completed' },
      { id: 2, appointment: 2, status: 'confirmed' },
    ]);
    const fk = (db.pragma('foreign_key_list(screenings)') as { table: string; from: string }[]).find((f) => f.from === 'appointment_id');
    expect(fk?.table).toBe('appointments');
    db.close();
  });

  it('accepts no_show, still rejects unknown statuses, keeps double-booking prevention and the id counter', () => {
    const config = encryptedPre029();
    const db = openDatabase(config);
    db.prepare(`UPDATE appointments SET status = 'no_show' WHERE id = 2`).run();
    expect(() => db.prepare(`UPDATE appointments SET status = 'missed' WHERE id = 3`).run()).toThrow(/CHECK/);
    const insert = db.prepare(`INSERT INTO appointments (patient_id, scheduled_at, ends_at, status) VALUES (1, ?, ?, ?)`);
    // Pending at 3 Dec already holds that slot.
    expect(() => insert.run('2026-12-03T02:00:00.000Z', '2026-12-03T03:00:00.000Z', 'confirmed')).toThrow(/UNIQUE/);
    // A No-Show (like Cancelled) frees its slot; the next id skips the deleted 6 and 8.
    expect(Number(insert.run('2026-12-02T02:00:00.000Z', '2026-12-02T03:00:00.000Z', 'pending').lastInsertRowid)).toBe(9);
    expect(() => insert.run('2026-12-02T02:00:00.000Z', '2026-12-02T03:00:00.000Z', 'pending')).toThrow(/UNIQUE/);
    // Foreign keys are enforced again after the migration.
    expect(() => insert.run('2026-12-20T02:00:00.000Z', null, 'pending')).not.toThrow();
    expect(() => db.prepare(`INSERT INTO appointments (patient_id, scheduled_at, status) VALUES (999, '2026-12-21T02:00:00.000Z', 'pending')`).run()).toThrow(/FOREIGN KEY/);
    db.close();
  });

  it('is applied exactly once and the database stays encrypted', () => {
    const config = encryptedPre029();
    openDatabase(config).close();
    const again = openDatabase(config);
    expect(again.prepare(`SELECT COUNT(*) AS n FROM schema_migrations WHERE name = '029_appointment_no_show.sql'`).get()).toEqual({ n: 1 });
    expect(again.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'appointments_new'`).get()).toEqual({ n: 0 });
    again.close();
    expect(fs.readFileSync(config.DB_PATH).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3');
    expect(openKeyed(config.DB_PATH, 'wrong-key', true, SQLCIPHER_4)).toBeNull();
  });
});
