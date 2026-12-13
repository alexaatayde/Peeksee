import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginCookie, loginPath, type TestContext, deskAgent } from './helpers.js';

/**
 * Appointment → screening integration (migration 023 screenings.appointment_id).
 * POST /api/screenings takes an optional appointmentId: same patient,
 * Confirmed, no live screening yet. The appointment's status never changes
 * as a side effect of starting, finishing or releasing the screening.
 */
const TZ = 'Asia/Manila';

function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}

async function agentFor(ctx: TestContext, role: 'healthworker' | 'admin' | 'patient' | 'superadmin', email: string) {
  const userId = await insertActiveUser(ctx.db, role, email);
  const agent = request.agent(ctx.app);
  await agent.post(loginPath(email)).send({ email, password: 'password-123' });
  contextOf.set(agent, ctx);
  return { agent, userId };
}

/** The test context an agent belongs to: front-desk setup (registering,
 *  booking, confirming) goes through that context's Secretary (P3). */
const contextOf = new WeakMap<object, TestContext>();
const desk = (staff: request.Agent) => deskAgent(contextOf.get(staff)!);

async function register(hw: request.Agent, fullName: string): Promise<string> {
  const res = await (await desk(hw)).post('/api/patients').send({ fullName, dob: '1958-04-02', gender: 'male' });
  expect(res.status).toBe(201);
  return res.body.patient.id as string;
}

let slotDay = 1;
/** Books (and by default confirms) an appointment in a fresh future slot. */
async function book(hw: request.Agent, patientId: string, status: 'pending' | 'confirmed' = 'confirmed'): Promise<number> {
  const front = await desk(hw);
  const res = await front.post('/api/appointments').send({ patientId, start: at(slotDay++, 10) });
  expect(res.status).toBe(201);
  const id = res.body.appointment.id as number;
  if (status === 'confirmed') expect((await front.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(200);
  return id;
}

const apptStatus = (ctx: TestContext, id: number) =>
  (ctx.db.prepare(`SELECT status FROM appointments WHERE id = ?`).get(id) as { status: string }).status;
const linkedRows = (ctx: TestContext, appointmentId: number) =>
  ctx.db.prepare(`SELECT id, status FROM screenings WHERE appointment_id = ? ORDER BY id`).all(appointmentId) as {
    id: number;
    status: string;
  }[];

describe('appointment → screening', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('starts a screening from a Confirmed appointment and links it; the appointment stays Confirmed', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw, userId: hwId } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Linked Patient');
    const apptId = await book(hw, patientId);

    const res = await hw.post('/api/screenings').send({ patientId, laterality: 'od', appointmentId: apptId });
    expect(res.status).toBe(201);
    expect(res.body.screening.appointment_id).toBe(apptId);
    expect(res.body.screening.patient_id).toBe(patientId);
    expect(apptStatus(ctx, apptId)).toBe('confirmed');

    // Audit records the association.
    const audit = ctx.db
      .prepare(`SELECT actor_id, details FROM audit_logs WHERE action = 'screening.started' AND entity_id = ?`)
      .get(res.body.screening.id) as { actor_id: number; details: string };
    expect(audit.actor_id).toBe(hwId);
    expect(JSON.parse(audit.details).appointmentId).toBe(apptId);

    // Staff views: screening detail names the appointment; the appointment row names the screening.
    const detail = await hw.get(`/api/screenings/${res.body.screening.id}`);
    expect(detail.body.appointment).toMatchObject({ id: apptId, status: 'confirmed' });
    const one = await hw.get(`/api/appointments/${apptId}`);
    expect(one.body.appointment.screening).toEqual({ id: res.body.screening.id, status: 'in_progress' });
    const list = await hw.get('/api/appointments');
    expect(list.body.appointments.find((a: { id: number }) => a.id === apptId).screening.id).toBe(res.body.screening.id);
    // Patient record history carries the appointment time.
    const record = await hw.get(`/api/patients/${patientId}`);
    expect(record.body.screenings[0].appointment_scheduled_at).toBe(one.body.appointment.scheduledAt);
  });

  it('walk-in screenings still work without an appointment and show no link', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Walk In');
    const res = await hw.post('/api/screenings').send({ patientId, laterality: 'os' });
    expect(res.status).toBe(201);
    expect(res.body.screening.appointment_id).toBeNull();
    expect((await hw.get(`/api/screenings/${res.body.screening.id}`)).body.appointment).toBeNull();
    expect((await hw.get(`/api/patients/${patientId}`)).body.screenings[0].appointment_scheduled_at).toBeNull();
  });

  it('a Pending appointment must be confirmed first (explicit staff action), then the start succeeds', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Pending Patient');
    const apptId = await book(hw, patientId, 'pending');

    const refused = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('APPOINTMENT_NOT_CONFIRMED');
    expect(apptStatus(ctx, apptId)).toBe('pending'); // not silently confirmed
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM screenings`).get()).toEqual({ n: 0 });

    // Confirming is the front desk's action (P3), not the Doctor's.
    expect((await hw.patch(`/api/appointments/${apptId}`).send({ status: 'confirmed' })).status).toBe(403);
    expect((await (await desk(hw)).patch(`/api/appointments/${apptId}`).send({ status: 'confirmed' })).status).toBe(200);
    const ok = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect(ok.status).toBe(201);
    expect(ok.body.screening.appointment_id).toBe(apptId);
  });

  it.each(['completed', 'declined', 'cancelled'] as const)('a %s appointment cannot start a new screening', async (final) => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Closed Patient');
    const apptId = await book(hw, patientId, final === 'declined' ? 'pending' : 'confirmed');
    if (final === 'completed') {
      // Fixture: completion now needs a finished screening (P3); this test is
      // about the closed appointment, so the status is set directly.
      ctx.db.prepare(`UPDATE appointments SET status = 'completed' WHERE id = ?`).run(apptId);
    } else {
      expect((await (await desk(hw)).patch(`/api/appointments/${apptId}`).send({ status: final })).status).toBe(200);
    }

    const res = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('APPOINTMENT_CLOSED');
    expect(linkedRows(ctx, apptId)).toEqual([]);
  });

  it('refuses another patient’s appointment, unknown ids and malformed ids', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const alice = await register(hw, 'Alice Owner');
    const bob = await register(hw, 'Bob Other');
    const apptId = await book(hw, alice);

    const cross = await hw.post('/api/screenings').send({ patientId: bob, appointmentId: apptId });
    expect(cross.status).toBe(409);
    expect(cross.body.error.code).toBe('APPOINTMENT_PATIENT_MISMATCH');

    const missing = await hw.post('/api/screenings').send({ patientId: alice, appointmentId: 999999 });
    expect(missing.status).toBe(404);

    for (const bad of [0, -1, 1.5, '1', 'abc']) {
      const res = await hw.post('/api/screenings').send({ patientId: alice, appointmentId: bad });
      expect(res.status, String(bad)).toBe(400);
    }
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM screenings`).get()).toEqual({ n: 0 });
  });

  it('refuses a deleted patient’s appointment', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Deleted Patient');
    const apptId = await book(hw, patientId);
    ctx.db.prepare(`UPDATE patients SET deleted_at = datetime('now') WHERE uuid = ?`).run(patientId);
    const res = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect(res.status).toBe(404);
    expect(linkedRows(ctx, apptId)).toEqual([]);
  });

  it('patients and patient-portal sessions cannot start or read appointment links', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: pt, userId: ptUser } = await agentFor(ctx, 'patient', 'pt@test.local');
    const patientId = await register(hw, 'Portal Patient');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, patientId);
    const apptId = await book(hw, patientId);

    expect((await pt.post('/api/screenings').send({ patientId, appointmentId: apptId })).status).toBe(403);
    expect((await pt.get(`/api/appointments/${apptId}`)).status).toBe(403);
    // The patient's own list carries no staff screening link.
    const own = await pt.get('/api/appointments');
    expect(own.status).toBe(200);
    expect(own.body.appointments[0]).not.toHaveProperty('screening');
    expect(linkedRows(ctx, apptId)).toEqual([]);
  });

  it('care consent is still required when starting from an appointment', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ, CONSENT_REQUIRED: true });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'No Consent');
    const apptId = await book(hw, patientId);
    const res = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONSENT_REQUIRED');
    expect(linkedRows(ctx, apptId)).toEqual([]);
  });

  it('repeated and concurrent starts create exactly one linked screening', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const patientId = await register(hw, 'Double Click');
    const apptId = await book(hw, patientId);

    const results = await Promise.all([
      hw.post('/api/screenings').send({ patientId, appointmentId: apptId }),
      hw.post('/api/screenings').send({ patientId, appointmentId: apptId }),
      admin.post('/api/screenings').send({ patientId, appointmentId: apptId }),
    ]);
    const created = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status === 409);
    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(2);
    for (const r of refused) {
      expect(r.body.error.code).toBe('APPOINTMENT_HAS_SCREENING');
      expect(r.body.error.details.screeningId).toBe(created[0].body.screening.id);
    }
    expect(linkedRows(ctx, apptId)).toHaveLength(1);

    // A retry later is refused the same way.
    const again = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect(again.body.error.code).toBe('APPOINTMENT_HAS_SCREENING');
  });

  it('the database refuses a second live screening for one appointment (unique index)', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Index Guard');
    const apptId = await book(hw, patientId);
    const first = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    const row = ctx.db.prepare(`SELECT * FROM screenings WHERE id = ?`).get(first.body.screening.id) as Record<string, unknown>;
    expect(() =>
      ctx.db
        .prepare(
          // A finished (not active) row, so migration 024's one-active trigger isn't what refuses it.
          `INSERT INTO screenings (screening_code, patient_id, operator_id, appointment_id, status) VALUES ('X1', ?, ?, ?, 'pending_review')`,
        )
        .run(row.patient_id, row.operator_id, apptId),
    ).toThrow(/UNIQUE constraint failed: screenings\.appointment_id/);
    // And an appointment that doesn't exist is a foreign-key violation.
    expect(() =>
      ctx.db
        .prepare(`INSERT INTO screenings (screening_code, patient_id, operator_id, appointment_id, status) VALUES ('X2', ?, ?, 424242, 'pending_review')`)
        .run(row.patient_id, row.operator_id),
    ).toThrow(/FOREIGN KEY/);
  });

  it('a cancelled session frees the appointment for a new start; the cancelled one stays linked', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Restart Patient');
    const apptId = await book(hw, patientId);
    const first = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect((await hw.post(`/api/screenings/${first.body.screening.id}/cancel`)).status).toBe(200);
    expect((await hw.get(`/api/appointments/${apptId}`)).body.appointment.screening).toBeNull();

    const second = await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
    expect(second.status).toBe(201);
    expect(linkedRows(ctx, apptId).map((r) => r.status)).toEqual(['cancelled', 'in_progress']);
  });

  it('OD and OS, retakes and re-analysis stay in the one linked session; finish and release never complete the appointment', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'Both Eyes');
    const apptId = await book(hw, patientId);
    const start = await hw.post('/api/screenings').send({ patientId, laterality: 'od', appointmentId: apptId });
    const sid = start.body.screening.id as number;

    for (const eye of ['od', 'os'] as const) {
      expect((await hw.post(`/api/screenings/${sid}/capture`).send({ eye })).status).toBe(201);
      expect((await hw.post(`/api/screenings/${sid}/analyze`).send({ eye })).status).toBe(201);
    }
    // Retake + re-analysis of OD inside the same session.
    expect((await hw.post(`/api/screenings/${sid}/capture`).send({ eye: 'od' })).status).toBe(201);
    expect((await hw.post(`/api/screenings/${sid}/analyze`).send({ eye: 'od' })).status).toBe(201);

    expect(linkedRows(ctx, apptId)).toEqual([{ id: sid, status: expect.any(String) }]);
    const eyes = ctx.db.prepare(`SELECT DISTINCT eye FROM screening_images WHERE screening_id = ? ORDER BY eye`).all(sid);
    expect(eyes).toEqual([{ eye: 'od' }, { eye: 'os' }]);

    expect((await hw.post(`/api/screenings/${sid}/finish`)).status).toBe(200);
    expect(apptStatus(ctx, apptId)).toBe('confirmed');
    expect((await hw.get(`/api/appointments/${apptId}`)).body.appointment.screening.status).toBe('pending_review');

    const rel = await hw.post(`/api/screenings/${sid}/release`);
    expect(rel.status).toBe(200);
    expect(apptStatus(ctx, apptId)).toBe('confirmed');

    // Completion stays an explicit staff action — and the link survives it.
    expect((await hw.patch(`/api/appointments/${apptId}`).send({ status: 'completed' })).status).toBe(200);
    expect((await hw.get(`/api/screenings/${sid}`)).body.appointment).toMatchObject({ id: apptId, status: 'completed' });
    // The Doctor's appointment view is Confirmed-only; the link is kept (staff with every status see it).
    expect((await hw.get(`/api/appointments/${apptId}`)).status).toBe(404);
    expect(linkedRows(ctx, apptId)).toEqual([{ id: sid, status: 'released' }]);
    // A completed appointment takes no new screening.
    expect((await hw.post('/api/screenings').send({ patientId, appointmentId: apptId })).body.error.code).toBe('APPOINTMENT_CLOSED');
  });

  it('CR2 is unchanged: a linked screening with an unanalyzed captured eye cannot be released', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw, 'CR2 Patient');
    const apptId = await book(hw, patientId);
    const sid = (await hw.post('/api/screenings').send({ patientId, laterality: 'od', appointmentId: apptId })).body.screening.id;
    await hw.post(`/api/screenings/${sid}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${sid}/analyze`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${sid}/capture`).send({ eye: 'os' }); // captured, never analyzed
    await hw.post(`/api/screenings/${sid}/finish`);
    const rel = await hw.post(`/api/screenings/${sid}/release`);
    expect(rel.status).toBe(409);
    expect(rel.body.error.code).toBe('RELEASE_NOT_ELIGIBLE');
    expect(apptStatus(ctx, apptId)).toBe('confirmed');
  });

  it('linked screening changes reach the staff room only, as appointment:update action "screening"', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    attachSocket(ctx.server, ctx.db, ctx.config);
    const { agent: hw } = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const ptUser = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    const patientId = await register(hw, 'Live Patient');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, patientId);
    const apptId = await book(hw, patientId);

    const port = ctx.port;
    const connect = (cookie: string) =>
      new Promise<Socket>((resolve, reject) => {
        const s = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
      });
    const staff = await connect(await loginCookie(ctx.app, 'hw@test.local', 'password-123'));
    const patient = await connect(await loginCookie(ctx.app, 'pt@test.local', 'password-123'));
    const patientEvents: unknown[] = [];
    patient.on('appointment:update', (p) => patientEvents.push(p));
    try {
      const got = new Promise<Record<string, unknown>>((resolve) => staff.once('appointment:update', resolve));
      await hw.post('/api/screenings').send({ patientId, appointmentId: apptId });
      expect(await got).toMatchObject({ appointmentId: apptId, patientId, status: 'confirmed', action: 'screening' });
      await new Promise((r) => setTimeout(r, 200));
      expect(patientEvents).toEqual([]);
    } finally {
      staff.close();
      patient.close();
    }
  });

  it('existing screenings keep a NULL appointment after the migration (no guessed links)', async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
    const cols = ctx.db.prepare(`PRAGMA table_info(screenings)`).all() as { name: string; notnull: number; dflt_value: unknown }[];
    const col = cols.find((c) => c.name === 'appointment_id')!;
    expect(col).toBeDefined();
    expect(col.notnull).toBe(0);
    expect(col.dflt_value).toBeNull();
    const fks = ctx.db.prepare(`PRAGMA foreign_key_list(screenings)`).all() as { table: string; from: string }[];
    expect(fks).toContainEqual(expect.objectContaining({ table: 'appointments', from: 'appointment_id' }));
  });
});
