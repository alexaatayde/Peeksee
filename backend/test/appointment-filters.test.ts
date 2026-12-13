import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * Staff Appointments filters (appointments UX cleanup): GET /api/appointments
 * takes `date` = 'today' | YYYY-MM-DD, resolved in CLINIC_TIMEZONE on the
 * server — never the browser's zone or the server OS zone.
 *
 * The clinic zone here is Pacific/Honolulu (UTC−10, no DST), far from the
 * Asia/Manila default and from UTC, so a day boundary taken from the wrong
 * zone puts rows on the wrong day.
 */
const TZ = 'Pacific/Honolulu';

/** ISO instant of a clinic wall-clock time `days` clinic days from today. */
function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}

async function staff(ctx: TestContext, role: 'healthworker' | 'admin', email: string) {
  // Front-desk work (P3): a Health Worker here is a Secretary.
  await insertActiveUser(ctx.db, role, email, 'password-123', { subrole: 'secretary' });
  const agent = request.agent(ctx.app);
  await agent.post(loginPath(email)).send({ email, password: 'password-123' });
  return agent;
}

async function patientRecord(agent: request.Agent, fullName: string): Promise<{ uuid: string }> {
  const res = await agent.post('/api/patients').send({ fullName, dob: '1960-01-01', gender: 'female' });
  return { uuid: res.body.patient.id as string };
}

/** Test fixture rows (past and future times alike, so "today" is fully covered). */
function insertAppt(ctx: TestContext, patientUuid: string, scheduledAt: string, status = 'pending'): number {
  const pid = (ctx.db.prepare(`SELECT id FROM patients WHERE uuid = ?`).get(patientUuid) as { id: number }).id;
  return Number(
    ctx.db
      .prepare(`INSERT INTO appointments (patient_id, scheduled_at, ends_at, status) VALUES (?, ?, ?, ?)`)
      .run(pid, scheduledAt, new Date(new Date(scheduledAt).getTime() + 3600_000).toISOString(), status).lastInsertRowid,
  );
}

const names = (body: { appointments: { patientName: string }[] }) => body.appointments.map((a) => a.patientName);

describe('appointment filters', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('Today is the clinic calendar day in CLINIC_TIMEZONE, in time order', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const hw = await staff(ctx, 'healthworker', 'hw@test.local');
    const ann = await patientRecord(hw, 'Ann Early');
    const bea = await patientRecord(hw, 'Bea Late');
    const cal = await patientRecord(hw, 'Cal Yesterday');
    const dee = await patientRecord(hw, 'Dee Tomorrow');
    insertAppt(ctx, bea.uuid, at(0, 23, 30)); // last minutes of the clinic day
    insertAppt(ctx, ann.uuid, at(0, 0, 15)); // first minutes of the clinic day
    insertAppt(ctx, cal.uuid, at(-1, 23, 45));
    insertAppt(ctx, dee.uuid, at(1, 0, 0));

    const res = await hw.get('/api/appointments?date=today');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, date: clinicDate(TZ), clinicToday: clinicDate(TZ), timeZone: TZ });
    // A day reads as a queue: earliest first, whether past or upcoming.
    expect(names(res.body)).toEqual(['Ann Early', 'Bea Late']);

    // No date = every day.
    const all = await hw.get('/api/appointments');
    expect(all.body.total).toBe(4);
    expect(all.body.date).toBeNull();
  });

  it('filters by another clinic day, by status, and combines with search and pagination', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const admin = await staff(ctx, 'admin', 'admin@test.local');
    const day = addDays(clinicDate(TZ), 2);
    const statuses = ['pending', 'confirmed', 'completed', 'declined', 'cancelled'];
    for (let i = 0; i < 5; i++) {
      const p = await patientRecord(admin, `Day Two ${i}`);
      insertAppt(ctx, p.uuid, at(2, 8 + i), statuses[i]);
    }
    const other = await patientRecord(admin, 'Other Day');
    insertAppt(ctx, other.uuid, at(3, 9), 'confirmed');

    const onDay = await admin.get(`/api/appointments?date=${day}`);
    expect(onDay.body.total).toBe(5);
    expect(onDay.body.date).toBe(day);

    for (const status of statuses) {
      const res = await admin.get(`/api/appointments?date=${day}&status=${status}`);
      expect(res.body.appointments.map((a: { status: string }) => a.status)).toEqual([status]);
    }
    // Status alone spans every day.
    expect((await admin.get('/api/appointments?status=confirmed')).body.total).toBe(2);

    // Search inside the day, then page through it.
    expect(names((await admin.get(`/api/appointments?date=${day}&q=Two 3`)).body)).toEqual(['Day Two 3']);
    const p1 = await admin.get(`/api/appointments?date=${day}&pageSize=2&page=1`);
    const p3 = await admin.get(`/api/appointments?date=${day}&pageSize=2&page=3`);
    expect(p1.body).toMatchObject({ total: 5, page: 1, pageSize: 2 });
    expect(names(p1.body)).toEqual(['Day Two 0', 'Day Two 1']);
    expect(names(p3.body)).toEqual(['Day Two 4']);
  });

  it('rejects dates that are not real calendar days', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const hw = await staff(ctx, 'healthworker', 'hw@test.local');
    for (const bad of ['2026-02-30', 'tomorrow', '17-11-2026']) {
      const res = await hw.get(`/api/appointments?date=${bad}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    }
  });

  it('keeps patients to their own rows under any filter and refuses signed-out callers', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const hw = await staff(ctx, 'healthworker', 'hw@test.local');
    const mine = await patientRecord(hw, 'Own Patient');
    const theirs = await patientRecord(hw, 'Someone Else');
    const ptUser = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, mine.uuid);
    insertAppt(ctx, mine.uuid, at(0, 9));
    insertAppt(ctx, theirs.uuid, at(0, 10));
    const pt = request.agent(ctx.app);
    await pt.post(loginPath('pt@test.local')).send({ email: 'pt@test.local', password: 'password-123' });

    const res = await pt.get('/api/appointments?date=today');
    expect(res.status).toBe(200);
    expect(names(res.body)).toEqual(['Own Patient']);
    expect((await request(ctx.app).get('/api/appointments?date=today')).status).toBe(401);
  });

  it('leaves the status rules alone: decline/cancel only from the allowed states', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const hw = await staff(ctx, 'healthworker', 'hw@test.local');
    const p = await patientRecord(hw, 'Rules Patient');
    const pending = insertAppt(ctx, p.uuid, at(1, 9), 'pending');
    const confirmed = insertAppt(ctx, p.uuid, at(1, 10), 'confirmed');
    const completed = insertAppt(ctx, p.uuid, at(1, 11), 'completed');

    expect((await hw.patch(`/api/appointments/${pending}`).send({ status: 'declined' })).body.appointment.status).toBe('declined');
    expect((await hw.patch(`/api/appointments/${confirmed}`).send({ status: 'declined' })).status).toBe(409);
    expect((await hw.patch(`/api/appointments/${confirmed}`).send({ status: 'cancelled' })).body.appointment.status).toBe('cancelled');
    const refused = await hw.patch(`/api/appointments/${completed}`).send({ status: 'cancelled' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe('A completed appointment cannot be marked cancelled.');
  });
});
