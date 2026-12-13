import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginCookie, loginPath, type TestContext } from './helpers.js';

/**
 * Staff reschedule (audit M7b): PATCH /api/appointments/:id with `scheduledAt`
 * (+ optional `expectedScheduledAt`, the slot the caller saw). Patient and
 * status stay; the old slot frees up, the new one is held; same-slot and
 * repeated submissions are no-ops; a move someone else made first is refused.
 *
 * Clinic zone Pacific/Honolulu (UTC−10) so a slot built in the wrong zone is INVALID_SLOT.
 */
const TZ = 'Pacific/Honolulu';

function at(days: number, h: number, m = 0, tz = TZ): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(tz, y, mo, d, h, m)!.toISOString();
}
const dayOf = (days: number) => addDays(clinicDate(TZ), days);

function connect(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function nextEvent<T>(socket: Socket, event: string, ms = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), ms);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function agentFor(ctx: TestContext, role: 'healthworker' | 'admin' | 'patient' | 'superadmin', email: string) {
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

async function book(hw: request.Agent, patientId: string, start: string): Promise<number> {
  const res = await hw.post('/api/appointments').send({ patientId, start });
  expect(res.status).toBe(201);
  return res.body.appointment.id as number;
}

const stored = (ctx: TestContext, id: number) =>
  ctx.db.prepare(`SELECT patient_id, scheduled_at, ends_at, status FROM appointments WHERE id = ?`).get(id) as {
    patient_id: number;
    scheduled_at: string;
    ends_at: string;
    status: string;
  };
const audits = (ctx: TestContext, id: number) =>
  ctx.db
    .prepare(`SELECT actor_id, details FROM audit_logs WHERE action = 'appointment.rescheduled' AND entity_id = ? ORDER BY id`)
    .all(id) as { actor_id: number; details: string }[];

async function availability(agent: request.Agent, day: string): Promise<Record<string, boolean>> {
  const res = await agent.get(`/api/appointments/slots?date=${day}`);
  return Object.fromEntries((res.body.slots as { start: string; available: boolean }[]).map((s) => [s.start, s.available]));
}

describe('staff reschedule', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('moves a Pending appointment: same patient and status, slots swap, audited, both portals hear it', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    attachSocket(ctx.server, ctx.db, ctx.config);
    const { agent: hw, userId: hwId } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: pt, userId: ptUser } = await agentFor(ctx, 'patient', 'pt@test.local');
    const patientUuid = await register(hw, 'Moved Patient');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, patientUuid);
    const from = at(1, 10);
    const to = at(3, 14, 30);
    const id = await book(hw, patientUuid, from);
    const before = stored(ctx, id);

    const staffSocket = await connect(ctx.port, await loginCookie(ctx.app, 'hw@test.local', 'password-123'));
    const patientSocket = await connect(ctx.port, await loginCookie(ctx.app, 'pt@test.local', 'password-123'));
    const staffHeard = nextEvent<Record<string, unknown>>(staffSocket, 'appointment:update');
    const patientHeard = nextEvent<Record<string, unknown>>(patientSocket, 'appointment:update');

    const res = await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: to, expectedScheduledAt: from });
    expect(res.status).toBe(200);
    expect(res.body.appointment).toMatchObject({ id, patientId: patientUuid, scheduledAt: to, status: 'pending' });
    expect(res.body.appointment.endsAt).toBe(new Date(new Date(to).getTime() + 3600_000).toISOString());
    expect(stored(ctx, id)).toMatchObject({ patient_id: before.patient_id, scheduled_at: to, status: 'pending' });

    const log = audits(ctx, id);
    expect(log).toHaveLength(1);
    expect(log[0].actor_id).toBe(hwId);
    expect(JSON.parse(log[0].details)).toEqual({ previousScheduledAt: from, scheduledAt: to });

    for (const heard of [await staffHeard, await patientHeard]) {
      expect(heard).toMatchObject({ appointmentId: id, patientId: patientUuid, status: 'pending', action: 'rescheduled' });
    }

    // Patient portal shows the new time.
    expect((await pt.get('/api/appointments')).body.appointments).toEqual([
      expect.objectContaining({ id, scheduledAt: to, status: 'pending' }),
    ]);
    // Old slot free again, new slot held — for everyone.
    expect((await availability(pt, dayOf(1)))[from]).toBe(true);
    expect((await availability(pt, dayOf(3)))[to]).toBe(false);
    // Staff day filters follow it.
    expect((await hw.get(`/api/appointments?date=${dayOf(1)}`)).body.total).toBe(0);
    expect((await hw.get(`/api/appointments?date=${dayOf(3)}&status=pending`)).body.total).toBe(1);
    // Another patient can now book the freed slot; nobody can book the new one.
    const other = await register(hw, 'Other Patient');
    expect((await hw.post('/api/appointments').send({ patientId: other, start: from })).status).toBe(201);
    expect((await hw.post('/api/appointments').send({ patientId: other, start: to })).body.error.code).toBe('SLOT_TAKEN');

    staffSocket.close();
    patientSocket.close();
  });

  it('Admins move a Confirmed appointment and it stays Confirmed', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const p = await register(admin, 'Confirmed Patient');
    const id = await book(admin, p, at(1, 8, 30));
    expect((await admin.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(200);
    const res = await admin.patch(`/api/appointments/${id}`).send({ scheduledAt: at(2, 13) });
    expect(res.status).toBe(200);
    expect(res.body.appointment).toMatchObject({ status: 'confirmed', scheduledAt: at(2, 13) });
  });

  it('refuses Completed, Declined and Cancelled appointments', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const p = await register(hw, 'Final Patient');
    const declined = await book(hw, p, at(1, 8, 30));
    await hw.patch(`/api/appointments/${declined}`).send({ status: 'declined' });
    const cancelled = await book(hw, p, at(1, 10));
    await hw.patch(`/api/appointments/${cancelled}`).send({ status: 'cancelled' });
    const completed = await book(hw, p, at(1, 11, 30));
    await hw.patch(`/api/appointments/${completed}`).send({ status: 'confirmed' });
    // Fixture: completing needs a finished screening (P3); this test is about rescheduling.
    ctx.db.prepare(`UPDATE appointments SET status = 'completed' WHERE id = ?`).run(completed);

    for (const id of [declined, cancelled, completed]) {
      const before = stored(ctx, id);
      const res = await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: at(4, 16) });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NOT_RESCHEDULABLE');
      expect(stored(ctx, id)).toEqual(before);
      expect(audits(ctx, id)).toHaveLength(0);
    }
  });

  it('its own current slot is a no-op: no write, no audit, no event', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    attachSocket(ctx.server, ctx.db, ctx.config);
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const p = await register(hw, 'Same Slot');
    const from = at(1, 13);
    const id = await book(hw, p, from);
    const socket = await connect(ctx.port, await loginCookie(ctx.app, 'hw@test.local', 'password-123'));
    const heard = nextEvent(socket, 'appointment:update', 400).then(
      () => true,
      () => false,
    );
    // Same instant written with an offset still counts as the same slot.
    const offset = new Date(new Date(from).getTime()).toISOString().replace('Z', '+00:00');
    const res = await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: offset, expectedScheduledAt: from });
    expect(res.status).toBe(200);
    expect(res.body.appointment.scheduledAt).toBe(from);
    expect(audits(ctx, id)).toHaveLength(0);
    expect(await heard).toBe(false);
    socket.close();
  });

  it('a repeated submission returns the moved appointment without a second change', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const p = await register(hw, 'Double Click');
    const from = at(1, 10);
    const to = at(2, 10);
    const id = await book(hw, p, from);
    const body = { scheduledAt: to, expectedScheduledAt: from };
    const [a, b] = await Promise.all([hw.patch(`/api/appointments/${id}`).send(body), hw.patch(`/api/appointments/${id}`).send(body)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.appointment.scheduledAt).toBe(to);
    expect(b.body.appointment.scheduledAt).toBe(to);
    // A retry after a dropped response, too.
    expect((await hw.patch(`/api/appointments/${id}`).send(body)).body.appointment.scheduledAt).toBe(to);
    expect(audits(ctx, id)).toHaveLength(1);
  });

  it('a move someone else made first is refused, not overwritten', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const p = await register(hw, 'Contested');
    const from = at(1, 10);
    const id = await book(hw, p, from);

    expect((await admin.patch(`/api/appointments/${id}`).send({ scheduledAt: at(2, 8, 30), expectedScheduledAt: from })).status).toBe(200);
    const late = await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: at(3, 16), expectedScheduledAt: from });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('APPOINTMENT_CHANGED');
    expect(stored(ctx, id).scheduled_at).toBe(at(2, 8, 30));
    expect(audits(ctx, id)).toHaveLength(1);
    // The target slot of the refused move stays free.
    expect((await availability(hw, dayOf(3)))[at(3, 16)]).toBe(true);
  });

  it('two staff moving different appointments into one slot at once: exactly one wins', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const a = await book(hw, await register(hw, 'Patient A'), at(1, 8, 30));
    const b = await book(hw, await register(hw, 'Patient B'), at(1, 10));
    const target = at(2, 11, 30);
    const results = await Promise.all([
      hw.patch(`/api/appointments/${a}`).send({ scheduledAt: target, expectedScheduledAt: at(1, 8, 30) }),
      admin.patch(`/api/appointments/${b}`).send({ scheduledAt: target, expectedScheduledAt: at(1, 10) }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('SLOT_TAKEN');
    const held = ctx.db
      .prepare(`SELECT count(*) AS n FROM appointments WHERE scheduled_at = ? AND status IN ('pending','confirmed')`)
      .get(target) as { n: number };
    expect(held.n).toBe(1);
  });

  it('keeps the slot rules: future, real clinic-time slots, not taken, valid dates', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const p = await register(hw, 'Rules');
    const id = await book(hw, p, at(1, 10));
    await book(hw, await register(hw, 'Holder'), at(2, 13));
    const move = (scheduledAt: string) => hw.patch(`/api/appointments/${id}`).send({ scheduledAt });

    expect((await move(at(-1, 10))).body.error.code).toBe('SLOT_IN_PAST');
    expect((await move(at(2, 9, 15))).body.error.code).toBe('INVALID_SLOT');
    // 09:00 Manila is 15:00 the day before in Honolulu: not a slot.
    expect((await move(at(2, 9, 0, 'Asia/Manila'))).body.error.code).toBe('INVALID_SLOT');
    expect((await move(at(2, 13))).body.error.code).toBe('SLOT_TAKEN');
    expect((await move('not-a-date')).status).toBe(400);
    expect((await move('2030-02-30T10:00:00Z')).status).toBe(400);
    expect(stored(ctx, id).scheduled_at).toBe(at(1, 10));
    expect(audits(ctx, id)).toHaveLength(0);
  });

  it('only staff in the staff portals may reschedule; deleted records are hidden', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: pt, userId: ptUser } = await agentFor(ctx, 'patient', 'pt@test.local');
    const own = await register(hw, 'Own');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, own);
    const id = await book(hw, own, at(1, 10));

    expect((await pt.patch(`/api/appointments/${id}`).send({ scheduledAt: at(2, 10) })).status).toBe(403);
    expect((await request(ctx.app).patch(`/api/appointments/${id}`).send({ scheduledAt: at(2, 10) })).status).toBe(401);
    expect((await hw.patch(`/api/appointments/999999`).send({ scheduledAt: at(2, 10) })).status).toBe(404);

    ctx.db.prepare(`UPDATE patients SET deleted_at = datetime('now') WHERE uuid = ?`).run(own);
    expect((await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: at(2, 10) })).status).toBe(404);
    expect(stored(ctx, id).scheduled_at).toBe(at(1, 10));
  });
});
