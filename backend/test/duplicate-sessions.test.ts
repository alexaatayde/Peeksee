import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { PRIVACY_NOTICE_VERSION } from '../src/services/consentService.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext, deskAgent } from './helpers.js';

/**
 * Audit B3 — accidental duplicate screening sessions.
 *  - POST /api/screenings `requestId` (stored in screenings.client_uuid):
 *    the same key returns the session it created; reused for anything else → 409 REQUEST_ID_REUSED.
 *  - One active (in_progress / captured / analyzed) session per patient,
 *    whatever the entry point → 409 ACTIVE_SCREENING_EXISTS with the session to resume.
 *  - Migration 024 triggers are the database guard behind the route check.
 */
const TZ = 'Asia/Manila';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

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

async function confirmedAppointment(hw: request.Agent, patientId: string, days = 1): Promise<number> {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  const start = clinicWallTimeToUtc(TZ, y, mo, d, 10, 0)!.toISOString();
  const front = await desk(hw);
  const res = await front.post('/api/appointments').send({ patientId, start });
  expect(res.status).toBe(201);
  await front.patch(`/api/appointments/${res.body.appointment.id}`).send({ status: 'confirmed' });
  return res.body.appointment.id as number;
}

const count = (ctx: TestContext, sql: string, ...args: unknown[]) => (ctx.db.prepare(sql).get(...args) as { n: number }).n;
const sessions = (ctx: TestContext) => count(ctx, `SELECT count(*) AS n FROM screenings`);
const startAudits = (ctx: TestContext) => count(ctx, `SELECT count(*) AS n FROM audit_logs WHERE action = 'screening.started'`);

describe('B3: duplicate screening sessions', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  async function setup(overrides: Record<string, unknown> = {}) {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ, ...overrides });
    const hw = await agentFor(ctx, 'healthworker', 'hw@test.local');
    const patientId = await register(hw.agent, 'Duplicate Guard');
    return { hw: hw.agent, hwId: hw.userId, patientId };
  }

  it('a single start creates one session, one audit entry, and stores the request id', async () => {
    const { hw, patientId } = await setup();
    const requestId = randomUUID();
    const res = await hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId });
    expect(res.status).toBe(201);
    expect(res.body.replayed).toBeUndefined();
    expect(sessions(ctx)).toBe(1);
    expect(startAudits(ctx)).toBe(1);
    expect(count(ctx, `SELECT count(*) AS n FROM screenings WHERE client_uuid = ?`, requestId)).toBe(1);
  });

  it('a repeated submission (double click) or a retry after a lost response returns the same session, no new row or audit', async () => {
    const { hw, patientId } = await setup();
    const requestId = randomUUID();
    const first = await hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId });
    // The response was "lost": the client resends the identical request.
    const retry = await hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId });
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);
    expect(retry.body.screening.id).toBe(first.body.screening.id);
    expect(retry.body.patient.id).toBe(patientId);
    expect(sessions(ctx)).toBe(1);
    expect(startAudits(ctx)).toBe(1);

    // Still answered the same way after the session moved on (here: finished).
    await hw.post(`/api/screenings/${first.body.screening.id}/finish`);
    const late = await hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId });
    expect(late.status).toBe(200);
    expect(late.body.screening).toMatchObject({ id: first.body.screening.id, status: 'pending_review' });
    expect(sessions(ctx)).toBe(1);
  });

  it('concurrent requests with the same request id produce one session', async () => {
    const { hw, patientId } = await setup();
    const requestId = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200 && r.body.replayed)).toHaveLength(4);
    expect(new Set(results.map((r) => r.body.screening.id)).size).toBe(1);
    expect(sessions(ctx)).toBe(1);
    expect(startAudits(ctx)).toBe(1);
  });

  it('refuses a request id reused for a different patient, eye, appointment or operator', async () => {
    const { hw, patientId } = await setup();
    const { agent: other } = await agentFor(ctx, 'healthworker', 'hw2@test.local');
    const otherPatient = await register(hw, 'Someone Else');
    const appt = await confirmedAppointment(hw, patientId);
    const requestId = randomUUID();
    await hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId });

    const variants = [
      { agent: hw, body: { patientId: otherPatient, laterality: 'od', requestId } },
      { agent: hw, body: { patientId, laterality: 'os', requestId } },
      { agent: hw, body: { patientId, laterality: 'od', requestId, appointmentId: appt } },
      { agent: other, body: { patientId, laterality: 'od', requestId } },
    ];
    for (const { agent, body } of variants) {
      const res = await agent.post('/api/screenings').send(body);
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect(res.body.error.code).toBe('REQUEST_ID_REUSED');
    }
    expect(sessions(ctx)).toBe(1);
    expect(startAudits(ctx)).toBe(1);
    expect((await hw.post('/api/screenings').send({ patientId, requestId: 'not-a-uuid' })).status).toBe(400);
  });

  it('two tabs (different request ids) for the same patient: the second is told to resume the first', async () => {
    const { hw, patientId } = await setup();
    const tab1 = await hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId: randomUUID() });
    const tab2 = await hw.post('/api/screenings').send({ patientId, laterality: 'os', requestId: randomUUID() });
    expect(tab2.status).toBe(409);
    expect(tab2.body.error.code).toBe('ACTIVE_SCREENING_EXISTS');
    expect(tab2.body.error.details).toEqual({ screeningId: tab1.body.screening.id, status: 'in_progress', fromAppointment: false });
    expect(sessions(ctx)).toBe(1);
    expect(startAudits(ctx)).toBe(1);
  });

  it('two health workers starting the same patient at once: exactly one session', async () => {
    const { hw, patientId } = await setup();
    const { agent: hw2 } = await agentFor(ctx, 'healthworker', 'hw2@test.local');
    const { agent: admin } = await agentFor(ctx, 'admin', 'admin@test.local');
    const results = await Promise.all([
      hw.post('/api/screenings').send({ patientId, laterality: 'od', requestId: randomUUID() }),
      hw2.post('/api/screenings').send({ patientId, laterality: 'os', requestId: randomUUID() }),
      admin.post('/api/screenings').send({ patientId, laterality: 'od' }), // older client: no request id
    ]);
    const created = results.filter((r) => r.status === 201);
    expect(created).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('ACTIVE_SCREENING_EXISTS');
      expect(r.body.error.details.screeningId).toBe(created[0].body.screening.id);
    }
    expect(sessions(ctx)).toBe(1);
    expect(startAudits(ctx)).toBe(1);
  });

  it('walk-in and appointment entry points cannot bypass each other', async () => {
    const { hw, patientId } = await setup();
    const appt = await confirmedAppointment(hw, patientId);

    // Walk-in first → the appointment start is refused, appointment left unlinked.
    const walkIn = await hw.post('/api/screenings').send({ patientId, requestId: randomUUID() });
    const viaAppt = await hw.post('/api/screenings').send({ patientId, appointmentId: appt, requestId: randomUUID() });
    expect(viaAppt.status).toBe(409);
    expect(viaAppt.body.error.code).toBe('ACTIVE_SCREENING_EXISTS');
    expect(viaAppt.body.error.details).toMatchObject({ screeningId: walkIn.body.screening.id, fromAppointment: false });
    expect(count(ctx, `SELECT count(*) AS n FROM screenings WHERE appointment_id = ?`, appt)).toBe(0);
    expect((await hw.get(`/api/appointments/${appt}`)).body.appointment.screening).toBeNull();

    // Appointment first → a walk-in is refused.
    await hw.post(`/api/screenings/${walkIn.body.screening.id}/cancel`);
    const linked = await hw.post('/api/screenings').send({ patientId, appointmentId: appt, requestId: randomUUID() });
    expect(linked.status).toBe(201);
    const walkIn2 = await hw.post('/api/screenings').send({ patientId, requestId: randomUUID() });
    expect(walkIn2.status).toBe(409);
    expect(walkIn2.body.error.details).toMatchObject({ screeningId: linked.body.screening.id, fromAppointment: true });
    expect(sessions(ctx)).toBe(2);
  });

  it('the existing session can be resumed (opened, captured, finished) and then a new one starts', async () => {
    const { hw, patientId } = await setup();
    const first = await hw.post('/api/screenings').send({ patientId, laterality: 'od' });
    const refused = await hw.post('/api/screenings').send({ patientId, laterality: 'od' });
    const resumeId = refused.body.error.details.screeningId as number;
    expect(resumeId).toBe(first.body.screening.id);

    // Resume: the existing session takes both eyes (B1) and finishes.
    expect((await hw.get(`/api/screenings/${resumeId}`)).status).toBe(200);
    for (const eye of ['od', 'os'] as const) {
      expect((await hw.post(`/api/screenings/${resumeId}/capture`).send({ eye })).status).toBe(201);
      // Still active after capture/analysis: no second session meanwhile.
      expect((await hw.post('/api/screenings').send({ patientId })).body.error.code).toBe('ACTIVE_SCREENING_EXISTS');
      expect((await hw.post(`/api/screenings/${resumeId}/analyze`).send({ eye })).status).toBe(201);
    }
    expect((await hw.post(`/api/screenings/${resumeId}/finish`)).status).toBe(200);
    expect((await hw.post('/api/screenings').send({ patientId })).status).toBe(201);
  });

  it('a cancelled session lets a new one start', async () => {
    const { hw, patientId } = await setup();
    const first = await hw.post('/api/screenings').send({ patientId });
    await hw.post(`/api/screenings/${first.body.screening.id}/cancel`);
    expect((await hw.post('/api/screenings').send({ patientId })).status).toBe(201);
  });

  it('pending-review and released history do not block a legitimate repeat screening', async () => {
    const { hw, patientId } = await setup();
    const s1 = (await hw.post('/api/screenings').send({ patientId, laterality: 'od' })).body.screening.id;
    await hw.post(`/api/screenings/${s1}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${s1}/analyze`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${s1}/finish`);
    const s2 = await hw.post('/api/screenings').send({ patientId }); // s1 awaiting review
    expect(s2.status).toBe(201);
    await hw.post(`/api/screenings/${s2.body.screening.id}/finish`);
    expect((await hw.post(`/api/screenings/${s1}/release`)).status).toBe(200);
    expect((await hw.post('/api/screenings').send({ patientId })).status).toBe(201); // s1 released
    expect(sessions(ctx)).toBe(3);
  });

  it('other patients are unaffected by one patient’s active session', async () => {
    const { hw, patientId } = await setup();
    const other = await register(hw, 'Independent Patient');
    await hw.post('/api/screenings').send({ patientId });
    expect((await hw.post('/api/screenings').send({ patientId: other })).status).toBe(201);
  });

  it('authorization, consent and patient status are checked before anything — and a replay is still authorized', async () => {
    const { hw, patientId } = await setup({ CONSENT_REQUIRED: true });
    const { agent: pt, userId: ptUser } = await agentFor(ctx, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptUser, patientId);

    const noConsent = await hw.post('/api/screenings').send({ patientId, requestId: randomUUID() });
    expect(noConsent.body.error.code).toBe('CONSENT_REQUIRED');
    const consent = await hw
      .post(`/api/patients/${patientId}/consents/assisted`)
      .send({ requestId: randomUUID(), noticeVersion: PRIVACY_NOTICE_VERSION, care: 'granted', signaturePng: PNG });
    expect(consent.status).toBe(201);

    const requestId = randomUUID();
    expect((await hw.post('/api/screenings').send({ patientId, requestId })).status).toBe(201);
    // A patient (or a patient-portal session) can't start or replay.
    expect((await pt.post('/api/screenings').send({ patientId, requestId })).status).toBe(403);

    // Archived and deleted records stay refused for new starts.
    const archived = await register(hw, 'Archived Patient');
    ctx.db.prepare(`UPDATE patients SET status = 'archived' WHERE uuid = ?`).run(archived);
    expect((await hw.post('/api/screenings').send({ patientId: archived })).status).toBe(409);
    ctx.db.prepare(`UPDATE patients SET deleted_at = datetime('now') WHERE uuid = ?`).run(patientId);
    expect((await hw.post('/api/screenings').send({ patientId, requestId })).status).toBe(404);
    expect(sessions(ctx)).toBe(1);
    expect(startAudits(ctx)).toBe(1);
  });

  it('the database refuses a second active session even outside the route (migration 024)', async () => {
    const { hw, patientId } = await setup();
    const first = await hw.post('/api/screenings').send({ patientId });
    const row = ctx.db.prepare(`SELECT patient_id, operator_id FROM screenings WHERE id = ?`).get(first.body.screening.id) as {
      patient_id: number;
      operator_id: number;
    };
    const insert = (code: string, status: string) =>
      ctx.db
        .prepare(`INSERT INTO screenings (screening_code, patient_id, operator_id, status) VALUES (?, ?, ?, ?)`)
        .run(code, row.patient_id, row.operator_id, status);
    for (const status of ['in_progress', 'captured', 'analyzed']) {
      expect(() => insert(`X-${status}`, status)).toThrow(/ACTIVE_SCREENING_EXISTS/);
    }
    // Ended rows are fine (history), and can't be turned back into a second active one.
    const ended = Number(insert('X-ended', 'pending_review').lastInsertRowid);
    expect(() => ctx.db.prepare(`UPDATE screenings SET status = 'in_progress' WHERE id = ?`).run(ended)).toThrow(
      /ACTIVE_SCREENING_EXISTS/,
    );
    // Normal progress of the one active session is unaffected.
    expect((await hw.post(`/api/screenings/${first.body.screening.id}/capture`).send({ eye: 'od' })).status).toBe(201);
  });

  it('existing duplicate active sessions (from before the rule) are left alone; the newest is offered to resume', async () => {
    const { hw, patientId } = await setup();
    const first = await hw.post('/api/screenings').send({ patientId });
    const row = ctx.db.prepare(`SELECT patient_id, operator_id FROM screenings WHERE id = ?`).get(first.body.screening.id) as {
      patient_id: number;
      operator_id: number;
    };
    // Simulate legacy data written before migration 024.
    ctx.db.exec('DROP TRIGGER screenings_one_active_insert');
    const legacy = Number(
      ctx.db
        .prepare(`INSERT INTO screenings (screening_code, patient_id, operator_id, status) VALUES ('LEGACY', ?, ?, 'in_progress')`)
        .run(row.patient_id, row.operator_id).lastInsertRowid,
    );
    const res = await hw.post('/api/screenings').send({ patientId });
    expect(res.body.error.code).toBe('ACTIVE_SCREENING_EXISTS');
    expect(res.body.error.details.screeningId).toBe(legacy);
    // Both still work: the leftover can be cancelled by staff, nothing auto-expires.
    expect((await hw.post(`/api/screenings/${legacy}/cancel`)).status).toBe(200);
    expect((await hw.post('/api/screenings').send({ patientId })).body.error.details.screeningId).toBe(first.body.screening.id);
  });
});
