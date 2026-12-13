import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { openDatabase } from '../src/db/index.js';
import { addDays, clinicDate, clinicWallTimeToUtc, DEFAULT_CLINIC_TIMEZONE } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginCookie, type TestContext, loginPath } from './helpers.js';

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

/** A bookable CLINIC time (CLINIC_TIMEZONE, default Asia/Manila) `days` clinic days from today, as ISO.
 *  Independent of the TZ the tests run under (audit B2). */
function slot(h = 10, m = 0, days = 1): string {
  const [y, mo, d] = addDays(clinicDate(DEFAULT_CLINIC_TIMEZONE), days).split('-').map(Number);
  return clinicWallTimeToUtc(DEFAULT_CLINIC_TIMEZONE, y, mo, d, h, m)!.toISOString();
}

/** Staff agent + a patient account linked to a patient record with an issued Patient ID. */
async function setup(ctx: TestContext) {
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local', 'password-123', { subrole: 'secretary' });
  const ptUser = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
  const hw = request.agent(ctx.app);
  await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  const created = await hw.post('/api/patients').send({ fullName: 'Booking Patient', dob: '1960-01-01', gender: 'female' });
  const patientUuid = created.body.patient.id as string;
  ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, patientUuid);
  const pt = request.agent(ctx.app);
  await pt.post(loginPath('pt@test.local')).send({ email: 'pt@test.local', password: 'password-123' });
  return { hw, pt, patientUuid };
}

describe('appointments', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('saves a patient booking and shows it to staff live, then syncs status back to the patient', async () => {
    ctx = await createTestContext();
    attachSocket(ctx.server, ctx.db, ctx.config);
    const { hw, pt, patientUuid } = await setup(ctx);
    const staffSocket = await connect(ctx.port, await loginCookie(ctx.app, 'hw@test.local', 'password-123'));
    const patientSocket = await connect(ctx.port, await loginCookie(ctx.app, 'pt@test.local', 'password-123'));

    const staffHeard = nextEvent<Record<string, unknown>>(staffSocket, 'appointment:update');
    const booked = await pt.post('/api/appointments').send({ start: slot() });
    expect(booked.status).toBe(201);
    expect(booked.body.appointment).toMatchObject({ status: 'pending', patientId: patientUuid, scheduledAt: slot() });
    const id = booked.body.appointment.id as number;
    expect(await staffHeard).toMatchObject({ appointmentId: id, status: 'pending', action: 'booked', patientId: patientUuid });

    // In the database, tied to the patient record.
    const row = ctx.db.prepare(`SELECT a.status, p.uuid FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.id = ?`).get(id);
    expect(row).toEqual({ status: 'pending', uuid: patientUuid });

    // Staff Appointments page reads the same row.
    const list = await hw.get('/api/appointments');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.appointments[0]).toMatchObject({ id, patientName: 'Booking Patient', status: 'pending' });

    // Staff confirms → the patient hears it and sees the new status.
    const patientHeard = nextEvent<Record<string, unknown>>(patientSocket, 'appointment:update');
    const confirmed = await hw.patch(`/api/appointments/${id}`).send({ status: 'confirmed' });
    expect(confirmed.status).toBe(200);
    expect(await patientHeard).toMatchObject({ appointmentId: id, status: 'confirmed' });
    const mine = await pt.get('/api/appointments');
    expect(mine.body.appointments[0]).toMatchObject({ id, status: 'confirmed', healthWorker: { name: 'Test healthworker' } });

    // Patient cancels → staff hears it.
    const staffHeardCancel = nextEvent<Record<string, unknown>>(staffSocket, 'appointment:update');
    expect((await pt.post(`/api/appointments/${id}/cancel`)).body.appointment.status).toBe('cancelled');
    expect(await staffHeardCancel).toMatchObject({ appointmentId: id, status: 'cancelled', action: 'cancelled' });

    staffSocket.close();
    patientSocket.close();
  });

  it('refuses double bookings, invalid times and duplicate submissions without false success', async () => {
    ctx = await createTestContext();
    const { pt } = await setup(ctx);

    // Same click sent twice (same idempotency key) → one row.
    const key = '5f0c3c1e-8a7b-4c1d-9e2f-0a1b2c3d4e5f';
    const first = await pt.post('/api/appointments').send({ start: slot(), clientUuid: key });
    const again = await pt.post('/api/appointments').send({ start: slot(), clientUuid: key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.appointment.id).toBe(first.body.appointment.id);

    // Same slot without the key → taken.
    const taken = await pt.post('/api/appointments').send({ start: slot() });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('SLOT_TAKEN');

    expect((await pt.post('/api/appointments').send({ start: slot(10, 0, -1) })).body.error.code).toBe('SLOT_IN_PAST');
    expect((await pt.post('/api/appointments').send({ start: slot(9, 15) })).body.error.code).toBe('INVALID_SLOT');
    expect((await pt.post('/api/appointments').send({})).status).toBe(400);
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM appointments`).get() as { n: number }).n).toBe(1);

    // Slot list shows it as unavailable.
    const date = clinicDate(DEFAULT_CLINIC_TIMEZONE, new Date(slot())); // the clinic day of that slot
    const slots = (await pt.get(`/api/appointments/slots?date=${date}`)).body.slots as { start: string; available: boolean }[];
    expect(slots).toHaveLength(6);
    expect(slots.find((s) => s.start === slot())?.available).toBe(false);
  });

  it('keeps patients to their own appointments and staff actions to staff', async () => {
    ctx = await createTestContext();
    const { hw, pt } = await setup(ctx);
    // Another patient's booking, made by staff.
    const other = await hw.post('/api/patients').send({ fullName: 'Other Patient', dob: '1955-01-01', gender: 'male' });
    const theirs = await hw.post('/api/appointments').send({ start: slot(13, 0), patientId: other.body.patient.id });
    expect(theirs.status).toBe(201);

    expect((await pt.get('/api/appointments')).body.total).toBe(0);
    expect((await pt.post(`/api/appointments/${theirs.body.appointment.id}/cancel`)).status).toBe(404);
    expect((await pt.patch(`/api/appointments/${theirs.body.appointment.id}`).send({ status: 'confirmed' })).status).toBe(403);
    // Final states stay final.
    await hw.patch(`/api/appointments/${theirs.body.appointment.id}`).send({ status: 'declined' });
    expect((await hw.patch(`/api/appointments/${theirs.body.appointment.id}`).send({ status: 'confirmed' })).status).toBe(409);
  });

  it('blocks booking until the Patient ID is issued', async () => {
    ctx = await createTestContext();
    const { pt, patientUuid } = await setup(ctx);
    ctx.db.prepare(`UPDATE patients SET patient_code = NULL WHERE uuid = ?`).run(patientUuid);
    const res = await pt.post('/api/appointments').send({ start: slot() });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PATIENT_ID_PENDING');
  });

  it('keeps appointments after a restart', async () => {
    ctx = await createTestContext();
    const { pt } = await setup(ctx);
    const id = (await pt.post('/api/appointments').send({ start: slot() })).body.appointment.id as number;
    ctx.db.close();
    const reopened = openDatabase(ctx.config);
    expect(reopened.prepare(`SELECT status, scheduled_at FROM appointments WHERE id = ?`).get(id)).toEqual({
      status: 'pending',
      scheduled_at: slot(),
    });
    reopened.close();
  });
});
