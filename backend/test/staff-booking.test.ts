import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginCookie, loginPath, type TestContext } from './helpers.js';

/**
 * Staff booking (audit M7a): Health Workers and Admins book for an existing
 * patient through POST /api/appointments with `patientId`. The server keeps
 * every booking rule (CLINIC_TIMEZONE slots, future only, one active booking
 * per slot, idempotent retries) and the patient sees it in their portal.
 *
 * The clinic zone is Pacific/Honolulu (UTC−10) so a slot built in the wrong
 * zone is refused as INVALID_SLOT.
 */
const TZ = 'Pacific/Honolulu';

function at(days: number, h: number, m = 0, tz = TZ): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(tz, y, mo, d, h, m)!.toISOString();
}

function connect(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function nextEvent<T>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), 2000);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function agentFor(ctx: TestContext, role: 'healthworker' | 'admin' | 'patient', email: string) {
  // Front-desk work (P3): a Health Worker here is a Secretary.
  const userId = await insertActiveUser(ctx.db, role, email, 'password-123', { subrole: 'secretary' });
  const agent = request.agent(ctx.app);
  await agent.post(loginPath(email)).send({ email, password: 'password-123' });
  return { agent, userId };
}

async function register(hw: request.Agent, fullName: string): Promise<string> {
  const res = await hw.post('/api/patients').send({ fullName, dob: '1958-04-02', gender: 'male' });
  return res.body.patient.id as string;
}

const count = (ctx: TestContext) => (ctx.db.prepare(`SELECT count(*) AS n FROM appointments`).get() as { n: number }).n;

describe('staff booking', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('books for the selected patient, audits it, and shows it in both portals live', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    attachSocket(ctx.server, ctx.db, ctx.config);
    const { agent: hw, userId: hwId } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: pt, userId: ptUser } = await agentFor(ctx, 'patient', 'pt@test.local');
    const patientUuid = await register(hw, 'Walk In Patient');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, patientUuid);

    const staffSocket = await connect(ctx.port, await loginCookie(ctx.app, 'hw@test.local', 'password-123'));
    const patientSocket = await connect(ctx.port, await loginCookie(ctx.app, 'pt@test.local', 'password-123'));
    const staffHeard = nextEvent<Record<string, unknown>>(staffSocket, 'appointment:update');
    const patientHeard = nextEvent<Record<string, unknown>>(patientSocket, 'appointment:update');

    const start = at(2, 10);
    const res = await hw.post('/api/appointments').send({ patientId: patientUuid, start, clientUuid: crypto.randomUUID() });
    expect(res.status).toBe(201);
    const appt = res.body.appointment;
    expect(appt).toMatchObject({ patientId: patientUuid, patientName: 'Walk In Patient', scheduledAt: start, status: 'pending' });
    expect(appt.endsAt).toBe(new Date(new Date(start).getTime() + 3600_000).toISOString());

    // Stored against the selected record, created by the staff member, audited.
    const row = ctx.db
      .prepare(`SELECT p.uuid, a.created_by FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.id = ?`)
      .get(appt.id);
    expect(row).toEqual({ uuid: patientUuid, created_by: hwId });
    const audit = ctx.db
      .prepare(`SELECT actor_id, details FROM audit_logs WHERE action = 'appointment.booked' AND entity_id = ?`)
      .get(appt.id) as { actor_id: number; details: string };
    expect(audit.actor_id).toBe(hwId);
    expect(JSON.parse(audit.details)).toEqual({ scheduledAt: start, status: 'pending' });

    // Live update to staff and to the patient's own room.
    for (const heard of [await staffHeard, await patientHeard]) {
      expect(heard).toMatchObject({ appointmentId: appt.id, patientId: patientUuid, status: 'pending', action: 'booked' });
    }

    // Patient portal: same time, status and patient; staff notes stay hidden.
    const mine = await pt.get('/api/appointments');
    expect(mine.body.appointments).toEqual([
      expect.objectContaining({ id: appt.id, patientId: patientUuid, scheduledAt: start, status: 'pending', notes: null }),
    ]);

    // Staff list: under its clinic day and Pending, not under another day or status.
    const day = addDays(clinicDate(TZ), 2);
    expect((await hw.get(`/api/appointments?date=${day}&status=pending`)).body.total).toBe(1);
    expect((await hw.get(`/api/appointments?date=today`)).body.total).toBe(0);
    expect((await hw.get(`/api/appointments?date=${day}&status=confirmed`)).body.total).toBe(0);

    // The slot is now unavailable for everyone.
    const slots = (await pt.get(`/api/appointments/slots?date=${day}`)).body.slots as { start: string; available: boolean }[];
    expect(slots.find((s) => s.start === start)?.available).toBe(false);

    staffSocket.close();
    patientSocket.close();
  });

  it('Admins can book too', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const patientUuid = await register(admin, 'Admin Booked');
    const res = await admin.post('/api/appointments').send({ patientId: patientUuid, start: at(1, 13) });
    expect(res.status).toBe(201);
    expect(res.body.appointment.patientId).toBe(patientUuid);
  });

  it('keeps the slot rules: clinic time, future only, real slots, one booking per slot', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const a = await register(hw, 'Patient A');
    const b = await register(hw, 'Patient B');

    const book = (patientId: string, start: string) => hw.post('/api/appointments').send({ patientId, start });
    expect((await book(a, at(-1, 10))).body.error.code).toBe('SLOT_IN_PAST');
    expect((await book(a, at(0, 0, 15))).body.error.code).toBe('INVALID_SLOT'); // not a slot time
    // 09:00 in Manila is 15:00 the day before at the clinic: not a slot.
    expect((await book(a, at(2, 9, 0, 'Asia/Manila'))).body.error.code).toBe('INVALID_SLOT');
    expect((await book(a, at(1, 10))).status).toBe(201);
    const taken = await book(b, at(1, 10));
    expect(taken.status).toBe(409);
    expect(taken.body.error).toMatchObject({ code: 'SLOT_TAKEN', message: 'That time was just taken. Please pick another time.' });
    expect(count(ctx)).toBe(1);
  });

  it('refuses a missing, unknown, deleted or archived patient', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const deleted = await register(hw, 'Deleted Record');
    const archived = await register(hw, 'Archived Record');
    ctx.db.prepare(`UPDATE patients SET deleted_at = datetime('now') WHERE uuid = ?`).run(deleted);
    ctx.db.prepare(`UPDATE patients SET status = 'archived' WHERE uuid = ?`).run(archived);
    const start = at(1, 8, 30);

    const none = await hw.post('/api/appointments').send({ start });
    expect(none.status).toBe(400);
    expect(none.body.error.message).toBe('Choose the patient for this appointment');
    expect((await hw.post('/api/appointments').send({ start, patientId: '00000000-0000-4000-8000-000000000999' })).status).toBe(404);
    expect((await hw.post('/api/appointments').send({ start, patientId: deleted })).status).toBe(404);
    const arch = await hw.post('/api/appointments').send({ start, patientId: archived });
    expect(arch.status).toBe(409);
    expect(arch.body.error.code).toBe('PATIENT_ARCHIVED');
    expect(count(ctx)).toBe(0);
  });

  it('a resent submission returns the first booking instead of a second one', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const a = await register(hw, 'Patient A');
    const b = await register(hw, 'Patient B');
    const key = crypto.randomUUID();
    const first = await hw.post('/api/appointments').send({ patientId: a, start: at(1, 14, 30), clientUuid: key });
    const again = await hw.post('/api/appointments').send({ patientId: a, start: at(1, 14, 30), clientUuid: key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.appointment.id).toBe(first.body.appointment.id);
    // The same key can't be reused for someone else.
    expect((await hw.post('/api/appointments').send({ patientId: b, start: at(1, 16), clientUuid: key })).status).toBe(409);
    expect(count(ctx)).toBe(1);
  });

  it('two staff booking the same slot at once: exactly one wins', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const a = await register(hw, 'Patient A');
    const b = await register(hw, 'Patient B');
    const start = at(3, 11, 30);
    const results = await Promise.all([
      hw.post('/api/appointments').send({ patientId: a, start, clientUuid: crypto.randomUUID() }),
      admin.post('/api/appointments').send({ patientId: b, start, clientUuid: crypto.randomUUID() }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('SLOT_TAKEN');
    expect(count(ctx)).toBe(1);
  });

  it('only staff choose the patient: a patient account always books its own record', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: pt, userId: ptUser } = await agentFor(ctx, 'patient', 'pt@test.local');
    const own = await register(hw, 'Own Record');
    const other = await register(hw, 'Other Record');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, own);

    const res = await pt.post('/api/appointments').send({ patientId: other, start: at(1, 10) });
    expect(res.status).toBe(201);
    expect(res.body.appointment.patientId).toBe(own);
    expect((await request(ctx.app).post('/api/appointments').send({ patientId: other, start: at(1, 13) })).status).toBe(401);
  });
});
