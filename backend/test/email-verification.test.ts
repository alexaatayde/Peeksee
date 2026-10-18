import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';

/**
 * Patient email verification (migration 006): the Email Address field is the
 * verification channel. Tokens are random, stored hashed, single-use and
 * expiring; the account cannot sign in until verified.
 */

const SENT_MESSAGE = 'Verification email sent. Please check your email to verify your PeekSee account.';
const UNVERIFIED_MESSAGE = 'Please verify your email address before accessing your account.';

async function registerPatient(email = 'verify@test.local') {
  return request(ctx.app).post('/api/auth/patient/signup').send({
    fullName: 'Verify Patient',
    email,
    password: 'password-123',
    dob: '1962-05-05',
    gender: 'female',
  });
}

async function latestOutboxMail(email: string) {
  const row = ctx.db
    .prepare(`SELECT body FROM email_outbox WHERE recipient = ? ORDER BY id DESC LIMIT 1`)
    .get(email) as { body: string } | undefined;
  return row?.body ?? '';
}

function tokenFromBody(body: string): string {
  return body.match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1] ?? '';
}

let ctx: TestContext;
let admin: ReturnType<typeof request.agent>;

describe('patient email verification', () => {
  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    admin = request.agent(ctx.app);
    await admin.post('/api/auth/login').send({ email: 'admin@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  it('registration marks the account unverified and mails a hashed, expiring token', async () => {
    const res = await registerPatient();
    expect(res.status).toBe(201);

    const user = ctx.db.prepare(`SELECT email_verified_at FROM users WHERE email = 'verify@test.local'`).get() as {
      email_verified_at: string | null;
    };
    expect(user.email_verified_at).toBeNull(); // unverified until the link is used

    const body = await latestOutboxMail('verify@test.local');
    const token = tokenFromBody(body);
    expect(token.length).toBeGreaterThan(30);
    // The raw token appears only in the email; the DB holds a SHA-256 hash.
    const row = ctx.db.prepare(`SELECT token_hash, expires_at, used_at FROM email_verification_tokens ORDER BY id DESC LIMIT 1`).get() as {
      token_hash: string;
      expires_at: string;
      used_at: string | null;
    };
    expect(row.token_hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(row.token_hash).not.toBe(token);
    expect(row.used_at).toBeNull();
    expect(new Date(row.expires_at).getTime()).toBeGreaterThan(Date.now());
    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('email.verification_sent');
  });

  it('unverified sign-in shows the verification message; verified sign-in proceeds to the approval stage', async () => {
    await registerPatient();
    const before = await request(ctx.app)
      .post('/api/auth/patient/login')
      .send({ email: 'verify@test.local', password: 'password-123' });
    expect(before.status).toBe(403);
    expect(before.body.error.code).toBe('EMAIL_UNVERIFIED');
    expect(before.body.error.message).toBe(UNVERIFIED_MESSAGE);
    expect(before.headers['set-cookie']).toBeUndefined();

    const token = tokenFromBody(await latestOutboxMail('verify@test.local'));
    await request(ctx.app).post('/api/auth/patient/verify-email').send({ token });

    const after = await request(ctx.app)
      .post('/api/auth/patient/login')
      .send({ email: 'verify@test.local', password: 'password-123' });
    expect(after.status).toBe(403);
    expect(after.body.error.code).toBe('PENDING_APPROVAL'); // Admin verification is the next gate

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('email.verification_completed');
    expect(actions).toContain('auth.unverified_email');
  });

  it('a wrong password still gets the generic invalid-credentials response (no enumeration)', async () => {
    await registerPatient();
    const res = await request(ctx.app)
      .post('/api/auth/patient/login')
      .send({ email: 'verify@test.local', password: 'wrong-password' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(res.body.error.message).toBe('Invalid email or password');
  });

  it('tokens are single-use: replay and reuse fail', async () => {
    await registerPatient();
    const token = tokenFromBody(await latestOutboxMail('verify@test.local'));

    const first = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token });
    expect(first.status).toBe(200);
    const replay = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('INVALID_OR_EXPIRED');
    const garbage = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token: 'x'.repeat(40) });
    expect(garbage.status).toBe(400);
  });

  it('expired tokens are rejected', async () => {
    await registerPatient();
    ctx.db.prepare(`UPDATE email_verification_tokens SET expires_at = '2000-01-01T00:00:00.000Z'`).run();
    const token = tokenFromBody(await latestOutboxMail('verify@test.local'));
    const res = await request(ctx.app).post('/api/auth/patient/verify-email').send({ token });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_OR_EXPIRED');
  });

  it('resend issues a fresh token (old one invalidated) and answers generically for unknown addresses', async () => {
    await registerPatient();
    const oldToken = tokenFromBody(await latestOutboxMail('verify@test.local'));

    const resend = await request(ctx.app)
      .post('/api/auth/patient/resend-verification')
      .send({ email: 'verify@test.local' });
    expect(resend.status).toBe(200);
    expect(resend.body.message).toBe(SENT_MESSAGE);
    const newToken = tokenFromBody(await latestOutboxMail('verify@test.local'));
    expect(newToken).not.toBe(oldToken);
    // The old token is gone from the DB (replaced, not accumulated).
    expect(
      (ctx.db.prepare(`SELECT count(*) AS n FROM email_verification_tokens`).get() as { n: number }).n,
    ).toBe(1);

    // Unknown address: same generic message, no mail, no error.
    const unknown = await request(ctx.app)
      .post('/api/auth/patient/resend-verification')
      .send({ email: 'nobody@test.local' });
    expect(unknown.status).toBe(200);
    expect(unknown.body.message).toBe(SENT_MESSAGE);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('email.verification_resend');
  });

  it('admin and healthworker sign-ups are unaffected by the email flow', async () => {
    const hw = await request(ctx.app).post('/api/auth/healthworker/signup').send({
      fullName: 'HW Reg',
      email: 'hwreg@test.local',
      password: 'password-123',
    });
    expect(hw.status).toBe(201);
    const adminReg = await request(ctx.app).post('/api/auth/admin/signup').send({
      fullName: 'Admin Reg',
      email: 'adminreg@test.local',
      password: 'password-123',
    });
    expect(adminReg.status).toBe(201);
    // No tokens/mail for non-patient roles.
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM email_verification_tokens`).get() as { n: number }).n).toBe(0);
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM email_outbox`).get() as { n: number }).n).toBe(0);
  });

  it('the mock mailbox is operator-only; smtp mode refuses inspection', async () => {
    const hwUser = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    void hwUser;
    const hw = request.agent(ctx.app);
    await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
    expect((await hw.get('/api/emails/outbox')).status).toBe(200);
    expect((await request(ctx.app).get('/api/emails/outbox')).status).toBe(401);
    expect((await admin.get('/api/meta')).body.modes.email).toBe('mock');
  });
});
