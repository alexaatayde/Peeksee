import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { openDatabase, openKeyed, SQLCIPHER_4 } from '../src/db/index.js';
import { hashPassword } from '../src/lib/argon.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, loginPath, makeTestConfig, TEST_HASH_OPTIONS, type TestContext } from './helpers.js';

/**
 * P8 migration review: the whole role-separation upgrade (026 → 029) in one
 * go, from an ENCRYPTED database at schema 025 (before any of this project)
 * holding synthetic users of every role, walk-in and online patients,
 * appointments of every old status with screening links, outbox rows of every
 * old subject (one unknown), live and used email tokens, consents, sessions
 * and audit history. Applied through openDatabase() (the production path),
 * opened again (repeat run), and then used through the API.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, '../migrations');
const TZ = 'Asia/Manila';
const PW = 'password-123';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let configs: ReturnType<typeof makeTestConfig>[] = [];
let ctx: TestContext | null = null;
afterEach(() => {
  ctx?.cleanup();
  ctx = null;
  for (const c of configs) fs.rmSync(path.dirname(c.DB_PATH), { recursive: true, force: true });
  configs = [];
});

function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}

async function encryptedAt025() {
  const config = { ...makeTestConfig(), CLINIC_TIMEZONE: TZ };
  configs.push(config);
  fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
  const db = openKeyed(config.DB_PATH, config.DB_KEY, false, SQLCIPHER_4)!;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.pragma('foreign_keys = OFF');
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (file >= '026') break;
    db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
    db.prepare(`INSERT INTO schema_migrations (name) VALUES (?)`).run(file);
  }
  db.pragma('foreign_keys = ON');
  db.prepare(`INSERT OR REPLACE INTO system_settings (key, value) VALUES ('unit_code', 'PK01')`).run();
  const hash = await hashPassword(PW, TEST_HASH_OPTIONS);
  const user = db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status, email_verified) VALUES (?, ?, ?, ?, 'active', 1)`);
  user.run('admin@legacy.local', hash, 'Legacy Admin', 'admin'); // 1
  user.run('hw1@legacy.local', hash, 'Legacy Worker One', 'healthworker'); // 2
  user.run('hw2@legacy.local', hash, 'Legacy Worker Two', 'healthworker'); // 3
  user.run('online@legacy.local', hash, 'Olive Online', 'patient'); // 4
  const patient = db.prepare(`INSERT INTO patients (full_name, dob, gender, created_by, updated_by, user_id, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  patient.run('Walter Walkin', '1950-01-01', 'male', 2, 2, null, null); // 1: walk-in (staff-created)
  patient.run('Olive Online', '1960-02-02', 'female', null, null, 4, '2026-11-01 00:00:00'); // 2: online sign-up
  const appt = db.prepare(`INSERT INTO appointments (patient_id, scheduled_at, ends_at, status, created_by, handled_by) VALUES (?, ?, ?, ?, ?, ?)`);
  const slot = (d: number, h: number) => [at(d, h), new Date(Date.parse(at(d, h)) + 3_600_000).toISOString()];
  appt.run(1, ...slot(-10, 10), 'completed', 2, 2); // 1 (screened)
  appt.run(2, ...slot(3, 10), 'confirmed', 4, 2); // 2 (future, holds its slot)
  appt.run(2, ...slot(4, 10), 'pending', 4, null); // 3 (future request)
  appt.run(1, ...slot(-5, 13), 'cancelled', 2, 2); // 4
  const screening = db.prepare(`INSERT INTO screenings (patient_id, operator_id, status, appointment_id) VALUES (?, 2, ?, ?)`);
  screening.run(1, 'released', 1);
  screening.run(2, 'in_progress', null);
  const outbox = db.prepare(`INSERT INTO email_outbox (user_id, "to", subject, body, status, attempts, last_error) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  outbox.run(4, 'online@legacy.local', 'Verify your PeekSee account', 'link #token=aaa', 'sent', 1, null); // 1
  outbox.run(4, 'online@legacy.local', 'Reset your PeekSee password', 'link #token=bbb', 'pending', 0, null); // 2
  outbox.run(4, 'online@legacy.local', 'Verify your PeekSee account', 'old', 'failed', 3, 'superseded: a newer verification email replaced this one'); // 3
  outbox.run(null, 'x@legacy.local', 'Something unknown', 'unknown body', 'pending', 0, null); // 4
  outbox.run(null, 'admin@legacy.local', 'PeekSee test email', 'test', 'sent', 1, null); // 5
  const token = db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at, used_at) VALUES (4, ?, ?, ?, ?)`);
  token.run('email_verification', sha('used-raw'), '2026-11-02 00:00:00', '2026-11-01 10:00:00');
  token.run('password_reset', sha('live-raw'), '2099-01-01 00:00:00', null);
  db.prepare(
    `INSERT INTO consents (uuid, patient_id, consent_type, decision, notice_version, method, signature_png, recorded_by)
     VALUES ('c-1', 1, 'care', 'granted', '2026-10-30', 'staff_assisted', x'89504e47', 2)`,
  ).run();
  db.prepare(`INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details) VALUES (2, 'screening.released', 'screening', 1, '{}')`).run();
  db.close();
  return config;
}

const rows = (db: Database.Database, sql: string) => db.prepare(sql).all();
function snapshot(db: Database.Database) {
  return {
    users: rows(db, `SELECT id, email, password_hash, full_name, role, status, email_verified, created_at FROM users ORDER BY id`),
    patients: rows(db, `SELECT id, uuid, full_name, dob, gender, created_by, user_id, verified_at, created_at FROM patients ORDER BY id`),
    appointments: rows(db, `SELECT id, patient_id, scheduled_at, ends_at, status, created_by, handled_by, created_at, updated_at FROM appointments ORDER BY id`),
    screenings: rows(db, `SELECT id, patient_id, status, appointment_id FROM screenings ORDER BY id`),
    tokens: rows(db, `SELECT id, user_id, purpose, token_hash, expires_at, used_at FROM email_tokens ORDER BY id`),
    outbox: rows(db, `SELECT id, user_id, "to", subject, body, attempts, sent_at, created_at FROM email_outbox ORDER BY id`),
    consents: rows(db, `SELECT * FROM consents ORDER BY id`),
    audit: rows(db, `SELECT id, actor_id, action, entity_id, details FROM audit_logs ORDER BY id`),
  };
}

describe('migrations 026–029 on a populated encrypted database at schema 025', () => {
  it('keep every row, classify what is new, stay idempotent, and leave a working system', async () => {
    const config = await encryptedAt025();
    const before = snapshot(openKeyed(config.DB_PATH, config.DB_KEY, true, SQLCIPHER_4)!);

    // First run (production path), then a second open: nothing applied twice, nothing changed.
    const first = openDatabase(config);
    const applied = rows(first, `SELECT name FROM schema_migrations WHERE name >= '026' ORDER BY name`).map((r) => (r as { name: string }).name);
    expect(applied).toEqual(['026_healthworker_subrole.sql', '027_email_outbox_purpose.sql', '028_patient_registration_source.sql', '029_appointment_no_show.sql']);
    const afterFirst = snapshot(first);
    const full1 = JSON.stringify(rows(first, `SELECT * FROM sqlite_master ORDER BY type, name`));
    first.close();
    const second = openDatabase(config);
    expect(snapshot(second)).toEqual(afterFirst);
    expect(JSON.stringify(rows(second, `SELECT * FROM sqlite_master ORDER BY type, name`))).toBe(full1);

    // Users, patients, appointments (ids + timestamps), screening links, tokens, consents, audit: unchanged.
    expect(afterFirst.users).toEqual(before.users);
    expect(afterFirst.patients).toEqual(before.patients);
    expect(afterFirst.appointments).toEqual(before.appointments);
    expect(afterFirst.screenings).toEqual(before.screenings);
    expect(afterFirst.tokens).toEqual(before.tokens);
    expect(afterFirst.consents).toEqual(before.consents);
    expect(afterFirst.audit).toEqual(before.audit);
    expect(afterFirst.outbox).toEqual(before.outbox);
    expect(rows(second, `PRAGMA foreign_key_check`)).toEqual([]);
    expect(rows(second, `SELECT s.id FROM screenings s JOIN appointments a ON a.id = s.appointment_id`)).toEqual([{ id: 1 }]);

    // Existing Health Workers stay unassigned (no clinic role) until a SuperAdmin assigns one.
    expect(rows(second, `SELECT email, subrole, professional_title FROM users WHERE role = 'healthworker' ORDER BY id`)).toEqual([
      { email: 'hw1@legacy.local', subrole: null, professional_title: null },
      { email: 'hw2@legacy.local', subrole: null, professional_title: null },
    ]);
    // Patients classified by who created them.
    expect(rows(second, `SELECT id, registration_source FROM patients ORDER BY id`)).toEqual([
      { id: 1, registration_source: 'walk_in' },
      { id: 2, registration_source: 'online' },
    ]);
    // Outbox: known subjects classified; the unknown pending row is cancelled (never sent), not guessed.
    expect(rows(second, `SELECT id, purpose, status, token_hash FROM email_outbox ORDER BY id`)).toEqual([
      { id: 1, purpose: 'email_verification', status: 'sent', token_hash: null },
      { id: 2, purpose: 'password_reset', status: 'pending', token_hash: null },
      { id: 3, purpose: 'email_verification', status: 'cancelled', token_hash: null },
      { id: 4, purpose: 'unclassified', status: 'cancelled', token_hash: null },
      { id: 5, purpose: 'smtp_test', status: 'sent', token_hash: null },
    ]);
    // Tokens stay hashed only; new columns empty.
    expect(rows(second, `SELECT issued_by, revoked_at FROM email_tokens`)).toEqual([
      { issued_by: null, revoked_at: null },
      { issued_by: null, revoked_at: null },
    ]);
    const raw = fs.readFileSync(config.DB_PATH);
    expect(raw.subarray(0, 16).toString('latin1')).not.toContain('SQLite format 3');
    for (const plain of ['live-raw', 'used-raw', 'Walter Walkin']) expect(raw.includes(Buffer.from(plain))).toBe(false);
    second.close();

    // The upgraded unit works: the system on top of the migrated file.
    ctx = await createTestContext(config);
    const login = async (email: string, patient = false) => {
      const a = request.agent(ctx!.app);
      const res = await a.post(patient ? '/api/auth/patient/login' : loginPath(email)).send({ email, password: PW });
      expect(res.status, email).toBe(200);
      return a;
    };
    // An unassigned legacy Health Worker is denied clinic work until assigned (D2).
    const legacy = await login('hw1@legacy.local');
    expect((await legacy.get('/api/appointments')).body.error.code).toBe('ROLE_NOT_ASSIGNED');
    const sa = request.agent(ctx.app);
    expect((await sa.post(loginPath(ctx.config.SUPERADMIN_EMAIL)).send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD })).status).toBe(200);
    expect((await sa.put('/api/users/2/clinic-role').send({ subrole: 'secretary', professionalTitle: 'midwife' })).status).toBe(200);
    const desk = await login('hw1@legacy.local');

    // Double booking is still refused on the migrated table; the old confirmed slot is held.
    const taken = await desk.post('/api/appointments').send({ patientId: (afterFirst.patients[0] as { uuid: string }).uuid, start: at(3, 10) });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('SLOT_TAKEN');
    const booked = await desk.post('/api/appointments').send({ patientId: (afterFirst.patients[0] as { uuid: string }).uuid, start: at(3, 13), confirm: true });
    expect(booked.status).toBe(201);
    expect(booked.body.appointment.id).toBe(5); // the id counter carried over
    // A legacy confirmed appointment can be marked No-Show once past (P7), on the migrated table.
    const past = at(-1, 10);
    ctx.db.prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = 2`).run(past, new Date(Date.parse(past) + 3_600_000).toISOString());
    expect((await desk.patch('/api/appointments/2').send({ status: 'no_show' })).status).toBe(200);

    // The invitation workflow works on the migrated database (a new walk-in with an invitation;
    // fake-free here: SMTP is unconfigured in tests, so the invitation stays queued, never sent).
    const invited = await desk.post('/api/patients').send({ fullName: 'Nina New', dob: '1971-07-07', gender: 'female', email: 'nina@legacy.local', invite: true });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);
    expect(invited.body.invitation).toMatchObject({ account: 'awaiting_activation', invitation: { state: 'active' } });
    expect(rows(ctx.db, `SELECT purpose, status FROM email_outbox WHERE id > 5`)).toEqual([{ purpose: 'patient_invitation', status: 'pending' }]);
    // A legacy walk-in record without an account cannot be invited afterwards (P6 design: the
    // invitation is created at registration); reported as a known limitation.
    expect((await desk.post(`/api/patients/${(afterFirst.patients[0] as { uuid: string }).uuid}/invitation`)).body.error.code).toBe('NO_ACCOUNT');

    // The online patient still signs in and sees their own appointments.
    const online = await login('online@legacy.local', true);
    expect((await online.get('/api/appointments')).body.appointments.map((a: { id: number }) => a.id).sort()).toEqual([2, 3]);
  });
});
