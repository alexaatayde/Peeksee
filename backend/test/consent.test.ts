import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PRIVACY_NOTICE_VERSION, researchEligibleImages } from '../src/services/consentService.js';
import { createTestContext, insertActiveUser, type TestContext, loginPath, deskAgent } from './helpers.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const V = PRIVACY_NOTICE_VERSION;

let ctx: TestContext;
afterEach(() => ctx.cleanup());

async function setup(consentRequired: boolean) {
  ctx = await createTestContext({ CONSENT_REQUIRED: consentRequired });
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  const hw = request.agent(ctx.app);
  await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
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
    const patient = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Walk In', dob: '1950-01-01', gender: 'male', duplicatesReviewed: true })).body.patient;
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
    const patient = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Ann Lee', dob: '1950-01-01', gender: 'male', duplicatesReviewed: true })).body.patient;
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
    const other = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'No Research', dob: '1950-01-01', gender: 'male', duplicatesReviewed: true })).body.patient;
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
    const patient = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Ann Lee', dob: '1950-01-01', gender: 'male', duplicatesReviewed: true })).body.patient;
    const withdraw = await hw.post(`/api/patients/${patient.id}/consents`).send({ consentType: 'care', decision: 'withdrawn', noticeVersion: V, signaturePng: PNG });
    expect(withdraw.status).toBe(400);
    await signup('p2@test.local', { noticeVersion: V, care: true, research: true });
    ctx.db.prepare(`UPDATE users SET email_verified = 1, status = 'active' WHERE email = 'p2@test.local'`).run();
    const pt = request.agent(ctx.app);
    await pt.post('/api/auth/patient/login').send({ email: 'p2@test.local', password: 'password-123' });
    expect((await pt.post(`/api/patients/${patient.id}/consents`).send({ consentType: 'care', decision: 'granted', noticeVersion: V, signaturePng: PNG })).status).toBe(403);
  });
});

describe('staff-assisted consent session (audit H2)', () => {
  const rid = () => crypto.randomUUID();
  const count = () => (ctx.db.prepare(`SELECT count(*) AS n FROM consents`).get() as { n: number }).n;
  const walkIn = async (hw: ReturnType<typeof request.agent>) =>
    (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Walk In', dob: '1950-01-01', gender: 'male', duplicatesReviewed: true })).body.patient as { id: string };

  it('/api/meta tells the screens whether consent is required', async () => {
    await setup(true);
    expect((await request(ctx.app).get('/api/meta')).body.consent).toEqual({ required: true });
    ctx.cleanup();
    await setup(false);
    expect((await request(ctx.app).get('/api/meta')).body.consent).toEqual({ required: false });
  });

  it('records care and a research refusal together under one signature; screening may then start', async () => {
    const hw = await setup(true);
    const p = await walkIn(hw);
    const res = await hw
      .post(`/api/patients/${p.id}/consents/assisted`)
      .send({ requestId: rid(), noticeVersion: V, care: 'granted', research: 'declined', signaturePng: PNG });
    expect(res.status).toBe(201);
    expect(res.body.consents.care).toMatchObject({ decision: 'granted', method: 'staff_assisted', noticeVersion: V });
    expect(res.body.consents.research).toMatchObject({ decision: 'declined', method: 'staff_assisted' });
    expect(Object.keys(res.body.consentIds).sort()).toEqual(['care', 'research']);
    // Declining research never blocks screening.
    expect((await hw.post('/api/screenings').send({ patientId: p.id, laterality: 'od' })).status).toBe(201);
    const history = (await hw.get(`/api/patients/${p.id}/consents`)).body.history;
    expect(history).toHaveLength(2);
    expect(history.every((h: { recordedBy: string; hasSignature: number; noticeVersion: string }) => h.recordedBy === 'Test healthworker' && h.hasSignature === 1 && h.noticeVersion === V)).toBe(true);
    const audits = ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = 'consent.recorded'`).get() as { n: number };
    expect(audits.n).toBe(2);
  });

  it('research is optional and never assumed: care alone records no research row', async () => {
    const hw = await setup(true);
    const p = await walkIn(hw);
    await hw.post(`/api/patients/${p.id}/consents/assisted`).send({ requestId: rid(), noticeVersion: V, care: 'granted', signaturePng: PNG });
    const current = (await hw.get(`/api/patients/${p.id}/consents`)).body.current;
    expect(current.care.decision).toBe('granted');
    expect(current.research.decision).toBeNull();
  });

  it('a care refusal is recorded and screening stays blocked', async () => {
    const hw = await setup(true);
    const p = await walkIn(hw);
    await hw.post(`/api/patients/${p.id}/consents/assisted`).send({ requestId: rid(), noticeVersion: V, care: 'declined', research: 'declined', signaturePng: PNG });
    const blocked = await hw.post('/api/screenings').send({ patientId: p.id, laterality: 'od' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('CONSENT_REQUIRED');
  });

  it('refuses incomplete or invalid forms and writes nothing', async () => {
    const hw = await setup(true);
    const p = await walkIn(hw);
    const url = `/api/patients/${p.id}/consents/assisted`;
    const ok = { requestId: rid(), noticeVersion: V, care: 'granted', research: 'granted', signaturePng: PNG };
    for (const bad of [
      { ...ok, signaturePng: undefined }, // no signature
      { ...ok, signaturePng: 'bm90IGEgcG5nIGF0IGFsbA==' }, // not a PNG
      { ...ok, care: undefined, research: undefined }, // no decision
      { ...ok, care: 'withdrawn' }, // care cannot be withdrawn here
      { ...ok, requestId: 'not-a-uuid' },
      { ...ok, signedBy: 'Maria (daughter)' }, // guardian without relationship
    ]) {
      expect((await hw.post(url).send(bad)).status).toBe(400);
    }
    // Outdated notice: rejected inside the transaction — care is not kept on its own.
    expect((await hw.post(url).send({ ...ok, noticeVersion: 'old' })).status).toBe(409);
    expect(count()).toBe(0);
    expect((await hw.post('/api/screenings').send({ patientId: p.id, laterality: 'od' })).status).toBe(409);
  });

  it('a resent submission writes nothing new; a request id cannot be reused for another patient', async () => {
    const hw = await setup(true);
    const p = await walkIn(hw);
    const other = await walkIn(hw);
    const body = { requestId: rid(), noticeVersion: V, care: 'granted', research: 'granted', signaturePng: PNG };
    const first = await hw.post(`/api/patients/${p.id}/consents/assisted`).send(body);
    const again = await hw.post(`/api/patients/${p.id}/consents/assisted`).send(body);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.consentIds).toEqual(first.body.consentIds);
    expect(count()).toBe(2);
    expect((await hw.post(`/api/patients/${other.id}/consents/assisted`).send(body)).status).toBe(409);
    expect(count()).toBe(2);
  });

  it('research withdrawal is a new signed row; history keeps the grant; the images leave the research set', async () => {
    const hw = await setup(false);
    const p = await walkIn(hw);
    await hw.post(`/api/patients/${p.id}/consents/assisted`).send({ requestId: rid(), noticeVersion: V, care: 'granted', research: 'granted', signaturePng: PNG });
    const s = (await hw.post('/api/screenings').send({ patientId: p.id, laterality: 'od' })).body.screening.id;
    await hw.post(`/api/screenings/${s}/capture`).send({ eye: 'od' });
    expect(researchEligibleImages(ctx.db).length).toBeGreaterThan(0);

    expect((await hw.post(`/api/patients/${p.id}/consents/assisted`).send({ requestId: rid(), noticeVersion: V, research: 'withdrawn' })).status).toBe(400);
    const w = await hw.post(`/api/patients/${p.id}/consents/assisted`).send({ requestId: rid(), noticeVersion: V, research: 'withdrawn', signaturePng: PNG });
    expect(w.status).toBe(201);
    expect(w.body.consents.research.decision).toBe('withdrawn');
    expect(w.body.consents.care.decision).toBe('granted');
    expect(researchEligibleImages(ctx.db)).toEqual([]);
    const history = (await hw.get(`/api/patients/${p.id}/consents`)).body.history.map((h: { type: string; decision: string }) => `${h.type}:${h.decision}`);
    expect(history).toEqual(['research:withdrawn', 'research:granted', 'care:granted']);
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = 'consent.withdrawn'`).get()).toEqual({ n: 1 });
  });

  it('only staff may record; patients and signed-out callers are refused', async () => {
    const hw = await setup(true);
    const p = await walkIn(hw);
    const ptId = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE patients SET user_id = ? WHERE uuid = ?`).run(ptId, p.id);
    const pt = request.agent(ctx.app);
    await pt.post(loginPath('pt@test.local')).send({ email: 'pt@test.local', password: 'password-123' });
    const body = { requestId: rid(), noticeVersion: V, care: 'granted', signaturePng: PNG };
    expect((await pt.post(`/api/patients/${p.id}/consents/assisted`).send(body)).status).toBe(403);
    expect((await request(ctx.app).post(`/api/patients/${p.id}/consents/assisted`).send(body)).status).toBe(401);
    expect(count()).toBe(0);
  });

  it('consent rows stay append-only', async () => {
    const hw = await setup(true);
    const p = await walkIn(hw);
    await hw.post(`/api/patients/${p.id}/consents/assisted`).send({ requestId: rid(), noticeVersion: V, care: 'granted', signaturePng: PNG });
    expect(() => ctx.db.prepare(`UPDATE consents SET decision = 'declined'`).run()).toThrow(/append-only/);
    expect(() => ctx.db.prepare(`DELETE FROM consents`).run()).toThrow(/append-only/);
  });
});

describe('patient consent view and research withdrawal (audit H7)', () => {
  /** Online sign-up with both choices, email verified, signed in to the patient portal. */
  async function onlinePatient(email: string, research: boolean) {
    expect((await signup(email, { noticeVersion: V, care: true, research })).status).toBe(201);
    const user = ctx.db.prepare(`SELECT id FROM users WHERE email = ?`).get(email) as { id: number };
    ctx.db.prepare(`UPDATE users SET email_verified = 1, status = 'active' WHERE id = ?`).run(user.id);
    const record = (ctx.db.prepare(`SELECT uuid FROM patients WHERE user_id = ?`).get(user.id) as { uuid: string }).uuid;
    const agent = request.agent(ctx.app);
    expect((await agent.post(loginPath(email)).send({ email, password: 'password-123' })).status).toBe(200);
    return { userId: user.id, record, agent };
  }
  const withdraw = (agent: ReturnType<typeof request.agent>, requestId?: string) =>
    agent.post('/api/patients/me/consents/research').send({ decision: 'withdrawn', noticeVersion: V, requestId });
  const rows = (userId: number) =>
    ctx.db.prepare(`SELECT consent_type AS type, decision FROM consents WHERE user_id = ? ORDER BY id`).all(userId);

  it('a patient sees their own current consents and history (notice version, method), without staff names', async () => {
    const hw = await setup(true);
    const pt = await onlinePatient('view@test.local', true);
    const res = await pt.agent.get(`/api/patients/${pt.record}/consents`);
    expect(res.status).toBe(200);
    expect(res.body.current.care).toMatchObject({ decision: 'granted', noticeVersion: V, method: 'online' });
    expect(res.body.current.research).toMatchObject({ decision: 'granted', noticeVersion: V, method: 'online' });
    expect(res.body.history).toHaveLength(2);
    for (const h of res.body.history) expect(h).not.toHaveProperty('recordedBy');
    // Staff still see who recorded each entry.
    expect((await hw.get(`/api/patients/${pt.record}/consents`)).body.history[0]).toHaveProperty('recordedBy');
  });

  it('patients cannot read another patient’s consents or any signature; signed-out callers are refused', async () => {
    const hw = await setup(true);
    const a = await onlinePatient('a@test.local', true);
    const b = await onlinePatient('b@test.local', false);
    expect((await a.agent.get(`/api/patients/${b.record}/consents`)).status).toBe(403);
    const walkIn = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Walk In', dob: '1950-01-01', gender: 'male', duplicatesReviewed: true })).body.patient;
    const signed = await hw
      .post(`/api/patients/${walkIn.id}/consents/assisted`)
      .send({ requestId: crypto.randomUUID(), noticeVersion: V, care: 'granted', signaturePng: PNG });
    expect((await a.agent.get(`/api/patients/${walkIn.id}/consents/${signed.body.consentIds.care}/signature`)).status).toBe(403);
    expect((await request(ctx.app).get(`/api/patients/${a.record}/consents`)).status).toBe(401);
    expect((await request(ctx.app).post('/api/patients/me/consents/research').send({ decision: 'withdrawn', noticeVersion: V })).status).toBe(401);
    // Staff cannot use the patient's own withdrawal endpoint.
    expect((await hw.post('/api/patients/me/consents/research').send({ decision: 'withdrawn', noticeVersion: V })).status).toBe(403);
  });

  it('withdrawal adds a new entry, keeps the grant in history, leaves care, screenings and the account alone, and empties research eligibility', async () => {
    const hw = await setup(true);
    const pt = await onlinePatient('withdraw@test.local', true);
    const s = (await hw.post('/api/screenings').send({ patientId: pt.record, laterality: 'od' })).body.screening.id;
    await hw.post(`/api/screenings/${s}/capture`).send({ eye: 'od' });
    expect(researchEligibleImages(ctx.db).length).toBeGreaterThan(0);

    const res = await withdraw(pt.agent, crypto.randomUUID());
    expect(res.status).toBe(200);
    expect(res.body.consents.research.decision).toBe('withdrawn');
    expect(res.body.consents.care.decision).toBe('granted');
    expect(rows(pt.userId)).toEqual([
      { type: 'care', decision: 'granted' },
      { type: 'research', decision: 'granted' },
      { type: 'research', decision: 'withdrawn' },
    ]);
    expect(researchEligibleImages(ctx.db)).toEqual([]);
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM screening_images WHERE screening_id = ?`).get(s)).not.toEqual({ n: 0 });
    expect((ctx.db.prepare(`SELECT status FROM users WHERE id = ?`).get(pt.userId) as { status: string }).status).toBe('active');
    expect((await pt.agent.get('/api/auth/me')).status).toBe(200);
    // Care consent still allows screening (a new session once the first has ended — audit B3).
    expect((await hw.post(`/api/screenings/${s}/finish`)).status).toBe(200);
    expect((await hw.post('/api/screenings').send({ patientId: pt.record, laterality: 'os' })).status).toBe(201);
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = 'consent.withdrawn'`).get()).toEqual({ n: 1 });
  });

  it('nothing to withdraw when research was declined or already withdrawn', async () => {
    await setup(true);
    const declined = await onlinePatient('declined@test.local', false);
    const refused = await withdraw(declined.agent);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('RESEARCH_NOT_GRANTED');
    expect(rows(declined.userId)).toHaveLength(2);

    const pt = await onlinePatient('twice@test.local', true);
    expect((await withdraw(pt.agent)).status).toBe(200);
    expect((await withdraw(pt.agent)).status).toBe(409);
    expect(rows(pt.userId)).toHaveLength(3);
  });

  it('a resent confirmation records one withdrawal; a request id cannot be reused by another patient', async () => {
    await setup(true);
    const a = await onlinePatient('dup@test.local', true);
    const b = await onlinePatient('dup2@test.local', true);
    const requestId = crypto.randomUUID();
    const first = await withdraw(a.agent, requestId);
    const again = await withdraw(a.agent, requestId);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(rows(a.userId).filter((r) => (r as { decision: string }).decision === 'withdrawn')).toHaveLength(1);
    expect((await withdraw(b.agent, requestId)).status).toBe(409);
    expect(rows(b.userId)).toHaveLength(2);
  });
});
