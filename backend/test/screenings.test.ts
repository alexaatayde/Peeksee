import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

async function makeVerifiedPatient(admin: ReturnType<typeof request.agent>) {
  const created = await admin.post('/api/patients').send({
    fullName: 'Screen Patient',
    dob: '1955-03-12',
    gender: 'female',
  });
  const verified = created; // the Patient ID is assigned at registration
  return verified.body.patient as { id: number; patient_code: string };
}

describe('screenings', () => {
  let ctx: TestContext;
  let admin: ReturnType<typeof request.agent>;
  let hw: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    admin = request.agent(ctx.app);
    hw = request.agent(ctx.app);
    await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  it('starts a session: patient + laterality, timings record, code generated', async () => {
    const patient = await makeVerifiedPatient(admin);
    const res = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od', patientIdEntryMs: 4200 });
    expect(res.status).toBe(201);
    expect(res.body.screening.status).toBe('in_progress');
    expect(res.body.screening.laterality).toBe('od');
    expect(res.body.screening.screening_code).toContain(patient.patient_code);
    const timings = JSON.parse(res.body.screening.timings);
    expect(timings.patient_id_entry).toBe(4200);
  });

  it('dashboard stats expose 7-day trends, recent screenings and screening days', async () => {
    const patient = await makeVerifiedPatient(admin);
    const session = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    const res = await admin.get('/api/dashboard/stats');
    expect(res.status).toBe(200);
    expect(res.body.trends.patients).toEqual({ current: 1, previous: 0 });
    expect(res.body.trends.sessions).toEqual({ current: 1, previous: 0 });
    expect(res.body.trends.completed).toEqual({ current: 0, previous: 0 });
    expect(res.body.recentScreenings).toHaveLength(1);
    expect(res.body.recentScreenings[0]).toMatchObject({
      id: session.body.screening.id,
      status: 'in_progress',
      patientCode: patient.patient_code,
      patientName: 'Screen Patient',
    });
    expect(Object.values(res.body.screeningDays)).toEqual([1]);
  });

  it('reports firstCaptureAt: null before capture, set at the first capture, kept on retake', async () => {
    const patient = await makeVerifiedPatient(admin);
    const session = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    const id = session.body.screening.id as number;

    const before = await hw.get(`/api/screenings/${id}`);
    expect(before.status).toBe(200);
    expect(before.body.firstCaptureAt).toBeNull();

    const pressedAt = Date.now();
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    const first = await hw.get(`/api/screenings/${id}`);
    const firstAt = new Date(first.body.firstCaptureAt).getTime();
    // SQLite timestamps have 1 s resolution.
    expect(Math.abs(firstAt - pressedAt)).toBeLessThan(2000);

    // A retake replaces the images but must not restart the timer.
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    const retake = await hw.get(`/api/screenings/${id}`);
    expect(retake.body.firstCaptureAt).toBe(first.body.firstCaptureAt);
  });

  it('captures an eye through the IR→white sequence and stores the image', async () => {
    const patient = await makeVerifiedPatient(admin);
    const session = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'os' });
    const id = session.body.screening.id as number;

    const capture = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'os' });
    expect(capture.status).toBe(201);
    // LED sequence order: white on → capture done → restore.
    expect(capture.body.steps).toEqual(['white on', 'capture done', 'restore off']);
    expect(capture.body.timings.capture_os).toBeGreaterThan(0);
    // Triple-shot capture for temporal averaging (Increment 3).
    expect(capture.body.shots).toBe(3);

    const image = capture.body.image as { path: string; width: number };
    expect(fs.existsSync(image.path)).toBe(true);
    const rows = ctx.db
      .prepare(`SELECT eye, image_path, shot_index, capture_group FROM screening_images WHERE screening_id = ? ORDER BY shot_index`)
      .all(id) as { eye: string; image_path: string; shot_index: number; capture_group: string }[];
    expect(rows.length).toBe(3);
    expect(rows.every((r) => r.eye === 'os')).toBe(true);
    expect(rows.map((r) => r.shot_index)).toEqual([0, 1, 2]);
    expect(new Set(rows.map((r) => r.capture_group)).size).toBe(1);

    const detail = await hw.get(`/api/screenings/${id}`);
    expect(detail.body.screening.status).toBe('captured');
    expect(detail.body.images.length).toBe(3);
  });

  it('finish and cancel stamp total timings and status', async () => {
    const patient = await makeVerifiedPatient(admin);
    const s1 = await hw.post('/api/screenings').send({ patientId: patient.id });

    const finished = await hw.post(`/api/screenings/${s1.body.screening.id}/finish`);
    // Results wait for review before the patient can see them.
    expect(finished.body.screening.status).toBe('pending_review');
    const t1 = JSON.parse(finished.body.screening.timings);
    expect(typeof t1.total).toBe('number');

    // One unfinished session per patient (audit B3): the second starts after the first ended.
    const s2 = await hw.post('/api/screenings').send({ patientId: patient.id });

    const cancelled = await hw.post(`/api/screenings/${s2.body.screening.id}/cancel`);
    expect(cancelled.body.screening.status).toBe('cancelled');

    // Capture after completion is refused.
    expect((await hw.post(`/api/screenings/${s1.body.screening.id}/capture`).send({ eye: 'od' })).status).toBe(409);
  });

  it('patient role: own screenings only', async () => {
    const patientA = await makeVerifiedPatient(admin);
    const created = await admin.post('/api/patients').send({
      fullName: 'Other Patient',
      dob: '1940-01-01',
      gender: 'male',
    });
    const patientB = created.body.patient as { id: number };

    await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE patients SET user_id = (SELECT id FROM users WHERE email='pt@test.local'), verified_at = datetime('now') WHERE uuid = ?`).run(
      patientA.id,
    );
    const patient = request.agent(ctx.app);
    await patient.post(loginPath('pt@test.local')).send({ email: 'pt@test.local', password: 'password-123' });

    const mine = await hw.post('/api/screenings').send({ patientId: patientA.id });
    const theirs = await hw.post('/api/screenings').send({ patientId: patientB.id });

    // Own screening: hidden until the results are released, then readable.
    const unreleased = await patient.get(`/api/screenings/${mine.body.screening.id}`);
    expect(unreleased.status).toBe(403);
    expect(unreleased.body.error.code).toBe('RESULTS_NOT_RELEASED');
    // Release needs a current AI result for the screened eye (audit CR2).
    await hw.post(`/api/screenings/${mine.body.screening.id}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${mine.body.screening.id}/analyze`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${mine.body.screening.id}/finish`);
    await hw.post(`/api/screenings/${mine.body.screening.id}/release`);
    expect((await patient.get(`/api/screenings/${mine.body.screening.id}`)).status).toBe(200);
    expect((await patient.get(`/api/screenings/${theirs.body.screening.id}`)).status).toBe(403);

    // Patients cannot start or capture screenings.
    expect((await patient.post('/api/screenings').send({ patientId: patientA.id })).status).toBe(403);
  });

  it("lists patient reports with status counts, search and status filter", async () => {
    const patient = await makeVerifiedPatient(admin);
    // One unfinished session per patient (audit B3): each session ends before the next starts.
    const s1 = await hw.post("/api/screenings").send({ patientId: patient.id, laterality: "od" });
    // Release needs a current AI result for the screened eye (audit CR2).
    await hw.post(`/api/screenings/${s1.body.screening.id}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${s1.body.screening.id}/analyze`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${s1.body.screening.id}/finish`);
    await hw.post(`/api/screenings/${s1.body.screening.id}/release`);
    const s3 = await hw.post("/api/screenings").send({ patientId: patient.id, laterality: "od" });
    await hw.post(`/api/screenings/${s3.body.screening.id}/cancel`);
    expect((await hw.post("/api/screenings").send({ patientId: patient.id, laterality: "os" })).status).toBe(201);

    const all = await admin.get("/api/screenings");
    expect(all.status).toBe(200);
    // P4 adds the Screening Sessions counts (open = started, not finished; review = awaiting release).
    expect(all.body.counts).toEqual({ all: 2, released: 1, completed: 1, pending: 1, open: 1, review: 0 });
    expect(all.body.screenings[0]).toMatchObject({ patientCode: patient.patient_code, patientName: "Screen Patient" });

    const released = await hw.get("/api/screenings?status=released");
    expect(released.body.total).toBe(1);
    expect(released.body.screenings[0].id).toBe(s1.body.screening.id);
    // 'completed' is still accepted as the old name for 'released'.
    expect((await hw.get("/api/screenings?status=completed")).body.total).toBe(1);

    const search = await hw.get("/api/screenings?q=nobody");
    expect(search.body.total).toBe(0);
    expect((await hw.get("/api/screenings?q=screen%20pat")).body.total).toBe(2);
  });

  it('audits screening lifecycle', async () => {
    const patient = await makeVerifiedPatient(admin);
    const session = await hw.post('/api/screenings').send({ patientId: patient.id });
    const id = session.body.screening.id as number;
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${id}/finish`);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map(
      (r) => r.action,
    );
    expect(actions).toContain('screening.started');
    expect(actions).toContain('screening.image_captured');
    expect(actions).toContain('screening.completed');
  });
});
