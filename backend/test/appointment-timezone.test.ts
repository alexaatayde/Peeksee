import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { clinicWallTimeToUtc, isCalendarDate } from '../src/lib/clinicTime.js';
import { assertBookable, listSlots } from '../src/services/appointmentService.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * Audit B2: appointment slots are CLINIC wall-clock times (config
 * CLINIC_TIMEZONE, default Asia/Manila), stored as UTC ISO, and never depend
 * on the timezone of the server process (a Raspberry Pi set to UTC, a laptop
 * in Los Angeles, …). Each test runs under several process timezones.
 */

const SERVER_ZONES = ['Asia/Manila', 'UTC', 'America/Los_Angeles'] as const;
const originalTz = process.env.TZ;
function underServerTz(tz: string) {
  process.env.TZ = tz; // Node applies a runtime TZ change to Date's local-time methods
}
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const MANILA = 'Asia/Manila';
/** Manila 2030-01-15 slots: 08:30 local = 00:30 UTC (Manila is UTC+8, no DST). */
const MANILA_DAY = ['2030-01-15T00:30:00.000Z', '2030-01-15T02:00:00.000Z', '2030-01-15T03:30:00.000Z', '2030-01-15T05:00:00.000Z', '2030-01-15T06:30:00.000Z', '2030-01-15T08:00:00.000Z'];

describe.each(SERVER_ZONES)('clinic slot times with the server process in %s', (serverTz) => {
  let ctx: TestContext;
  beforeEach(async () => {
    underServerTz(serverTz);
    ctx = await createTestContext();
  });
  afterEach(() => ctx.cleanup());

  it('generates the Manila schedule (08:30 … 16:00 clinic time)', () => {
    const slots = listSlots(ctx.db, MANILA, '2030-01-15', new Date('2029-01-01T00:00:00Z'));
    expect(slots.map((s) => s.start)).toEqual(MANILA_DAY);
    expect(slots.map((s) => s.period)).toEqual(['morning', 'morning', 'morning', 'afternoon', 'afternoon', 'afternoon']);
    expect(slots[0].end).toBe('2030-01-15T01:30:00.000Z');
    expect(slots.every((s) => s.available)).toBe(true);
  });

  it('date, month and year boundaries: Manila 08:30 on Jan 1 is 00:30 UTC that day; LA 16:00 on Dec 31 is Jan 1 UTC', () => {
    expect(listSlots(ctx.db, MANILA, '2031-01-01', new Date(0))[0].start).toBe('2031-01-01T00:30:00.000Z');
    // Los Angeles clinic (UTC−8 in winter): the last slot of the year falls on the next UTC day and year.
    const la = listSlots(ctx.db, 'America/Los_Angeles', '2030-12-31', new Date(0));
    expect(la[0].start).toBe('2030-12-31T16:30:00.000Z');
    expect(la[5].start).toBe('2031-01-01T00:00:00.000Z');
    // Month transition (Manila Feb → Mar, non-leap year).
    expect(listSlots(ctx.db, MANILA, '2030-02-28', new Date(0))[5].start).toBe('2030-02-28T08:00:00.000Z');
    expect(listSlots(ctx.db, MANILA, '2030-03-01', new Date(0))[0].start).toBe('2030-03-01T00:30:00.000Z');
  });

  it('past/future uses the real instant: at 08:45 Manila the 08:30 slot is gone, 10:00 is open', () => {
    // 2030-01-15 00:45 UTC = 08:45 Manila; in Los Angeles it is still Jan 14.
    const now = new Date('2030-01-15T00:45:00Z');
    const slots = listSlots(ctx.db, MANILA, '2030-01-15', now);
    expect(slots.map((s) => s.available)).toEqual([false, true, true, true, true, true]);
    expect(() => assertBookable(ctx.db, MANILA, MANILA_DAY[0], undefined, now)).toThrow(/already passed/);
    expect(assertBookable(ctx.db, MANILA, MANILA_DAY[1], undefined, now).toISOString()).toBe(MANILA_DAY[1]);
    // The day before (clinic calendar) is entirely in the past.
    expect(listSlots(ctx.db, MANILA, '2030-01-14', now).every((s) => !s.available)).toBe(true);
  });

  it('accepts only exact clinic slot instants; server-local 08:30 is not a clinic slot unless the zones agree', () => {
    const now = new Date('2029-01-01T00:00:00Z');
    const serverLocal0830 = new Date(2030, 0, 15, 8, 30).toISOString(); // depends on the process TZ
    if (serverTz === MANILA) expect(serverLocal0830).toBe(MANILA_DAY[0]);
    else expect(() => assertBookable(ctx.db, MANILA, serverLocal0830, undefined, now)).toThrow(/not one of the available slots/);
    expect(() => assertBookable(ctx.db, MANILA, '2030-01-15T00:30:30.000Z', undefined, now)).toThrow(/not one of the available slots/);
    // Same instant written with an offset is the same slot.
    expect(assertBookable(ctx.db, MANILA, '2030-01-15T08:30:00+08:00', undefined, now).toISOString()).toBe(MANILA_DAY[0]);
  });

  it('rejects dates that do not exist instead of rolling them over', () => {
    expect(() => listSlots(ctx.db, MANILA, '2030-02-30')).toThrow(/valid date/);
    expect(() => listSlots(ctx.db, MANILA, '2030-13-01')).toThrow(/valid date/);
  });
});

describe('daylight saving (supported IANA zones)', () => {
  afterEach(() => underServerTz(originalTz ?? 'Asia/Manila'));

  it.each(SERVER_ZONES)('New York clinic slots follow EST/EDT on both sides of the change (server %s)', (serverTz) => {
    underServerTz(serverTz);
    // 2030-03-10: clocks spring forward 02:00 → 03:00. 08:30 is EST the day before (UTC−5) and EDT that day (UTC−4).
    expect(clinicWallTimeToUtc('America/New_York', 2030, 3, 9, 8, 30)?.toISOString()).toBe('2030-03-09T13:30:00.000Z');
    expect(clinicWallTimeToUtc('America/New_York', 2030, 3, 10, 8, 30)?.toISOString()).toBe('2030-03-10T12:30:00.000Z');
    // 2030-11-03: clocks fall back 02:00 → 01:00.
    expect(clinicWallTimeToUtc('America/New_York', 2030, 11, 3, 16, 0)?.toISOString()).toBe('2030-11-03T21:00:00.000Z');
    expect(clinicWallTimeToUtc('America/New_York', 2030, 11, 2, 16, 0)?.toISOString()).toBe('2030-11-02T20:00:00.000Z');
  });

  it('a local time skipped by the jump does not exist (null), never a shifted time', () => {
    expect(clinicWallTimeToUtc('America/New_York', 2030, 3, 10, 2, 30)).toBeNull();
    expect(clinicWallTimeToUtc('Europe/Berlin', 2030, 3, 31, 2, 30)).toBeNull();
  });

  it('a local time that happens twice maps to the earlier instant only', () => {
    // 01:30 on 2030-11-03 occurs at 05:30Z (EDT) and 06:30Z (EST).
    expect(clinicWallTimeToUtc('America/New_York', 2030, 11, 3, 1, 30)?.toISOString()).toBe('2030-11-03T05:30:00.000Z');
  });

  it('isCalendarDate', () => {
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('2030-02-29')).toBe(false);
    expect(isCalendarDate('2030-1-5')).toBe(false);
  });
});

describe('booking, rescheduling and display across portals (server process in UTC)', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let pt: ReturnType<typeof request.agent>;
  let patientUuid: string;

  beforeEach(async () => {
    underServerTz('UTC'); // a Raspberry Pi left on its default zone
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local', 'password-123', { subrole: 'secretary' });
    const ptUser = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    const created = await hw.post('/api/patients').send({ fullName: 'Clinic Time', dob: '1960-01-01', gender: 'female' });
    patientUuid = created.body.patient.id;
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, patientUuid);
    pt = request.agent(ctx.app);
    await pt.post(loginPath('pt@test.local')).send({ email: 'pt@test.local', password: 'password-123' });
  });
  afterEach(() => {
    ctx.cleanup();
    underServerTz(originalTz ?? 'Asia/Manila');
  });

  const stored = (id: number) =>
    ctx.db.prepare(`SELECT scheduled_at, ends_at, status FROM appointments WHERE id = ?`).get(id) as {
      scheduled_at: string;
      ends_at: string;
      status: string;
    };

  it('the 08:30 slot a patient picks is stored, listed and shown to staff as the same instant; status changes keep it', async () => {
    const slots = (await pt.get('/api/appointments/slots?date=2030-01-15')).body;
    expect(slots.timeZone).toBe('Asia/Manila');
    expect(slots.slots[0].start).toBe(MANILA_DAY[0]);

    const booked = await pt.post('/api/appointments').send({ start: slots.slots[0].start });
    expect(booked.status).toBe(201);
    const id = booked.body.appointment.id as number;
    expect(stored(id)).toMatchObject({ scheduled_at: MANILA_DAY[0], ends_at: '2030-01-15T01:30:00.000Z' });

    const mine = (await pt.get('/api/appointments')).body.appointments[0];
    const staff = (await hw.get('/api/appointments')).body.appointments.find((a: { id: number }) => a.id === id);
    expect(mine.scheduledAt).toBe(MANILA_DAY[0]);
    expect(staff.scheduledAt).toBe(MANILA_DAY[0]);
    expect(staff.endsAt).toBe(mine.endsAt);

    expect((await hw.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(200);
    expect(stored(id)).toMatchObject({ scheduled_at: MANILA_DAY[0], status: 'confirmed' });
    expect((await pt.post(`/api/appointments/${id}/cancel`)).status).toBe(200);
    expect(stored(id)).toMatchObject({ scheduled_at: MANILA_DAY[0], status: 'cancelled' });

    // The meta endpoint tells both portals which zone to display.
    expect((await pt.get('/api/meta')).body.clinic).toEqual({ timeZone: 'Asia/Manila' });
  });

  it('rescheduling follows the same clinic-time rules; duplicate slots stay refused', async () => {
    const first = await pt.post('/api/appointments').send({ start: MANILA_DAY[0] });
    const second = await hw.post('/api/appointments').send({ start: MANILA_DAY[2], patientId: patientUuid });
    expect(second.status).toBe(201);
    const id = first.body.appointment.id as number;

    // 10:00 Manila on the same day.
    const moved = await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: '2030-01-15T10:00:00+08:00' });
    expect(moved.status).toBe(200);
    expect(stored(id).scheduled_at).toBe(MANILA_DAY[1]);
    expect(stored(id).ends_at).toBe('2030-01-15T03:00:00.000Z');

    // 10:00 in the server's own zone (UTC) is 18:00 Manila: not a slot.
    const wrong = await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: '2030-01-15T10:00:00.000Z' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_SLOT');

    // Onto the other booking's slot: refused, nothing changes.
    const taken = await hw.patch(`/api/appointments/${id}`).send({ scheduledAt: MANILA_DAY[2] });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('SLOT_TAKEN');
    expect(stored(id).scheduled_at).toBe(MANILA_DAY[1]);

    // Booking the same slot twice (another booking) is refused too.
    const dup = await pt.post('/api/appointments').send({ start: MANILA_DAY[1] });
    expect(dup.status).toBe(409);

    const slots = (await pt.get('/api/appointments/slots?date=2030-01-15')).body.slots as { start: string; available: boolean }[];
    expect(slots.filter((s) => !s.available).map((s) => s.start)).toEqual([MANILA_DAY[1], MANILA_DAY[2]]);
  });

  it('a non-existent date is a 400, not a rolled-over day', async () => {
    const res = await pt.get('/api/appointments/slots?date=2030-02-30');
    expect(res.status).toBe(400);
  });

  it('existing rows are read as stored, never rewritten', async () => {
    // A row written by the old code on a UTC server: 08:30 UTC (= 16:30 Manila).
    ctx.db
      .prepare(
        `INSERT INTO appointments (patient_id, scheduled_at, ends_at, status) SELECT id, '2030-01-16T08:30:00.000Z', '2030-01-16T09:30:00.000Z', 'pending' FROM patients WHERE uuid = ?`,
      )
      .run(patientUuid);
    const list = (await hw.get('/api/appointments')).body.appointments;
    expect(list.find((a: { scheduledAt: string }) => a.scheduledAt === '2030-01-16T08:30:00.000Z')).toBeTruthy();
    await pt.get('/api/appointments/slots?date=2030-01-16');
    expect(
      (ctx.db.prepare(`SELECT scheduled_at FROM appointments WHERE scheduled_at LIKE '2030-01-16%'`).all() as { scheduled_at: string }[]).map(
        (r) => r.scheduled_at,
      ),
    ).toEqual(['2030-01-16T08:30:00.000Z']);
  });
});
