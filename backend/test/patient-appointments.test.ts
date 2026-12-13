import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * Patient Record → Appointments card: GET /api/appointments?patientId=<uuid>&when=upcoming|past.
 * Staff only see the named patient's rows (record access rule), split at the
 * clinic's midnight (CLINIC_TIMEZONE), filtered and paged on the server, and
 * listing never changes or audits anything.
 */
const TZ = 'Asia/Manila';

/** A clinic wall-clock time `days` from the clinic's today, as an ISO instant. */
function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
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
  expect(res.status).toBe(201);
  return res.body.patient.id as string;
}

/** Inserts an appointment row directly (past visits can't be booked through the API). */
function insertAppt(ctx: TestContext, patientUuid: string, scheduledAt: string, status: string, notes: string | null = null): number {
  const { id } = ctx.db.prepare(`SELECT id FROM patients WHERE uuid = ?`).get(patientUuid) as { id: number };
  const end = new Date(new Date(scheduledAt).getTime() + 3600_000).toISOString();
  return Number(
    ctx.db
      .prepare(`INSERT INTO appointments (patient_id, scheduled_at, ends_at, status, notes) VALUES (?, ?, ?, ?, ?)`)
      .run(id, scheduledAt, end, status, notes).lastInsertRowid,
  );
}

const ids = (res: request.Response) => (res.body.appointments as { id: number }[]).map((a) => a.id);

describe('patient-scoped appointments (Patient Record card)', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('returns only the named patient, split at clinic midnight: upcoming soonest first, past latest first', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const ana = await register(hw, 'Ana Reyes');
    const ben = await register(hw, 'Ben Cruz');

    const todayEarly = insertAppt(ctx, ana, at(0, 0, 5), 'completed'); // earlier today: still "upcoming" (today)
    const nextWeek = insertAppt(ctx, ana, at(7, 10), 'confirmed');
    const tomorrow = insertAppt(ctx, ana, at(1, 8, 30), 'pending');
    const yesterday = insertAppt(ctx, ana, at(-1, 13), 'cancelled');
    const lastMonth = insertAppt(ctx, ana, at(-30, 10), 'completed');
    insertAppt(ctx, ben, at(1, 10), 'confirmed');
    insertAppt(ctx, ben, at(-2, 10), 'completed');

    const upcoming = await hw.get(`/api/appointments?patientId=${ana}&when=upcoming`);
    expect(upcoming.status).toBe(200);
    expect(ids(upcoming)).toEqual([todayEarly, tomorrow, nextWeek]);
    expect(upcoming.body.total).toBe(3);
    expect(upcoming.body.clinicToday).toBe(clinicDate(TZ));
    expect(upcoming.body.timeZone).toBe(TZ);
    expect(upcoming.body.appointments.every((a: { patientId: string }) => a.patientId === ana)).toBe(true);

    const past = await hw.get(`/api/appointments?patientId=${ana}&when=past`);
    expect(ids(past)).toEqual([yesterday, lastMonth]);

    // No split: all of Ana's, nobody else's.
    const all = await hw.get(`/api/appointments?patientId=${ana}`);
    expect(all.body.total).toBe(5);
  });

  it('pages on the server', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const ana = await register(hw, 'Ana Reyes');
    const made = [-1, -2, -3, -4, -5, -6, -7].map((d) => insertAppt(ctx, ana, at(d, 10), 'completed'));
    const first = await hw.get(`/api/appointments?patientId=${ana}&when=past&pageSize=5`);
    expect(first.body.total).toBe(7);
    expect(ids(first)).toEqual(made.slice(0, 5));
    const second = await hw.get(`/api/appointments?patientId=${ana}&when=past&pageSize=5&page=2`);
    expect(ids(second)).toEqual(made.slice(5));
  });

  it('clinical staff rows keep the linked screening (distinct from appointment status); a Secretary never gets it; walk-ins stay independent', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local'); // Secretary: books and confirms
    await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', 'password-123', { subrole: 'doctor' });
    const doctor = request.agent(ctx.app);
    await doctor.post(loginPath('doc@test.local')).send({ email: 'doc@test.local', password: 'password-123' });
    const ana = await register(hw, 'Ana Reyes');
    const booked = await hw.post('/api/appointments').send({ patientId: ana, start: at(1, 10), notes: 'Bring glasses' });
    const apptId = booked.body.appointment.id as number;
    expect((await hw.patch(`/api/appointments/${apptId}`).send({ status: 'confirmed' })).status).toBe(200);

    const before = await doctor.get(`/api/appointments?patientId=${ana}&when=upcoming`);
    expect(before.body.appointments[0]).toMatchObject({ id: apptId, status: 'confirmed', screening: null, notes: 'Bring glasses' });

    const started = await doctor.post('/api/screenings').send({ patientId: ana, laterality: 'od', appointmentId: apptId });
    expect(started.status).toBe(201);
    const linked = await doctor.get(`/api/appointments?patientId=${ana}&when=upcoming`);
    expect(linked.body.appointments[0].status).toBe('confirmed'); // screening never moves the appointment
    expect(linked.body.appointments[0].screening).toEqual({ id: started.body.screening.id, status: 'in_progress' });

    // The Secretary sees the same appointment without the screening link.
    for (const url of [`/api/appointments?patientId=${ana}&when=upcoming`, '/api/appointments']) {
      const row = (await hw.get(url)).body.appointments[0];
      expect(row, url).toMatchObject({ id: apptId, status: 'confirmed' });
      expect(row, url).not.toHaveProperty('screening');
    }
    expect((await hw.get(`/api/appointments/${apptId}`)).body.appointment).not.toHaveProperty('screening');

    // The linked screening shows in the record's history (clinical staff) with its appointment time.
    const record = await doctor.get(`/api/patients/${ana}`);
    expect(record.body.screenings.map((s: { id: number }) => s.id)).toEqual([started.body.screening.id]);
    expect(record.body.screenings[0].appointment_scheduled_at).toBe(linked.body.appointments[0].scheduledAt);

    // A walk-in for another patient: in their history, never in anyone's appointment list.
    const ben = await register(hw, 'Ben Cruz');
    const walkIn = await doctor.post('/api/screenings').send({ patientId: ben, laterality: 'os' });
    expect(walkIn.status).toBe(201);
    expect((await hw.get(`/api/appointments?patientId=${ben}`)).body.total).toBe(0);
    const benRecord = await doctor.get(`/api/patients/${ben}`);
    expect(benRecord.body.screenings).toHaveLength(1);
    expect(benRecord.body.screenings[0].appointment_scheduled_at).toBeNull();
  });

  it('listing is read-only: no appointment or screening changes, no audit rows', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'admin', 'admin@test.local');
    const ana = await register(hw, 'Ana Reyes');
    insertAppt(ctx, ana, at(-1, 10), 'confirmed');
    insertAppt(ctx, ana, at(2, 10), 'confirmed');
    const snapshot = () => ({
      appts: ctx.db.prepare(`SELECT * FROM appointments ORDER BY id`).all(),
      screenings: ctx.db.prepare(`SELECT * FROM screenings ORDER BY id`).all(),
      audits: (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n,
    });
    const before = snapshot();
    for (const when of ['upcoming', 'past']) {
      expect((await hw.get(`/api/appointments?patientId=${ana}&when=${when}`)).status).toBe(200);
    }
    expect(snapshot()).toEqual(before);
  });

  it('authorization: staff roles allowed; bad, unknown and deleted patients refused; patients only see their own', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const { agent: pt, userId: ptUser } = await agentFor(ctx, 'patient', 'pt@test.local');
    const ana = await register(hw, 'Ana Reyes');
    const ben = await register(hw, 'Ben Cruz');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, ana);
    const anaAppt = insertAppt(ctx, ana, at(1, 10), 'confirmed', 'staff-only note');
    insertAppt(ctx, ben, at(2, 10), 'confirmed');

    expect((await request(ctx.app).get(`/api/appointments?patientId=${ana}`)).status).toBe(401);
    expect((await admin.get(`/api/appointments?patientId=${ana}`)).body.total).toBe(1);
    expect((await hw.get('/api/appointments?patientId=42')).status).toBe(400); // internal ids refused
    expect((await hw.get('/api/appointments?patientId=00000000-0000-4000-8000-00000000abcd')).status).toBe(404);
    expect((await hw.get(`/api/appointments?patientId=${ana}&when=later`)).status).toBe(400);

    // Patient portal: own record only, and the patient shape (no staff notes, no screening link).
    const own = await pt.get(`/api/appointments?patientId=${ana}&when=upcoming`);
    expect(own.status).toBe(200);
    expect(ids(own)).toEqual([anaAppt]);
    expect(own.body.appointments[0].notes).toBeNull();
    expect(own.body.appointments[0]).not.toHaveProperty('screening');
    expect((await pt.get(`/api/appointments?patientId=${ben}`)).status).toBe(403);

    // Deleted record: 404, its appointments are not listed.
    expect((await admin.delete(`/api/patients/${ben}`)).status).toBeLessThan(300);
    expect((await hw.get(`/api/appointments?patientId=${ben}`)).status).toBe(404);
  });
});
