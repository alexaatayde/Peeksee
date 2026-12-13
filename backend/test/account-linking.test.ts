import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';
import { resetLinkCodeThrottle } from '../src/services/linkCodes.js';

/**
 * In-person account linking: staff check the patient's ID at the screening
 * and link the online account to the patient record. Only linked accounts
 * see released results. Email reassignment is staff-only and logged.
 */

let ctx: TestContext;
let hw: ReturnType<typeof request.agent>;
let hwId: number;
/** Clinical steps (screening, release, reports) are a Doctor's (P3); `hw` is the front desk. */
let doctor: ReturnType<typeof request.agent>;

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

/** The patient opens a link code in the portal. */
async function linkCode(agent: ReturnType<typeof request.agent>): Promise<string> {
  const res = await agent.post('/api/patients/me/link-code');
  expect(res.status).toBe(201);
  return res.body.code as string;
}

async function releasedScreening(patientId: number) {
  const id = (await doctor.post('/api/screenings').send({ patientId, laterality: 'od' })).body.screening.id as number;
  await doctor.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
  await doctor.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
  await doctor.post(`/api/screenings/${id}/finish`);
  await doctor.post(`/api/screenings/${id}/release`);
  return id;
}

const audit = (action: string) =>
  ctx.db.prepare(`SELECT actor_id, details FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as {
    actor_id: number;
    details: string;
  }[];

beforeEach(async () => {
  resetLinkCodeThrottle();
  ctx = await createTestContext();
  hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local', 'password-123', { subrole: 'secretary' });
  hw = request.agent(ctx.app);
  await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  await insertActiveUser(ctx.db, 'healthworker', 'doctor@test.local', 'password-123', { subrole: 'doctor' });
  doctor = request.agent(ctx.app);
  await doctor.post(loginPath('doctor@test.local')).send({ email: 'doctor@test.local', password: 'password-123' });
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

    const link = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: await linkCode(pt.agent) });
    expect(link.status).toBe(200);
    expect(link.body.account).toMatchObject({ linked: true, email: 'online@test.local', confirmedBy: hwId });
    expect(link.body.account.identityConfirmedAt).toBeTruthy();

    expect((await pt.agent.get(`/api/screenings/${screeningId}`)).status).toBe(200);
    expect((await pt.agent.get(`/api/patients/${pt.recordId}/screenings`)).body.screenings[0].classification).not.toBeNull();

    const logged = audit('patient.account_linked');
    expect(logged).toHaveLength(1);
    expect(logged[0].actor_id).toBe(hwId);
    expect(JSON.parse(logged[0].details)).toMatchObject({ email: 'online@test.local', method: 'code', retiredRecordId: null });
  });

  it('links an online account to an existing walk-in record and retires the empty self-registration record', async () => {
    const walkIn = (await hw.post('/api/patients').send({ fullName: 'Walk In', dob: '1958-08-08', gender: 'female' })).body.patient;
    const pt = await registeredPatient('walkin.online@test.local');
    const screeningId = await releasedScreening(walkIn.id);

    const link = await hw.post(`/api/patients/${walkIn.id}/link-account`).send({ code: await linkCode(pt.agent) });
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
    const b = await registeredPatient('b@test.local');
    // Record already belongs to another account → reassign instead.
    const bCode = await linkCode(b.agent);
    expect((await hw.post(`/api/patients/${a.recordId}/link-account`).send({ code: bCode })).status).toBe(409);
    // A refused link does not use up the code.
    expect((await hw.post(`/api/patients/${b.recordId}/link-account`).send({ code: bCode })).status).toBe(200);
    // The account's own record already has screenings → needs review, not a silent merge.
    const walkIn = (await hw.post('/api/patients').send({ fullName: 'Other', dob: '1960-01-01', gender: 'male' })).body.patient;
    await doctor.post('/api/screenings').send({ patientId: a.recordId, laterality: 'od' });
    expect((await hw.post(`/api/patients/${walkIn.id}/link-account`).send({ code: await linkCode(a.agent) })).status).toBe(409);
    // Linking by email is gone.
    expect((await hw.post(`/api/patients/${a.recordId}/link-account`).send({ email: 'a@test.local' })).status).toBe(400);
  });

  it('patients cannot link or reassign', async () => {
    const pt = await registeredPatient('self@test.local');
    const code = await linkCode(pt.agent);
    expect((await pt.agent.post(`/api/patients/${pt.recordId}/link-account`).send({ code })).status).toBe(403);
    expect((await pt.agent.post(`/api/patients/${pt.recordId}/reassign-email`).send({ email: 'x@test.local' })).status).toBe(403);
  });

  it('staff see the link state on the patient record', async () => {
    const pt = await registeredPatient('state@test.local');
    expect((await hw.get(`/api/patients/${pt.recordId}`)).body.account).toMatchObject({ linked: false, email: 'state@test.local' });
    // The patient's own view does not carry staff link details.
    expect((await pt.agent.get(`/api/patients/${pt.recordId}`)).body.account).toBeUndefined();
  });
});

describe('link codes', () => {
  it('formats the code as XXXX-XXXX without look-alike letters, valid for 15 minutes', async () => {
    const pt = await registeredPatient('fmt@test.local');
    const res = await pt.agent.post('/api/patients/me/link-code');
    expect(res.body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(res.body.ttlMinutes).toBe(15);
    const minutes = (new Date(res.body.expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);
  });

  it('accepts lower case, spaces and look-alike letters when typed', async () => {
    const pt = await registeredPatient('typed@test.local');
    const code = await linkCode(pt.agent);
    const typed = ` ${code.toLowerCase().replace('-', ' ').replace(/0/g, 'o').replace(/1/g, 'l')} `;
    expect((await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: typed })).status).toBe(200);
  });

  it('works once', async () => {
    const pt = await registeredPatient('once@test.local');
    const code = await linkCode(pt.agent);
    expect((await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code })).status).toBe(200);
    const again = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code });
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('LINK_CODE_USED');
  });

  it('expires', async () => {
    const pt = await registeredPatient('late@test.local');
    const code = await linkCode(pt.agent);
    ctx.db.prepare(`UPDATE link_codes SET expires_at = ?`).run(new Date(Date.now() - 1000).toISOString());
    const res = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('LINK_CODE_EXPIRED');
  });

  it('a new code replaces the previous one', async () => {
    const pt = await registeredPatient('again@test.local');
    const first = await linkCode(pt.agent);
    const second = await linkCode(pt.agent);
    expect((await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: first })).status).toBe(400);
    expect((await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: second })).status).toBe(200);
  });

  it('only patients can get a code; only the hash is stored and the code is never logged', async () => {
    expect((await hw.post('/api/patients/me/link-code')).status).toBe(403);
    expect((await request(ctx.app).post('/api/patients/me/link-code')).status).toBe(401);
    const pt = await registeredPatient('hash@test.local');
    const code = await linkCode(pt.agent);
    await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code });
    const raw = code.replace('-', '');
    const stored = ctx.db.prepare(`SELECT code_hash FROM link_codes`).all() as { code_hash: string }[];
    expect(stored).toHaveLength(1);
    expect(stored[0].code_hash).toMatch(/^[0-9a-f]{64}$/);
    const logs = JSON.stringify(ctx.db.prepare(`SELECT action, details FROM audit_logs`).all());
    expect(logs).toContain('patient.link_code_issued');
    expect(logs).not.toContain(raw);
    expect(logs).not.toContain(code);
  });

  it('limits wrong guesses per staff member', async () => {
    const pt = await registeredPatient('guess@test.local');
    const code = await linkCode(pt.agent);
    for (let i = 0; i < 10; i++) {
      expect((await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: 'AAAA-AAAA' })).status).toBe(400);
    }
    const blocked = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  });
});

describe('email reassignment (staff, after an ID check)', () => {
  it('moves the account to the new address, signs it out everywhere and requires the new address to be confirmed', async () => {
    const pt = await registeredPatient('old@test.local');
    await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: await linkCode(pt.agent) });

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

describe('account linking UI contract (audit H1)', () => {
  it('the patient record shows the link state the portal uses (verified_at), before and after linking', async () => {
    const pt = await registeredPatient('ui.state@test.local');
    expect((await pt.agent.get('/api/patients/me')).body.patient.verified_at).toBeNull();
    await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: await linkCode(pt.agent) });
    const me = (await pt.agent.get('/api/patients/me')).body.patient;
    expect(me.verified_at).toBeTruthy();
    expect(me.id).toBe(pt.recordId);
  });

  it('a linked account is never moved or re-linked silently', async () => {
    const pt = await registeredPatient('linked.once@test.local');
    await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: await linkCode(pt.agent) });

    // Same record again: refused, and the code is not used up.
    const code = await linkCode(pt.agent);
    const again = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_LINKED');

    // Another (empty walk-in) record: refused — the linked record is not retired.
    const walkIn = (await hw.post('/api/patients').send({ fullName: 'Walk In Two', dob: '1958-08-08', gender: 'female' })).body.patient;
    const moved = await hw.post(`/api/patients/${walkIn.id}/link-account`).send({ code });
    expect(moved.status).toBe(409);
    expect(moved.body.error.code).toBe('ALREADY_LINKED');
    const original = ctx.db.prepare(`SELECT deleted_at, user_id FROM patients WHERE uuid = ?`).get(pt.recordId) as {
      deleted_at: string | null;
      user_id: number | null;
    };
    expect(original).toEqual({ deleted_at: null, user_id: pt.userId });
    expect((ctx.db.prepare(`SELECT used_at FROM link_codes`).get() as { used_at: string | null }).used_at).toBeNull();
    expect(audit('patient.account_linked')).toHaveLength(1);
  });

  it('released reports become visible only after linking; unreleased stay hidden; other records stay off-limits', async () => {
    const pt = await registeredPatient('visibility@test.local');
    const released = await releasedScreening(pt.recordId);
    // An unreleased (pending review) screening on the same record.
    const pending = (await doctor.post('/api/screenings').send({ patientId: pt.recordId, laterality: 'od' })).body.screening.id as number;
    await doctor.post(`/api/screenings/${pending}/capture`).send({ eye: 'od' });
    await doctor.post(`/api/screenings/${pending}/analyze`).send({ eye: 'od' });
    await doctor.post(`/api/screenings/${pending}/finish`);
    await doctor.post(`/api/screenings/${released}/reports/provider_chart/generate`);
    const other = (await hw.post('/api/patients').send({ fullName: 'Someone Else', dob: '1970-01-01', gender: 'male' })).body.patient;
    const otherScreening = await releasedScreening(other.id);

    const reportUrl = `/api/screenings/${released}/reports/provider_chart/pdf`;
    expect((await pt.agent.get(reportUrl)).status).toBe(403);

    await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: await linkCode(pt.agent) });

    expect((await pt.agent.get(`/api/screenings/${released}/reports`)).status).toBe(200);
    expect((await pt.agent.get(reportUrl)).status).toBe(200);
    const stillPending = await pt.agent.get(`/api/screenings/${pending}`);
    expect(stillPending.status).toBe(403);
    expect(stillPending.body.error.code).toBe('RESULTS_NOT_RELEASED');
    // Changing identifiers never reaches another patient's data.
    expect((await pt.agent.get(`/api/patients/${other.id}`)).status).toBe(403);
    expect((await pt.agent.get(`/api/screenings/${otherScreening}`)).status).toBe(403);
  });

  it('only staff may link; the patient cannot link their own code', async () => {
    const pt = await registeredPatient('nolink@test.local');
    const code = await linkCode(pt.agent);
    expect((await pt.agent.post(`/api/patients/${pt.recordId}/link-account`).send({ code })).status).toBe(403);
    expect((await request(ctx.app).post(`/api/patients/${pt.recordId}/link-account`).send({ code })).status).toBe(401);
    expect((await hw.get(`/api/patients/${pt.recordId}`)).body.account.linked).toBe(false);
  });

  it('every refusal reason counts toward the per-staff limit', async () => {
    const pt = await registeredPatient('limit2@test.local');
    const used = await linkCode(pt.agent);
    ctx.db.prepare(`UPDATE link_codes SET expires_at = ?`).run(new Date(Date.now() - 1000).toISOString());
    for (let i = 0; i < 10; i++) {
      const res = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: used });
      expect(res.body.error.code).toBe('LINK_CODE_EXPIRED');
    }
    const blocked = await hw.post(`/api/patients/${pt.recordId}/link-account`).send({ code: await linkCode(pt.agent) });
    expect(blocked.status).toBe(429);
  });
});
