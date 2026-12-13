import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { RESEND_GENERIC_MESSAGE, VERIFICATION_UNAVAILABLE_MESSAGE } from '../src/routes/auth.js';
import { SUPERSEDED_ERROR } from '../src/services/emailService.js';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

/**
 * Patient email verification (migrations 006/007, offline-first since
 * 2026-10-30). Tokens are random, stored hashed (email_tokens), single-use
 * and expiring; the link travels only inside the email (email_outbox).
 * Patient accounts sign in only after confirming their email (the online
 * Patient portal, decision 2026-10-30). The outbox is offline-safe: with no
 * relay the email waits and is sent later. The test context has no SMTP
 * configured, i.e. the email is queued.
 */

async function registerPatient(email = 'verify@test.local') {
  return request(ctx.app).post('/api/auth/patient/signup').send({
    fullName: 'Verify Patient',
    email,
    password: 'password-123',
    dob: '1962-05-05',
    gender: 'female',
  });
}

function latestOutbox(email: string) {
  return ctx.db
    .prepare(`SELECT id, body, status, last_error FROM email_outbox WHERE "to" = ? ORDER BY id DESC LIMIT 1`)
    .get(email) as { id: number; body: string; status: string; last_error: string | null } | undefined;
}

function tokenFromBody(body: string): string {
  return body.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1] ?? '';
}

const actions = () =>
  (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);

let ctx: TestContext;

describe('patient email verification (offline-first)', () => {
  beforeEach(async () => {
    ctx = await createTestContext();
  });
  afterEach(() => ctx.cleanup());

  it('registration works with no email server: pending account, link queued, token stored hashed', async () => {
    const res = await registerPatient();
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('pending');
    expect(res.body.email).toMatchObject({ delivery: 'unavailable', message: VERIFICATION_UNAVAILABLE_MESSAGE });

    const user = ctx.db.prepare(`SELECT id, status, email_verified FROM users WHERE email = 'verify@test.local'`).get() as {
      id: number;
      status: string;
      email_verified: number;
    };
    expect(user).toMatchObject({ status: 'pending', email_verified: 0 });

    // The email waits in the outbox until SMTP is configured and reachable.
    const mail = latestOutbox('verify@test.local')!;
    expect(mail.status).toBe('pending');
    const token = tokenFromBody(mail.body);
    expect(token.length).toBeGreaterThan(30);

    // The DB holds only a SHA-256 hash of the token.
    const row = ctx.db
      .prepare(`SELECT token_hash, expires_at, used_at FROM email_tokens WHERE user_id = ?`)
      .get(user.id) as { token_hash: string; expires_at: string; used_at: string | null };
    expect(row.token_hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(row.used_at).toBeNull();
    expect(new Date(row.expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(actions()).toEqual(expect.arrayContaining(['email.verification_sent', 'email.send_unavailable']));
  });

  it('sign-in waits for email confirmation; the link activates the account', async () => {
    await registerPatient();
    const agent = request.agent(ctx.app);
    const before = await agent.post('/api/auth/patient/login').send({ email: 'verify@test.local', password: 'password-123' });
    expect(before.status).toBe(403);
    expect(before.body.error.code).toBe('EMAIL_UNVERIFIED');
    expect(before.headers['set-cookie']).toBeUndefined();
    expect(actions()).toContain('auth.unverified_email');

    const token = tokenFromBody(latestOutbox('verify@test.local')!.body);
    expect((await request(ctx.app).post('/api/auth/patient/verify-email').send({ token })).status).toBe(200);
    const login = await agent.post('/api/auth/patient/login').send({ email: 'verify@test.local', password: 'password-123' });
    expect(login.status).toBe(200);
    expect((await agent.get('/api/auth/me')).body.user.email).toBe('verify@test.local');
    // Their record already has its Patient ID (migration 008).
    expect((await agent.get('/api/patients/me')).body.patient.patient_code).toMatch(/^PK01-P\d{4}$/);
  });

  it('a wrong password still gets the generic invalid-credentials response (no enumeration)', async () => {
    await registerPatient();
    const res = await request(ctx.app)
      .post('/api/auth/patient/login')
      .send({ email: 'verify@test.local', password: 'wrong-password' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('the link confirms the address; tokens are single-use', async () => {
    await registerPatient();
    const token = tokenFromBody(latestOutbox('verify@test.local')!.body);

    const first = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token });
    expect(first.status).toBe(200);
    expect(
      (ctx.db.prepare(`SELECT email_verified FROM users WHERE email = 'verify@test.local'`).get() as { email_verified: number })
        .email_verified,
    ).toBe(1);
    expect(actions()).toContain('email.verification_completed');

    const replay = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('TOKEN_USED');
    const garbage = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token: 'x'.repeat(40) });
    expect(garbage.status).toBe(400);
    expect(garbage.body.error.code).toBe('INVALID_TOKEN');
  });

  it('expired tokens are rejected', async () => {
    await registerPatient();
    ctx.db.prepare(`UPDATE email_tokens SET expires_at = '2000-01-01T00:00:00.000Z'`).run();
    const token = tokenFromBody(latestOutbox('verify@test.local')!.body);
    const res = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('resend replaces the token and the queued email; unknown addresses get the same answer', async () => {
    await registerPatient();
    const first = latestOutbox('verify@test.local')!;

    const resend = await request(ctx.app).post('/api/auth/patient/resend-verification').send({ email: 'verify@test.local' });
    expect(resend.status).toBe(200);
    const second = latestOutbox('verify@test.local')!;
    expect(second.id).not.toBe(first.id);
    expect(tokenFromBody(second.body)).not.toBe(tokenFromBody(first.body));
    // One live token per user; the older queued email is never sent (dead link).
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM email_tokens`).get() as { n: number }).n).toBe(1);
    const old = ctx.db.prepare(`SELECT status, last_error FROM email_outbox WHERE id = ?`).get(first.id);
    // P5: a replaced email is 'cancelled' (never sent), not 'failed'.
    expect(old).toEqual({ status: 'cancelled', last_error: SUPERSEDED_ERROR });

    // Unknown address: no account enumeration, no mail.
    const before = (ctx.db.prepare(`SELECT count(*) AS n FROM email_outbox`).get() as { n: number }).n;
    const unknown = await request(ctx.app).post('/api/auth/patient/resend-verification').send({ email: 'nobody@test.local' });
    expect(unknown.status).toBe(200);
    expect(unknown.body.delivery).toBe(resend.body.delivery);
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM email_outbox`).get() as { n: number }).n).toBe(before);
    expect(actions()).toContain('email.verification_resend');
    void RESEND_GENERIC_MESSAGE;
  });

  it('admin and healthworker sign-ups send no email and still wait for approval', async () => {
    const hw = await request(ctx.app).post('/api/auth/healthworker/signup').send({
      fullName: 'HW Reg',
      email: 'hwreg@test.local',
      password: 'password-123',
    });
    expect(hw.status).toBe(201);
    expect(hw.body.status).toBe('pending');
    const adminReg = await request(ctx.app).post('/api/auth/admin/signup').send({
      fullName: 'Admin Reg',
      email: 'adminreg@test.local',
      password: 'password-123',
    });
    expect(adminReg.status).toBe(201);
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM email_tokens`).get() as { n: number }).n).toBe(0);
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM email_outbox`).get() as { n: number }).n).toBe(0);
    const login = await request(ctx.app).post('/api/auth/healthworker/login').send({ email: 'hwreg@test.local', password: 'password-123' });
    expect(login.status).toBe(403);
    expect(login.body.error.code).toBe('PENDING_APPROVAL');
  });

  it('the Admin email override still marks an address verified', async () => {
    await registerPatient();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const admin = request.agent(ctx.app);
    await admin.post('/api/auth/admin/login').send({ email: 'admin@test.local', password: 'password-123' });
    const patientId = (ctx.db.prepare(`SELECT uuid FROM patients WHERE email = 'verify@test.local'`).get() as { uuid: string }).uuid;
    const res = await admin.post(`/api/patients/${patientId}/verify-email`).send({ reason: 'Confirmed in person, unit offline' });
    expect(res.status).toBe(200);
    expect(res.body.emailVerification.verified).toBe(true);
  });
});
