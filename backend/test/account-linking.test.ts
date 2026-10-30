import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

/**
 * In-person account linking: staff check the patient's ID at the screening
 * and link the online account to the patient record. Only linked accounts
 * see released results. Email reassignment is staff-only and logged.
 */

let ctx: TestContext;
let hw: ReturnType<typeof request.agent>;
let hwId: number;

/** Self-registers a patient and confirms their email (as the link would). */
async function registeredPatient(email: string) {
  await request(ctx.app).post('/api/auth/patient/signup').send({
    fullName: 'Online Patient',
    email,
    password: 'password-123',
    dob: '1958-08-08',
    gender: 'female',
  });
  const user = ctx.db.prepare(`SELECT id FROM users WHERE email = ?`).get(email) as { id: number };
  ctx.db.prepare(`UPDATE users SET email_verified = 1, status = 'active' WHERE id = ?`).run(user.id);
  const record = ctx.db.prepare(`SELECT uuid AS id FROM patients WHERE user_id = ?`).get(user.id) as { id: string };
  const agent = request.agent(ctx.app);
  expect((await agent.post('/api/auth/patient/login').send({ email, password: 'password-123' })).status).toBe(200);
  return { userId: user.id, recordId: record.id, agent };
}

async function releasedScreening(patientId: number) {
  const id = (await hw.post('/api/screenings').send({ patientId, laterality: 'od' })).body.screening.id as number;
  await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
  await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
  await hw.post(`/api/screenings/${id}/finish`);
  await hw.post(`/api/screenings/${id}/release`);
  return id;
}

const audit = (action: string) =>
  ctx.db.prepare(`SELECT actor_id, details FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as {
    actor_id: number;
    details: string;
  }[];

beforeEach(async () => {
  ctx = await createTestContext();
  hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  hw = request.agent(ctx.app);
  await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
});
afterEach(() => ctx.cleanup());

describe('in-person account linking', () => {
  it('an unlinked account sees no results, even released ones; linking after an ID check reveals them', async () => {
    const pt = await registeredPatient('online@test.local');
    const screeningId = await releasedScreening(pt.recordId);

    const before = await pt.agent.get(`/api/screenings/${screeningId}`);
    expect(before.status).toBe(403);
    expect(before.body.error.code).toBe('ACCOUNT_NOT_LINKED');
    expect((await pt.agent.get(`/api/screenings/${screeningId}/reports/patient_sheet/pdf`)).status).toBe(403);
    const listed = (await pt.agent.get(`/api/patients/${pt.recordId}/screenings`)).body.screenings[0];
    expect(listed.classification).toBeNull();

    const link = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ email: 'online@test.local' });
    expect(link.status).toBe(200);
    expect(link.body.account).toMatchObject({ linked: true, email: 'online@test.local', confirmedBy: hwId });
    expect(link.body.account.identityConfirmedAt).toBeTruthy();

    expect((await pt.agent.get(`/api/screenings/${screeningId}`)).status).toBe(200);
    expect((await pt.agent.get(`/api/patients/${pt.recordId}/screenings`)).body.screenings[0].classification).not.toBeNull();

    const logged = audit('patient.account_linked');
    expect(logged).toHaveLength(1);
    expect(logged[0].actor_id).toBe(hwId);
    expect(JSON.parse(logged[0].details)).toMatchObject({ email: 'online@test.local', retiredRecordId: null });
  });

  it('links an online account to an existing walk-in record and retires the empty self-registration record', async () => {
    const walkIn = (await hw.post('/api/patients').send({ fullName: 'Walk In', dob: '1958-08-08', gender: 'female' })).body.patient;
    const pt = await registeredPatient('walkin.online@test.local');
    const screeningId = await releasedScreening(walkIn.id);

    const link = await hw.post(`/api/patients/${walkIn.id}/link-account`).send({ email: 'walkin.online@test.local' });
    expect(link.status).toBe(200);

    const retired = ctx.db.prepare(`SELECT user_id, deleted_at FROM patients WHERE uuid = ?`).get(pt.recordId) as {
      user_id: number | null;
      deleted_at: string | null;
    };
    expect(retired.user_id).toBeNull();
    expect(retired.deleted_at).toBeTruthy();
    expect(ctx.db.prepare(`SELECT p.uuid FROM users u JOIN patients p ON p.id = u.patient_id WHERE u.id = ?`).get(pt.userId)).toEqual({ uuid: walkIn.id });
    // The patient now sees the walk-in record's released result.
    expect((await pt.agent.get(`/api/screenings/${screeningId}`)).status).toBe(200);
    // The internal audit row keeps the integer key; it maps to the retired record's UUID.
    const retiredId = JSON.parse(audit('patient.account_linked')[0].details).retiredRecordId as number;
    expect(ctx.db.prepare(`SELECT uuid FROM patients WHERE id = ?`).get(retiredId)).toEqual({ uuid: pt.recordId });
  });

  it('refuses unsafe links', async () => {
    const a = await registeredPatient('a@test.local');
    await registeredPatient('b@test.local');
    // Unknown address / a staff account.
    expect((await hw.post(`/api/patients/${a.recordId}/link-account`).send({ email: 'nobody@test.local' })).status).toBe(404);
    expect((await hw.post(`/api/patients/${a.recordId}/link-account`).send({ email: 'hw@test.local' })).status).toBe(404);
    // Record already belongs to another account → reassign instead.
    expect((await hw.post(`/api/patients/${a.recordId}/link-account`).send({ email: 'b@test.local' })).status).toBe(409);
    // The account's own record already has screenings → needs review, not a silent merge.
    const walkIn = (await hw.post('/api/patients').send({ fullName: 'Other', dob: '1960-01-01', gender: 'male' })).body.patient;
    await hw.post('/api/screenings').send({ patientId: a.recordId, laterality: 'od' });
    expect((await hw.post(`/api/patients/${walkIn.id}/link-account`).send({ email: 'a@test.local' })).status).toBe(409);
  });

  it('patients cannot link or reassign', async () => {
    const pt = await registeredPatient('self@test.local');
    expect((await pt.agent.post(`/api/patients/${pt.recordId}/link-account`).send({ email: 'self@test.local' })).status).toBe(403);
    expect((await pt.agent.post(`/api/patients/${pt.recordId}/reassign-email`).send({ email: 'x@test.local' })).status).toBe(403);
  });

  it('staff see the link state on the patient record', async () => {
    const pt = await registeredPatient('state@test.local');
    expect((await hw.get(`/api/patients/${pt.recordId}`)).body.account).toMatchObject({ linked: false, email: 'state@test.local' });
    // The patient's own view does not carry staff link details.
    expect((await pt.agent.get(`/api/patients/${pt.recordId}`)).body.account).toBeUndefined();
  });
});

describe('email reassignment (staff, after an ID check)', () => {
  it('moves the account to the new address, signs it out everywhere and requires the new address to be confirmed', async () => {
    const pt = await registeredPatient('old@test.local');
    await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ email: 'old@test.local' });

    const res = await hw.post(`/api/patients/${pt.recordId}/reassign-email`).send({ email: 'new@test.local' });
    expect(res.status).toBe(200);
    expect(res.body.account).toMatchObject({ linked: true, email: 'new@test.local' });
    expect(res.body.email.delivery).toBe('unavailable'); // queued: no SMTP in tests

    const user = ctx.db.prepare(`SELECT email, email_verified, status FROM users WHERE id = ?`).get(pt.userId);
    expect(user).toEqual({ email: 'new@test.local', email_verified: 0, status: 'pending' });
    expect(ctx.db.prepare(`SELECT email FROM patients WHERE uuid = ?`).get(pt.recordId)).toEqual({ email: 'new@test.local' });
    // Old sessions are gone; the new address must be confirmed before signing in.
    expect((await pt.agent.get('/api/auth/me')).status).toBe(401);
    const login = await request(ctx.app).post('/api/auth/patient/login').send({ email: 'new@test.local', password: 'password-123' });
    expect(login.body.error.code).toBe('EMAIL_UNVERIFIED');
    // A verification email to the new address waits in the outbox.
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM email_outbox WHERE "to" = 'new@test.local' AND status = 'pending'`).get()).toEqual({
      n: 1,
    });

    const logged = audit('patient.email_reassigned');
    expect(logged).toHaveLength(1);
    expect(logged[0].actor_id).toBe(hwId);
    expect(JSON.parse(logged[0].details)).toMatchObject({ from: 'old@test.local', to: 'new@test.local' });
  });

  it('refuses an address already in use, and records without an account', async () => {
    const pt = await registeredPatient('one@test.local');
    await registeredPatient('two@test.local');
    expect((await hw.post(`/api/patients/${pt.recordId}/reassign-email`).send({ email: 'two@test.local' })).status).toBe(409);
    const walkIn = (await hw.post('/api/patients').send({ fullName: 'No Account', dob: '1950-01-01', gender: 'male' })).body.patient;
    expect((await hw.post(`/api/patients/${walkIn.id}/reassign-email`).send({ email: 'z@test.local' })).status).toBe(409);
  });
});
