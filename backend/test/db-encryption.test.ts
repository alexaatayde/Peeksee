import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import { openDatabase } from '../src/db/index.js';
import { makeTestConfig } from './helpers.js';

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

  it('creates the database directory when missing', () => {
    const config = makeTestConfig();
    const dir = path.join(os.tmpdir(), `peeksee-nested-${Date.now()}`);
    const db = openDatabase({ DB_PATH: path.join(dir, 'sub', 'nested.db'), DB_KEY: config.DB_KEY });
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
