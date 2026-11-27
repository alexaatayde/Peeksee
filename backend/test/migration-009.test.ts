import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = path.resolve(import.meta.dirname, '../migrations');
const apply = (db: Database.Database, file: string) => db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));

describe('migration 009 — results release', () => {
  it('moves completed screenings to pending_review, keeps child rows linked, allows released', () => {
    const db = new Database(':memory:');
    for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      if (file >= '009') break;
      apply(db, file);
    }
    db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status) VALUES ('hw@x', 'h', 'HW', 'healthworker', 'active')`).run();
    db.prepare(`INSERT INTO patients (full_name, dob, gender) VALUES ('P', '1950-01-01', 'female')`).run();
    const ins = db.prepare(`INSERT INTO screenings (patient_id, operator_id, laterality, status) VALUES (1, 1, 'od', ?)`);
    ins.run('completed');
    ins.run('cancelled');
    ins.run('in_progress');
    db.prepare(
      `INSERT INTO ai_results (screening_id, eye, classification, confidence, inference_time_ms, model_version, provider)
       VALUES (1, 'od', 'normal', 0.9, 10, 'm', 'mock')`,
    ).run();

    db.pragma('foreign_keys = OFF'); // as the migration runner does
    db.transaction(() => apply(db, '009_results_release.sql'))();
    db.pragma('foreign_keys = ON');

    expect(db.prepare(`SELECT id, status FROM screenings ORDER BY id`).all()).toEqual([
      { id: 1, status: 'pending_review' },
      { id: 2, status: 'cancelled' },
      { id: 3, status: 'in_progress' },
    ]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare(`SELECT screening_id FROM ai_results`).get()).toEqual({ screening_id: 1 });
    expect(() => db.prepare(`UPDATE screenings SET status = 'released' WHERE id = 1`).run()).not.toThrow();
    expect(() => db.prepare(`UPDATE screenings SET status = 'completed' WHERE id = 3`).run()).toThrow(/CHECK/);
    expect(
      (db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'screenings' AND name LIKE 'idx_%'`).get() as { n: number }).n,
    ).toBe(3);
    db.close();
  });
});
