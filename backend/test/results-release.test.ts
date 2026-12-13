import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath, deskAgent } from './helpers.js';

/**
 * pending_review → released: patients see results and PDFs only after a
 * staff member releases them; every patient-reachable read is enforced on
 * the server.
 */
describe('results release workflow', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let patient: ReturnType<typeof request.agent>;
  let screeningId: number;
  let patientId: number;
  let hwId: number;

  beforeEach(async () => {
    ctx = await createTestContext();
    hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const ptUserId = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    // Patient sign-in requires a verified email.
    ctx.db.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`).run(ptUserId);

    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });

    const created = await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Release Patient', dob: '1950-05-05', gender: 'female' });
    patientId = created.body.patient.id;
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptUserId, patientId);

    patient = request.agent(ctx.app);
    const login = await patient.post('/api/auth/patient/login').send({ email: 'pt@test.local', password: 'password-123' });
    expect(login.status).toBe(200);

    const session = await hw.post('/api/screenings').send({ patientId, laterality: 'od' });
    screeningId = session.body.screening.id;
    await hw.post(`/api/screenings/${screeningId}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${screeningId}/analyze`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${screeningId}/reports/patient_sheet/generate`);
  });
  afterEach(() => ctx.cleanup());

  const patientReads = () => [
    `/api/screenings/${screeningId}`,
    `/api/screenings/${screeningId}/timings`,
    `/api/screenings/${screeningId}/reports`,
    `/api/screenings/${screeningId}/reports/patient_sheet/pdf`,
  ];

  it('finishing a session puts its results in pending_review', async () => {
    const fin = await hw.post(`/api/screenings/${screeningId}/finish`);
    expect(fin.status).toBe(200);
    expect(fin.body.screening.status).toBe('pending_review');
  });

  it('hides unreleased results from the patient on every endpoint', async () => {
    await hw.post(`/api/screenings/${screeningId}/finish`);
    for (const url of patientReads()) {
      const res = await patient.get(url);
      expect(res.status, url).toBe(403);
      expect(res.body.error.code, url).toBe('RESULTS_NOT_RELEASED');
    }
    // Still listed (the portal shows "Pending Results"), without results.
    for (const url of [`/api/patients/${patientId}/screenings`, `/api/patients/${patientId}`]) {
      const row = (await patient.get(url)).body.screenings[0];
      expect(row.status, url).toBe('pending_review');
      expect(row.classification, url).toBeNull();
      expect(row.confidence, url).toBeNull();
    }
    // Staff still see everything.
    expect((await hw.get(`/api/screenings/${screeningId}`)).body.screening.classification).not.toBeNull();
  });

  it('release makes results and PDFs visible and is audit-logged with who and when', async () => {
    await hw.post(`/api/screenings/${screeningId}/finish`);
    const rel = await hw.post(`/api/screenings/${screeningId}/release`);
    expect(rel.status).toBe(200);
    expect(rel.body.screening.status).toBe('released');
    expect(rel.body.screening.reviewed_by).toBe(hwId);
    expect(rel.body.screening.reviewed_at).toBeTruthy();

    for (const url of patientReads()) {
      expect((await patient.get(url)).status, url).toBe(200);
    }
    const row = (await patient.get(`/api/patients/${patientId}/screenings`)).body.screenings[0];
    expect(row.classification).not.toBeNull();

    const audit = ctx.db
      .prepare(`SELECT actor_id, created_at FROM audit_logs WHERE action = 'screening.released' AND entity_id = ?`)
      .all(screeningId) as { actor_id: number; created_at: string }[];
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe(hwId);

    const logs = await (async () => {
      const admin = request.agent(ctx.app);
      await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
      await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
      return (await admin.get('/api/audit-logs?range=today')).body.logs as { action: string; label: string }[];
    })();
    expect(logs.find((l) => l.action === 'screening.released')?.label).toBe('Results Released');
  });

  it('only releases a screening that is awaiting review, once', async () => {
    // Still in progress.
    expect((await hw.post(`/api/screenings/${screeningId}/release`)).status).toBe(409);
    await hw.post(`/api/screenings/${screeningId}/finish`);
    expect((await hw.post(`/api/screenings/${screeningId}/release`)).status).toBe(200);
    expect((await hw.post(`/api/screenings/${screeningId}/release`)).status).toBe(409);
    // A released (or finished) session cannot be finished or cancelled again.
    expect((await hw.post(`/api/screenings/${screeningId}/cancel`)).status).toBe(409);
    expect((await hw.post(`/api/screenings/${screeningId}/finish`)).status).toBe(409);
  });

  it('patients cannot release results', async () => {
    await hw.post(`/api/screenings/${screeningId}/finish`);
    const res = await patient.post(`/api/screenings/${screeningId}/release`);
    expect(res.status).toBeGreaterThanOrEqual(401);
    expect(res.status).toBeLessThan(404);
    expect(
      (ctx.db.prepare(`SELECT status FROM screenings WHERE id = ?`).get(screeningId) as { status: string }).status,
    ).toBe('pending_review');
  });

  it('counts finished screenings (pending_review + released) on the dashboard', async () => {
    await hw.post(`/api/screenings/${screeningId}/finish`);
    const stats = (await hw.get('/api/dashboard/stats')).body;
    expect(stats.completedToday).toBe(1);
    const list = (await hw.get('/api/screenings?status=pending')).body;
    expect(list.counts).toMatchObject({ all: 1, released: 0, pending: 1 });
  });
});
