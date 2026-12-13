import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db/index.js';

const MIGRATIONS = path.resolve(import.meta.dirname, '../migrations');
const apply = (db: Database.Database, file: string) => db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));

/** A database at schema 025 holding synthetic rows of every kind 026 must not touch. */
function populatedPre026(): Database.Database {
  const db = new Database(':memory:');
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (file >= '026') break;
    apply(db, file);
  }
  db.prepare(`INSERT INTO system_settings (key, value) VALUES ('unit_code', 'TST')`).run();
  const user = db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status) VALUES (?, 'h', ?, ?, ?)`);
  user.run('sa@x', 'SA', 'superadmin', 'active'); // 1
  user.run('admin@x', 'Admin', 'admin', 'active'); // 2
  user.run('hw@x', 'HW', 'healthworker', 'active'); // 3
  user.run('hw-pending@x', 'HW pending', 'healthworker', 'pending'); // 4
  user.run('pt@x', 'Patient', 'patient', 'active'); // 5
  db.prepare(`INSERT INTO patients (full_name, dob, gender, user_id) VALUES ('P', '1950-01-01', 'female', 5)`).run();
  db.prepare(`INSERT INTO appointments (patient_id, scheduled_at, status, created_by) VALUES (1, '2026-12-01T01:00:00.000Z', 'confirmed', 3)`).run();
  db.prepare(`INSERT INTO screenings (patient_id, operator_id, laterality, status) VALUES (1, 3, 'od', 'pending_review')`).run();
  db.prepare(`INSERT INTO audit_logs (actor_id, action, entity_type, entity_id) VALUES (3, 'screening.started', 'screening', 1)`).run();
  return db;
}

function snapshot(db: Database.Database) {
  return {
    users: db.prepare(`SELECT id, email, role, status, password_hash FROM users ORDER BY id`).all(),
    patients: db.prepare(`SELECT * FROM patients ORDER BY id`).all(),
    appointments: db.prepare(`SELECT * FROM appointments ORDER BY id`).all(),
    screenings: db.prepare(`SELECT * FROM screenings ORDER BY id`).all(),
    audit: db.prepare(`SELECT * FROM audit_logs ORDER BY id`).all(),
  };
}

describe('migration 026 — Health Worker subrole', () => {
  it('adds the columns without assigning or changing anything', () => {
    const db = populatedPre026();
    const before = snapshot(db);
    db.pragma('foreign_keys = OFF'); // as the migration runner does
    db.transaction(() => apply(db, '026_healthworker_subrole.sql'))();
    db.pragma('foreign_keys = ON');

    expect(snapshot(db)).toEqual(before);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    // Every existing account, Health Workers included, is unassigned: never silently a doctor.
    expect(db.prepare(`SELECT id, subrole, professional_title, subrole_assigned_at, subrole_assigned_by FROM users ORDER BY id`).all()).toEqual(
      [1, 2, 3, 4, 5].map((id) => ({ id, subrole: null, professional_title: null, subrole_assigned_at: null, subrole_assigned_by: null })),
    );
    db.close();
  });

  it('allows a subrole only on Health Workers and a title never on patients', () => {
    const db = populatedPre026();
    apply(db, '026_healthworker_subrole.sql');
    expect(() => db.prepare(`UPDATE users SET subrole = 'doctor' WHERE id = 3`).run()).not.toThrow();
    expect(() => db.prepare(`UPDATE users SET subrole = 'secretary', professional_title = 'nurse' WHERE id = 4`).run()).not.toThrow();

    expect(() => db.prepare(`UPDATE users SET subrole = 'doctor' WHERE id = 2`).run()).toThrow(/requires role healthworker/);
    expect(() => db.prepare(`UPDATE users SET subrole = 'doctor' WHERE id = 1`).run()).toThrow(/requires role healthworker/);
    expect(() => db.prepare(`UPDATE users SET subrole = 'secretary' WHERE id = 5`).run()).toThrow(/requires role healthworker/);
    // Changing the role of an assigned Health Worker can't leave a stray subrole.
    expect(() => db.prepare(`UPDATE users SET role = 'admin' WHERE id = 3`).run()).toThrow(/requires role healthworker/);
    expect(() =>
      db.prepare(`INSERT INTO users (email, password_hash, full_name, role, subrole) VALUES ('a@x', 'h', 'A', 'admin', 'doctor')`).run(),
    ).toThrow(/requires role healthworker/);

    expect(() => db.prepare(`UPDATE users SET subrole = 'nurse' WHERE id = 3`).run()).toThrow(/CHECK/);
    expect(() => db.prepare(`UPDATE users SET professional_title = 'wizard' WHERE id = 3`).run()).toThrow(/CHECK/);
    expect(() => db.prepare(`UPDATE users SET professional_title = 'nurse' WHERE id = 5`).run()).toThrow(/no professional title/);
    expect(() => db.prepare(`UPDATE users SET professional_title = 'physician' WHERE id = 2`).run()).not.toThrow();
    db.close();
  });

  it('keeps older inserts working (columns default to NULL) and applies once through the runner', () => {
    const db = populatedPre026();
    db.exec(`CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    const insert = db.prepare('INSERT INTO schema_migrations (name) VALUES (?)');
    for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql') && f < '026')) insert.run(file);
    db.pragma('foreign_keys = ON');
    migrate(db);
    migrate(db); // idempotent
    expect(db.prepare(`SELECT count(*) AS n FROM schema_migrations WHERE name = '026_healthworker_subrole.sql'`).get()).toEqual({ n: 1 });
    db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status) VALUES ('new@x', 'h', 'New HW', 'healthworker', 'active')`).run();
    expect(db.prepare(`SELECT subrole FROM users WHERE email = 'new@x'`).get()).toEqual({ subrole: null });
    db.close();
  });
});
