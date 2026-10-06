import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

async function makeVerifiedPatient(admin: ReturnType<typeof request.agent>) {
  const created = await admin.post('/api/patients').send({
    fullName: 'Screen Patient',
    dob: '1955-03-12',
    gender: 'female',
  });
  const verified = await admin.post(`/api/patients/${created.body.patient.id}/verify`);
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
    await admin.post('/api/auth/login').send({ email: 'admin@test.local', password: 'password-123' });
    await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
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

  it('captures an eye through the IR→white sequence and stores the image', async () => {
    const patient = await makeVerifiedPatient(admin);
    const session = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'os' });
    const id = session.body.screening.id as number;

    const capture = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'os' });
    expect(capture.status).toBe(201);
    // LED sequence order: white on → capture done → restore.
    expect(capture.body.steps).toEqual(['white on', 'capture done', 'restore off']);
    expect(capture.body.timings.capture_os).toBeGreaterThan(0);

    const image = capture.body.image as { path: string; width: number };
    expect(fs.existsSync(image.path)).toBe(true);
    const row = ctx.db.prepare(`SELECT eye, image_path FROM screening_images WHERE screening_id = ?`).get(id) as {
      eye: string;
      image_path: string;
    };
    expect(row.eye).toBe('os');

    const detail = await hw.get(`/api/screenings/${id}`);
    expect(detail.body.screening.status).toBe('captured');
    expect(detail.body.images.length).toBe(1);
  });

  it('finish and cancel stamp total timings and status', async () => {
    const patient = await makeVerifiedPatient(admin);
    const s1 = await hw.post('/api/screenings').send({ patientId: patient.id });
    const s2 = await hw.post('/api/screenings').send({ patientId: patient.id });

    const finished = await hw.post(`/api/screenings/${s1.body.screening.id}/finish`);
    expect(finished.body.screening.status).toBe('completed');
    const t1 = JSON.parse(finished.body.screening.timings);
    expect(typeof t1.total).toBe('number');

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
    await admin.post(`/api/patients/${created.body.patient.id}/verify`);
    const patientB = created.body.patient as { id: number };

    await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE patients SET user_id = (SELECT id FROM users WHERE email='pt@test.local') WHERE id = ?`).run(
      patientA.id,
    );
    const patient = request.agent(ctx.app);
    await patient.post('/api/auth/login').send({ email: 'pt@test.local', password: 'password-123' });

    const mine = await hw.post('/api/screenings').send({ patientId: patientA.id });
    const theirs = await hw.post('/api/screenings').send({ patientId: patientB.id });

    expect((await patient.get(`/api/screenings/${mine.body.screening.id}`)).status).toBe(200);
    expect((await patient.get(`/api/screenings/${theirs.body.screening.id}`)).status).toBe(403);

    // Patients cannot start or capture screenings.
    expect((await patient.post('/api/screenings').send({ patientId: patientA.id })).status).toBe(403);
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
