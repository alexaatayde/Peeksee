import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * P8: correcting an erroneous No-Show (Admin / SuperAdmin only).
 * POST /api/appointments/:id/correct-no-show { reason, scheduledAt?, expectedScheduledAt? }
 * Synthetic people, temporary encrypted databases.
 */

const TZ = 'Asia/Manila';
const PW = 'password-123';
type Agent = ReturnType<typeof request.agent>;

function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}

let ctx: TestContext;
let secretary: Agent;
let doctor: Agent;
let admin: Agent;
let superadmin: Agent;
let patient: Agent;
let unassigned: Agent;
let adminId: number;
let ownRecord: string;
let slotDay = 1;

async function login(email: string, password = PW, patientPortal = false): Promise<Agent> {
  const a = request.agent(ctx.app);
  const res = await a.post(patientPortal ? '/api/auth/patient/login' : loginPath(email)).send({ email, password });
  expect(res.status, email).toBe(200);
  return a;
}

beforeEach(async () => {
  ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
  await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', PW, { subrole: 'secretary' });
  await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', PW, { subrole: 'doctor' });
  await insertActiveUser(ctx.db, 'healthworker', 'unassigned@test.local', PW, { subrole: null });
  adminId = await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  const ptUserId = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
  secretary = await login('sec@test.local');
  doctor = await login('doc@test.local');
  unassigned = await login('unassigned@test.local');
  admin = await login('admin@test.local');
  superadmin = await login(ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
  const reg = await secretary.post('/api/patients').send({ fullName: 'Paz Portal', dob: '1955-03-04', gender: 'female' });
  ownRecord = reg.body.patient.id;
  ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptUserId, ownRecord);
  patient = await login('pt@test.local', PW, true);
});
afterEach(() => ctx.cleanup());

/** A Confirmed appointment whose slot ended on an earlier day, recorded No-Show by the Secretary. */
async function missed(): Promise<number> {
  const res = await secretary.post('/api/appointments').send({ patientId: ownRecord, start: at(slotDay++, 10), confirm: true });
  expect(res.status).toBe(201);
  const id = res.body.appointment.id as number;
  // Moved to a real 10:00 slot on an earlier day (the API refuses to book the past).
  const start = at(-slotDay++, 10);
  ctx.db
    .prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`)
    .run(start, new Date(new Date(start).getTime() + 3_600_000).toISOString(), id);
  expect((await secretary.patch(`/api/appointments/${id}`).send({ status: 'no_show', reason: 'Did not arrive' })).status).toBe(200);
  return id;
}
const row = (id: number) =>
  ctx.db.prepare(`SELECT status, scheduled_at, ends_at, handled_by FROM appointments WHERE id = ?`).get(id) as {
    status: string;
    scheduled_at: string;
    ends_at: string;
    handled_by: number;
  };
const entries = (id: number) =>
  ctx.db
    .prepare(`SELECT action, actor_id, details FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = ? ORDER BY id`)
    .all(id)
    .map((r) => {
      const { action, actor_id, details } = r as { action: string; actor_id: number; details: string };
      return { action, actor_id, details: JSON.parse(details) as Record<string, unknown> };
    });
const correct = (id: number, by: Agent, body: Record<string, unknown>) => by.post(`/api/appointments/${id}/correct-no-show`).send(body);
const REASON = 'Patient was seen; the desk marked the wrong row';

describe('correcting an erroneous No-Show', () => {
  it('the original time has passed: confirming it again is refused and nothing changes', async () => {
    const id = await missed();
    const before = row(id);
    const res = await correct(id, admin, { reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'ORIGINAL_SLOT_UNAVAILABLE', details: { reason: 'SLOT_IN_PAST' } });
    expect(row(id)).toEqual(before);
    expect(entries(id).filter((e) => e.action === 'appointment.no_show_corrected')).toEqual([]);
  });

  it('with a new free time: Confirmed there in one step; the No-Show entry stays and a separate correction entry is written', async () => {
    const id = await missed();
    const original = row(id).scheduled_at;
    const target = at(slotDay++, 13);
    const res = await correct(id, admin, { reason: `  ${REASON}  `, scheduledAt: target, expectedScheduledAt: original });
    expect(res.status).toBe(200);
    expect(res.body.appointment).toMatchObject({ id, status: 'confirmed', scheduledAt: target });
    expect(row(id)).toMatchObject({
      status: 'confirmed',
      scheduled_at: target,
      ends_at: new Date(new Date(target).getTime() + 3_600_000).toISOString(),
      handled_by: adminId,
    });
    const log = entries(id);
    expect(log.filter((e) => e.details.to === 'no_show')).toHaveLength(1); // preserved
    const corrections = log.filter((e) => e.action === 'appointment.no_show_corrected');
    expect(corrections).toEqual([
      {
        action: 'appointment.no_show_corrected',
        actor_id: adminId,
        details: { from: 'no_show', to: 'confirmed', reason: REASON, previousScheduledAt: original, scheduledAt: target, rescheduled: true },
      },
    ]);
  });

  it('a No-Show whose original slot is still bookable (e.g. a clock error) can return to it', async () => {
    const id = await missed();
    const future = at(slotDay++, 8, 30);
    ctx.db
      .prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`)
      .run(future, new Date(new Date(future).getTime() + 3_600_000).toISOString(), id);
    const res = await correct(id, superadmin, { reason: REASON });
    expect(res.status).toBe(200);
    expect(row(id)).toMatchObject({ status: 'confirmed', scheduled_at: future });
    expect(entries(id).find((e) => e.action === 'appointment.no_show_corrected')!.details).toMatchObject({ rescheduled: false });
  });

  it('the original slot is occupied: refused; the other booking keeps it', async () => {
    const id = await missed();
    const future = at(slotDay++, 8, 30);
    ctx.db
      .prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`)
      .run(future, new Date(new Date(future).getTime() + 3_600_000).toISOString(), id);
    const other = await secretary.post('/api/appointments').send({ patientId: ownRecord, start: future, confirm: true });
    expect(other.status).toBe(201); // a No-Show frees its slot
    const res = await correct(id, admin, { reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'ORIGINAL_SLOT_UNAVAILABLE', details: { reason: 'SLOT_TAKEN' } });
    expect(row(id).status).toBe('no_show');
    expect(row(other.body.appointment.id).status).toBe('confirmed');
  });

  it('a chosen time that is taken, past or not a slot is refused like a reschedule', async () => {
    const id = await missed();
    const taken = at(slotDay++, 11, 30);
    expect((await secretary.post('/api/appointments').send({ patientId: ownRecord, start: taken, confirm: false })).status).toBe(201);
    for (const [scheduledAt, code] of [
      [taken, 'SLOT_TAKEN'],
      [at(-1, 11, 30), 'SLOT_IN_PAST'],
      [at(slotDay, 11, 17), 'INVALID_SLOT'],
    ] as const) {
      const res = await correct(id, admin, { reason: REASON, scheduledAt });
      expect(res.body.error.code, scheduledAt).toBe(code);
      expect(row(id).status).toBe('no_show');
    }
  });

  it('refuses a stale view (expectedScheduledAt differs) and an archived patient record', async () => {
    const id = await missed();
    const stale = await correct(id, admin, { reason: REASON, scheduledAt: at(slotDay++, 13), expectedScheduledAt: at(-3, 10) });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('APPOINTMENT_CHANGED');
    ctx.db.prepare(`UPDATE patients SET status = 'archived' WHERE uuid = ?`).run(ownRecord);
    const archived = await correct(id, admin, { reason: REASON, scheduledAt: at(slotDay++, 13) });
    expect(archived.status).toBe(409);
    expect(archived.body.error.code).toBe('PATIENT_ARCHIVED');
    expect(row(id).status).toBe('no_show');
  });

  it('a written reason is required (5–300 characters)', async () => {
    const id = await missed();
    for (const body of [{}, { reason: '' }, { reason: '   ok  ' }, { reason: 'x'.repeat(301) }]) {
      const res = await correct(id, admin, { ...body, scheduledAt: at(slotDay, 13) });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(row(id).status).toBe('no_show');
  });

  it('only a No-Show can be corrected, and only to Confirmed (no arbitrary status)', async () => {
    const confirmed = await secretary.post('/api/appointments').send({ patientId: ownRecord, start: at(slotDay++, 10), confirm: true });
    const res = await correct(confirmed.body.appointment.id, admin, { reason: REASON, scheduledAt: at(slotDay++, 13) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_NO_SHOW');
    // A status in the body is ignored: the only outcome is Confirmed.
    const id = await missed();
    const ok = await correct(id, admin, { reason: REASON, scheduledAt: at(slotDay++, 13), status: 'completed' });
    expect(ok.status).toBe(200);
    expect(row(id).status).toBe('confirmed');
    // The general status route still refuses to leave No-Show.
    const other = await missed();
    expect((await admin.patch(`/api/appointments/${other}`).send({ status: 'confirmed' })).status).toBe(409);
  });
});

describe('who may correct', () => {
  it('Secretary, Doctor, unassigned Health Worker and Patient are refused (403); nothing changes', async () => {
    const id = await missed();
    for (const who of [secretary, doctor, unassigned, patient]) {
      const res = await correct(id, who, { reason: REASON, scheduledAt: at(slotDay, 13) });
      expect(res.status).toBe(403);
    }
    expect(row(id).status).toBe('no_show');
    expect(entries(id).filter((e) => e.action === 'appointment.no_show_corrected')).toEqual([]);
  });

  it('Admin and SuperAdmin may', async () => {
    for (const who of [admin, superadmin]) {
      const id = await missed();
      expect((await correct(id, who, { reason: REASON, scheduledAt: at(slotDay++, 13) })).status).toBe(200);
    }
  });
});

describe('duplicates, notifications and history', () => {
  function connect(cookie: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const s = ioc(`http://127.0.0.1:${ctx.port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
  }
  const cookieOf = async (email: string, patientPortal = false) => {
    const res = await request(ctx.app).post(patientPortal ? '/api/auth/patient/login' : loginPath(email)).send({ email, password: PW });
    return (res.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
  };

  it('a repeated correction is refused: one entry, one live update each to staff and the patient, ids and status only', async () => {
    attachSocket(ctx.server, ctx.db, ctx.config);
    const sec = await connect(await cookieOf('sec@test.local'));
    const pt = await connect(await cookieOf('pt@test.local', true));
    const heard: { who: string; m: Record<string, unknown> }[] = [];
    sec.on('appointment:update', (m) => heard.push({ who: 'secretary', m }));
    pt.on('appointment:update', (m) => heard.push({ who: 'patient', m }));
    try {
      const id = await missed();
      await new Promise((r) => setTimeout(r, 100));
      heard.length = 0;
      const target = at(slotDay++, 13);
      const first = await correct(id, admin, { reason: REASON, scheduledAt: target });
      const again = await correct(id, admin, { reason: REASON, scheduledAt: target });
      const bySuper = await correct(id, superadmin, { reason: REASON });
      expect([first.status, again.status, bySuper.status]).toEqual([200, 409, 409]);
      expect(again.body.error.code).toBe('NOT_NO_SHOW');
      await new Promise((r) => setTimeout(r, 150));
      expect(entries(id).filter((e) => e.action === 'appointment.no_show_corrected')).toHaveLength(1);
      expect(heard.map((h) => [h.who, h.m.status, h.m.action]).sort()).toEqual([
        ['patient', 'confirmed', 'rescheduled'],
        ['secretary', 'confirmed', 'rescheduled'],
      ]);
      for (const { m } of heard) expect(Object.keys(m).sort()).toEqual(['action', 'appointmentId', 'at', 'eventId', 'patientId', 'status']);
    } finally {
      sec.disconnect();
      pt.disconnect();
    }
  });

  it('the patient sees the corrected appointment at its new time, never the reason; Activity Logs describe it', async () => {
    const id = await missed();
    const target = at(slotDay++, 13);
    await correct(id, admin, { reason: 'internal correction reason', scheduledAt: target });
    const own = await patient.get('/api/appointments');
    expect(own.body.appointments.find((a: { id: number }) => a.id === id)).toMatchObject({ status: 'confirmed', scheduledAt: target });
    expect(JSON.stringify(own.body)).not.toContain('internal');
    const logs = await admin.get('/api/audit-logs');
    expect(JSON.stringify(logs.body)).toContain('Corrected a No-Show appointment');
    expect(JSON.stringify(logs.body)).toContain('Marked appointment No-Show');
  });
});
