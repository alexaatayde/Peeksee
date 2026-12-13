import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * P7: the No-Show appointment status. Synthetic people, temporary encrypted
 * databases. Appointments are booked in a future slot through the API, then
 * moved into the past directly in the test database (the API rightly
 * refuses to book a past slot).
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
let secretaryId: number;
let ptUserId: number;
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
  secretaryId = await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', PW, { subrole: 'secretary' });
  await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', PW, { subrole: 'doctor' });
  await insertActiveUser(ctx.db, 'healthworker', 'unassigned@test.local', PW, { subrole: null });
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  ptUserId = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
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

/** A booked appointment (Confirmed unless asked otherwise), optionally moved so it ended `endedMinutesAgo` ago. */
async function appointment(opts: { status?: 'pending' | 'confirmed'; endedMinutesAgo?: number } = {}): Promise<number> {
  const res = await secretary.post('/api/appointments').send({ patientId: ownRecord, start: at(slotDay++, 10), confirm: opts.status !== 'pending' });
  expect(res.status).toBe(201);
  const id = res.body.appointment.id as number;
  if (opts.endedMinutesAgo !== undefined) {
    const end = Date.now() - opts.endedMinutesAgo * 60_000;
    ctx.db
      .prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`)
      .run(new Date(end - 3_600_000).toISOString(), new Date(end).toISOString(), id);
  }
  return id;
}
const status = (id: number) => (ctx.db.prepare(`SELECT status FROM appointments WHERE id = ?`).get(id) as { status: string }).status;
const noShow = (id: number, by: Agent = secretary, extra: Record<string, unknown> = {}) =>
  by.patch(`/api/appointments/${id}`).send({ status: 'no_show', ...extra });
const audits = (id: number) =>
  ctx.db
    .prepare(`SELECT actor_id, details, created_at FROM audit_logs WHERE entity_type = 'appointment' AND entity_id = ? AND action = 'appointment.updated' ORDER BY id`)
    .all(id) as { actor_id: number; details: string; created_at: string }[];

describe('state transition rules', () => {
  it('1: Confirmed → No-Show once the slot has ended; handled_by and the audit entry record who', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    const res = await noShow(id, secretary, { reason: 'Did not arrive; phone unanswered' });
    expect(res.status).toBe(200);
    expect(res.body.appointment).toMatchObject({ id, status: 'no_show', healthWorker: { name: 'Test healthworker' } });
    const entries = audits(id).filter((a) => JSON.parse(a.details).to === 'no_show');
    expect(entries).toHaveLength(1);
    expect(entries[0].actor_id).toBe(secretaryId);
    expect(JSON.parse(entries[0].details)).toEqual({ from: 'confirmed', to: 'no_show', reason: 'Did not arrive; phone unanswered' });
    expect(entries[0].created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('2: refused before the appointment has ended (during the slot, and before it starts)', async () => {
    const during = await appointment({ endedMinutesAgo: -30 }); // ends in 30 minutes
    const later = await appointment();
    for (const id of [during, later]) {
      const res = await noShow(id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('APPOINTMENT_NOT_ENDED');
      expect(status(id)).toBe('confirmed');
    }
  });

  it('2b: rows without a stored end use the fixed one-hour slot', async () => {
    const id = await appointment();
    const start = Date.now() - 30 * 60_000; // started 30 min ago: slot still running
    ctx.db.prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = NULL WHERE id = ?`).run(new Date(start).toISOString(), id);
    expect((await noShow(id)).body.error.code).toBe('APPOINTMENT_NOT_ENDED');
    ctx.db.prepare(`UPDATE appointments SET scheduled_at = ? WHERE id = ?`).run(new Date(Date.now() - 61 * 60_000).toISOString(), id);
    expect((await noShow(id)).status).toBe(200);
  });

  it('3: refused from Pending, Cancelled, Completed and Declined', async () => {
    const pending = await appointment({ status: 'pending', endedMinutesAgo: 5 });
    const cancelled = await appointment({ endedMinutesAgo: 5 });
    ctx.db.prepare(`UPDATE appointments SET status = 'cancelled' WHERE id = ?`).run(cancelled);
    const completed = await appointment({ endedMinutesAgo: 5 });
    ctx.db.prepare(`UPDATE appointments SET status = 'completed' WHERE id = ?`).run(completed);
    const declined = await appointment({ status: 'pending', endedMinutesAgo: 5 });
    ctx.db.prepare(`UPDATE appointments SET status = 'declined' WHERE id = ?`).run(declined);
    for (const [id, from] of [[pending, 'pending'], [cancelled, 'cancelled'], [completed, 'completed'], [declined, 'declined']] as const) {
      const res = await noShow(id);
      expect(res.status, from).toBe(409);
      expect(res.body.error.message, from).toContain(`A ${from} appointment cannot be marked no_show`);
      expect(status(id)).toBe(from);
    }
  });

  it('4: refused when a screening was started (live or finished); a cancelled screening does not count', async () => {
    const id = await appointment();
    const started = await doctor.post('/api/screenings').send({ patientId: ownRecord, laterality: 'od', appointmentId: id });
    expect(started.status).toBe(201);
    const end = Date.now() - 60_000;
    ctx.db.prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`).run(new Date(end - 3_600_000).toISOString(), new Date(end).toISOString(), id);
    for (const s of ['in_progress', 'pending_review', 'released']) {
      ctx.db.prepare(`UPDATE screenings SET status = ? WHERE id = ?`).run(s, started.body.screening.id);
      const res = await noShow(id);
      expect(res.status, s).toBe(409);
      expect(res.body.error.code, s).toBe('APPOINTMENT_HAS_SCREENING');
    }
    ctx.db.prepare(`UPDATE screenings SET status = 'cancelled' WHERE id = ?`).run(started.body.screening.id);
    expect((await noShow(id)).status).toBe(200);
  });

  it('No-Show is final: it cannot be cancelled, rescheduled, completed or confirmed, and holds no slot', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    await noShow(id);
    for (const [by, body] of [[secretary, { status: 'cancelled' }], [admin, { status: 'completed' }], [secretary, { status: 'confirmed' }]] as const) {
      const res = await by.patch(`/api/appointments/${id}`).send(body);
      expect(res.status, `${JSON.stringify(body)} ${JSON.stringify(res.body)}`).toBe(409);
    }
    expect((await secretary.patch(`/api/appointments/${id}`).send({ scheduledAt: at(30, 10) })).body.error.code).toBe('NOT_RESCHEDULABLE');
    expect((await patient.post(`/api/appointments/${id}/cancel`)).status).toBe(409);
    expect(status(id)).toBe('no_show');
    // A reason only goes with No-Show.
    const other = await appointment();
    expect((await secretary.patch(`/api/appointments/${other}`).send({ status: 'cancelled', reason: 'x' })).status).toBe(400);
  });

  it('no follow-up appointment is created automatically', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    const before = ctx.db.prepare(`SELECT COUNT(*) AS n FROM appointments`).get();
    await noShow(id);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM appointments`).get()).toEqual(before);
  });
});

describe('authorization', () => {
  it('5 + 8: Secretary, Admin and SuperAdmin may mark No-Show', async () => {
    for (const by of [secretary, admin, superadmin]) {
      const id = await appointment({ endedMinutesAgo: 1 });
      expect((await noShow(id, by)).status).toBe(200);
    }
  });

  it('6: a Doctor / Specialist is refused (403) and the appointment is unchanged', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    const res = await noShow(id, doctor);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(status(id)).toBe('confirmed');
    expect(audits(id).filter((a) => JSON.parse(a.details).to === 'no_show')).toHaveLength(0);
  });

  it('6b: an unassigned Health Worker is refused', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    expect((await noShow(id, unassigned)).status).toBe(403);
  });

  it('7: a patient can neither set nor reverse No-Show, not even on their own appointment', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    expect((await noShow(id, patient)).status).toBe(403);
    await noShow(id);
    expect((await patient.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(403);
    expect(status(id)).toBe('no_show');
  });
});

describe('idempotency, audit and live notifications', () => {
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

  it('9 + 10: a repeated request changes nothing, and writes and announces once; events carry no clinical data', async () => {
    attachSocket(ctx.server, ctx.db, ctx.config);
    const sec = await connect(await cookieOf('sec@test.local'));
    const pt = await connect(await cookieOf('pt@test.local', true));
    const heard: { who: string; m: Record<string, unknown> }[] = [];
    sec.on('appointment:update', (m) => heard.push({ who: 'secretary', m }));
    pt.on('appointment:update', (m) => heard.push({ who: 'patient', m }));
    try {
      const id = await appointment({ endedMinutesAgo: 1 });
      await new Promise((r) => setTimeout(r, 100));
      heard.length = 0;
      const answers = [await noShow(id), await noShow(id), await noShow(id, admin)];
      expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(answers.every((r) => r.body.appointment.status === 'no_show')).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      expect(audits(id).filter((a) => JSON.parse(a.details).to === 'no_show')).toHaveLength(1);
      expect(heard.map((h) => [h.who, h.m.status, h.m.action]).sort()).toEqual([
        ['patient', 'no_show', 'updated'],
        ['secretary', 'no_show', 'updated'],
      ]);
      for (const { m } of heard) expect(Object.keys(m).sort()).toEqual(['action', 'appointmentId', 'at', 'eventId', 'patientId', 'status']);
      // The handler stays the first staff member who recorded it.
      expect(ctx.db.prepare(`SELECT handled_by FROM appointments WHERE id = ?`).get(id)).toEqual({ handled_by: secretaryId });
    } finally {
      sec.disconnect();
      pt.disconnect();
    }
  });

  it('Activity Logs describe it plainly', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    await noShow(id);
    const logs = await admin.get('/api/audit-logs');
    const text = JSON.stringify(logs.body);
    expect(logs.status).toBe(200);
    expect(text).toContain('Marked appointment No-Show');
  });
});

describe('who sees No-Show appointments', () => {
  it('11: the Secretary filters by No-Show; the list shows the status', async () => {
    const missed = await appointment({ endedMinutesAgo: 1 });
    await appointment();
    await noShow(missed);
    const list = await secretary.get('/api/appointments?status=no_show');
    expect(list.status).toBe(200);
    expect(list.body.appointments.map((a: { id: number; status: string }) => [a.id, a.status])).toEqual([[missed, 'no_show']]);
    expect(list.body.appointments[0].screening).toBeUndefined(); // still no clinical data for the front desk
  });

  it('12: a Doctor never sees No-Show appointments, and cannot screen from one', async () => {
    const missed = await appointment({ endedMinutesAgo: 1 });
    const upcoming = await appointment();
    await noShow(missed);
    const list = await doctor.get('/api/appointments');
    expect(list.body.appointments.map((a: { id: number }) => a.id)).toEqual([upcoming]);
    expect((await doctor.get('/api/appointments?status=no_show')).body.appointments).toEqual([]);
    expect((await doctor.get(`/api/appointments/${missed}`)).status).toBe(404);
    const screen = await doctor.post('/api/screenings').send({ patientId: ownRecord, laterality: 'od', appointmentId: missed });
    expect(screen.status).toBe(409);
    expect(screen.body.error.code).toBe('APPOINTMENT_CLOSED');
    const summary = await doctor.get('/api/dashboard/summary');
    expect(JSON.stringify(summary.body.clinical)).not.toContain(`"id":${missed},`);
  });

  it('13: the patient sees their own No-Show appointment, without staff notes or reason', async () => {
    const id = await appointment({ endedMinutesAgo: 1 });
    await secretary.patch(`/api/appointments/${id}`).send({ notes: 'internal desk note' });
    await noShow(id, secretary, { reason: 'internal reason' });
    const own = await patient.get('/api/appointments');
    const row = own.body.appointments.find((a: { id: number }) => a.id === id);
    expect(row).toMatchObject({ id, status: 'no_show', notes: null });
    expect(JSON.stringify(own.body)).not.toContain('internal');
    // Another patient sees none of it.
    await insertActiveUser(ctx.db, 'patient', 'other@test.local');
    const other = await login('other@test.local', PW, true);
    const reg = await secretary.post('/api/patients').send({ fullName: 'Other Person', dob: '1966-06-06', gender: 'male' });
    const otherUser = ctx.db.prepare(`SELECT id FROM users WHERE email = 'other@test.local'`).get() as { id: number };
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(otherUser.id, reg.body.patient.id);
    expect((await other.get('/api/appointments')).body.appointments).toEqual([]);
  });
});
