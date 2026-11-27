import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

/** The patient UUID is the only patient identifier outside the server. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let ctx: TestContext;
let admin: ReturnType<typeof request.agent>;
let patient: { id: string; patient_code: string };
let internalId: number;

beforeEach(async () => {
  ctx = await createTestContext();
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  admin = request.agent(ctx.app);
  await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
  patient = (await admin.post('/api/patients').send({ fullName: 'Public Id', dob: '1950-01-01', gender: 'male' })).body.patient;
  internalId = (ctx.db.prepare(`SELECT id FROM patients WHERE uuid = ?`).get(patient.id) as { id: number }).id;
});
afterEach(() => ctx.cleanup());

describe('patient identity across the API', () => {
  it('responses identify the patient by UUID and never expose the integer key', async () => {
    expect(patient.id).toMatch(UUID);
    expect(patient).not.toHaveProperty('uuid');
    const screening = (await admin.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' })).body.screening;
    expect(screening.patient_id).toBe(patient.id);

    const record = (await admin.get(`/api/patients/${patient.id}`)).body;
    expect(record.patient.id).toBe(patient.id);
    expect(record.screenings[0].patient_id).toBe(patient.id);
    expect((await admin.get(`/api/screenings/${screening.id}`)).body.patient.id).toBe(patient.id);
    expect((await admin.get('/api/screenings')).body.screenings[0].patientId).toBe(patient.id);
    expect((await admin.get('/api/dashboard/stats')).body.recentScreenings[0].patientId).toBe(patient.id);
    const logs = (await admin.get('/api/audit-logs?range=today')).body.logs as { patient: { id: string } | null; entityType: string; entityId: unknown }[];
    for (const log of logs.filter((l) => l.patient)) expect(log.patient!.id).toBe(patient.id);
    for (const log of logs.filter((l) => l.entityType === 'patient')) expect(log.entityId).toBe(patient.id);
    // The internal integer appears in no response body we produced above.
    expect(JSON.stringify(record)).not.toContain(`"patient_id":${internalId}`);
  });

  it('refuses integer ids in URLs and request bodies', async () => {
    expect((await admin.get(`/api/patients/${internalId}`)).status).toBe(400);
    expect((await admin.patch(`/api/patients/${internalId}`).send({ phone: '1' })).status).toBe(400);
    expect((await admin.post('/api/screenings').send({ patientId: internalId })).status).toBe(400);
    // An unknown (well-formed) UUID is a plain 404.
    expect((await admin.get('/api/patients/11111111-1111-4111-8111-111111111111')).status).toBe(404);
  });
});
