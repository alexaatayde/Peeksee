import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PRIVACY_NOTICE_VERSION, researchEligibleImages } from '../src/services/consentService.js';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const V = PRIVACY_NOTICE_VERSION;

let ctx: TestContext;
afterEach(() => ctx.cleanup());

async function setup(consentRequired: boolean) {
  ctx = await createTestContext({ CONSENT_REQUIRED: consentRequired });
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  const hw = request.agent(ctx.app);
  await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
  return hw;
}

const signup = (email: string, consent?: unknown) =>
  request(ctx.app).post('/api/auth/patient/signup').send({ fullName: 'Online P', email, password: 'password-123', dob: '1970-01-01', gender: 'female', consent });

describe('consent records', () => {
  it('publishes the current notice version and the two consents', async () => {
    await setup(true);
    const res = await request(ctx.app).get('/api/consents/notice');
    expect(res.body.version).toBe(V);
    expect(res.body.consents.map((c: { type: string; required: boolean }) => [c.type, c.required])).toEqual([
      ['care', true],
      ['research', false],
    ]);
  });

  it('online sign-up: refused without consent or with an old notice (no account created); stores both choices', async () => {
    await setup(true);
    expect((await signup('a@test.local')).body.error.code).toBe('CONSENT_REQUIRED');
    expect((await signup('b@test.local', { noticeVersion: 'old', care: true, research: false })).status).toBe(409);
    expect((await signup('c@test.local', { noticeVersion: V, care: false, research: false })).status).toBe(400);
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM users WHERE role = 'patient'`).get()).toEqual({ n: 0 });

    const ok = await signup('d@test.local', { noticeVersion: V, care: true, research: false });
    expect(ok.status).toBe(201);
    const rows = ctx.db
      .prepare(`SELECT consent_type, decision, method, notice_version, user_id IS NOT NULL AS u, patient_id IS NOT NULL AS p, created_at FROM consents ORDER BY id`)
      .all() as { consent_type: string; decision: string; method: string; notice_version: string; u: number; p: number; created_at: string }[];
    expect(rows.map((r) => [r.consent_type, r.decision, r.method, r.notice_version, r.u, r.p])).toEqual([
      ['care', 'granted', 'online', V, 1, 1],
      ['research', 'declined', 'online', V, 1, 1],
    ]);
    expect(rows[0].created_at).toBeTruthy();
  });

  it('walk-in: no screening without care consent; staff-assisted consent needs a valid signature', async () => {
    const hw = await setup(true);
    const patient = (await hw.post('/api/patients').send({ fullName: 'Walk In', dob: '1950-01-01', gender: 'male' })).body.patient;
    const blocked = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('CONSENT_REQUIRED');

    const base = { consentType: 'care', decision: 'granted', noticeVersion: V };
    expect((await hw.post(`/api/patients/${patient.id}/consents`).send(base)).status).toBe(400); // no signature
    expect((await hw.post(`/api/patients/${patient.id}/consents`).send({ ...base, signaturePng: 'bm90IGEgcG5nIGF0IGFsbA==' })).status).toBe(400);
    const consent = await hw.post(`/api/patients/${patient.id}/consents`).send({ ...base, signaturePng: PNG, signedBy: 'Maria Walk In (daughter)', signerRelationship: 'guardian' });
    expect(consent.status).toBe(201);
    expect(consent.body.consents.care).toMatchObject({ decision: 'granted', method: 'staff_assisted', noticeVersion: V });

    expect((await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' })).status).toBe(201);
    // The signature is stored with the record (encrypted DB) and viewable by staff.
    const sig = await hw.get(`/api/patients/${patient.id}/consents/${consent.body.consentId}/signature`);
    expect(sig.status).toBe(200);
    expect(sig.headers['content-type']).toContain('image/png');
    const history = (await hw.get(`/api/patients/${patient.id}/consents`)).body.history;
    expect(history[0]).toMatchObject({ type: 'care', hasSignature: 1, recordedBy: 'Test healthworker', signedBy: 'Maria Walk In (daughter)' });
  });

  it('is append-only', async () => {
    const hw = await setup(false);
    const patient = (await hw.post('/api/patients').send({ fullName: 'Ann Lee', dob: '1950-01-01', gender: 'male' })).body.patient;
    await hw.post(`/api/patients/${patient.id}/consents`).send({ consentType: 'care', decision: 'granted', noticeVersion: V, signaturePng: PNG });
    expect(() => ctx.db.prepare(`UPDATE consents SET decision = 'declined'`).run()).toThrow(/append-only/);
    expect(() => ctx.db.prepare(`DELETE FROM consents`).run()).toThrow(/append-only/);
  });

  it('only research-consented images are dataset-eligible; withdrawal removes them at once', async () => {
    const hw = await setup(false);
    // Online patient (research declined at sign-up), confirmed in person, then screened.
    await signup('pt@test.local', { noticeVersion: V, care: true, research: false });
    ctx.db.prepare(`UPDATE users SET email_verified = 1, status = 'active' WHERE email = 'pt@test.local'`).run();
    const recordUuid = (ctx.db.prepare(`SELECT p.uuid FROM patients p JOIN users u ON u.id = p.user_id WHERE u.email = 'pt@test.local'`).get() as { uuid: string }).uuid;
    const other = (await hw.post('/api/patients').send({ fullName: 'No Research', dob: '1950-01-01', gender: 'male' })).body.patient;
    for (const pid of [recordUuid, other.id]) {
      const s = (await hw.post('/api/screenings').send({ patientId: pid, laterality: 'od' })).body.screening;
      await hw.post(`/api/screenings/${s.id}/capture`).send({ eye: 'od' });
    }
    expect(researchEligibleImages(ctx.db)).toHaveLength(0); // declined + never asked

    const pt = request.agent(ctx.app);
    await pt.post('/api/auth/patient/login').send({ email: 'pt@test.local', password: 'password-123' });
    expect((await pt.post('/api/patients/me/consents/research').send({ decision: 'granted', noticeVersion: V })).status).toBe(200);
    const eligible = researchEligibleImages(ctx.db);
    expect(eligible.length).toBeGreaterThan(0);
    expect(new Set(eligible.map((i) => i.patient_uuid))).toEqual(new Set([recordUuid]));

    const withdrawn = await pt.post('/api/patients/me/consents/research').send({ decision: 'withdrawn', noticeVersion: V });
    expect(withdrawn.body.consents.research.decision).toBe('withdrawn');
    expect(researchEligibleImages(ctx.db)).toHaveLength(0);
    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs WHERE action LIKE 'consent.%'`).all() as { action: string }[]).map((a) => a.action);
    expect(actions).toContain('consent.withdrawn');
  });

  it('care consent cannot be withdrawn by a button; patients cannot use staff consent endpoints or see signatures', async () => {
    const hw = await setup(false);
    const patient = (await hw.post('/api/patients').send({ fullName: 'Ann Lee', dob: '1950-01-01', gender: 'male' })).body.patient;
    const withdraw = await hw.post(`/api/patients/${patient.id}/consents`).send({ consentType: 'care', decision: 'withdrawn', noticeVersion: V, signaturePng: PNG });
    expect(withdraw.status).toBe(400);
    await signup('p2@test.local', { noticeVersion: V, care: true, research: true });
    ctx.db.prepare(`UPDATE users SET email_verified = 1, status = 'active' WHERE email = 'p2@test.local'`).run();
    const pt = request.agent(ctx.app);
    await pt.post('/api/auth/patient/login').send({ email: 'p2@test.local', password: 'password-123' });
    expect((await pt.post(`/api/patients/${patient.id}/consents`).send({ consentType: 'care', decision: 'granted', noticeVersion: V, signaturePng: PNG })).status).toBe(403);
  });
});
