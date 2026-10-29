import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = path.resolve(import.meta.dirname, '../migrations');

function runMigrations(db: Database.Database, upTo: string) {
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (file > upTo) break;
    db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
  }
}

describe('migration 008 — automatic Patient ID', () => {
  it('back-fills live code-less patients after the highest code and links their accounts', () => {
    const db = new Database(':memory:');
    runMigrations(db, '007_email_verification.sql');
    const ins = db.prepare(
      `INSERT INTO patients (patient_code, full_name, dob, gender, status, user_id, deleted_at) VALUES (?, ?, '1950-01-01', 'female', ?, ?, ?)`,
    );
    db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status) VALUES ('p@x', 'h', 'Pat', 'patient', 'active')`).run();
    ins.run('P007', 'Has code', 'active', null, null);
    ins.run(null, 'Pending walk-in', 'pending', null, null);
    ins.run(null, 'Deleted pending', 'pending', null, '2026-01-01');
    ins.run(null, 'Self registered', 'pending', 1, null);

    db.exec(fs.readFileSync(path.join(MIGRATIONS, '008_auto_patient_id.sql'), 'utf8'));

    const rows = db.prepare(`SELECT full_name, patient_code, status FROM patients ORDER BY id`).all();
    expect(rows).toEqual([
      { full_name: 'Has code', patient_code: 'P007', status: 'active' },
      { full_name: 'Pending walk-in', patient_code: 'P008', status: 'active' },
      { full_name: 'Deleted pending', patient_code: null, status: 'pending' },
      { full_name: 'Self registered', patient_code: 'P009', status: 'active' },
    ]);
    expect(db.prepare(`SELECT patient_id FROM users WHERE id = 1`).get()).toEqual({ patient_id: 4 });

    // And the trigger takes over for new rows.
    ins.run(null, 'New after migration', 'pending', null, null);
    expect(db.prepare(`SELECT patient_code FROM patients WHERE full_name = 'New after migration'`).get()).toEqual({
      patient_code: 'P010',
    });
    db.close();
  });
});
