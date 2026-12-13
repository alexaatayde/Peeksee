import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';
import { setJsonSetting } from '../src/services/systemSettings.js';
import { PASSWORD_RESET_REQUESTED_MESSAGE } from '../src/routes/auth.js';

/**
 * Audit H4: patient password recovery by email. Generic answers (no account
 * enumeration), hashed single-use expiring tokens sent through the outbox,
 * password policy, session revocation. Staff resets stay with the SuperAdmin.
 */
let ctx: TestContext;
afterEach(() => ctx.cleanup());

const PW = 'password-123';
const NEW_PW = 'brand-new-password-9';

async function setup(overrides: Record<string, unknown> = {}) {
  ctx = await createTestContext({ APP_BASE_URL: 'http://192.168.1.50:3000', ...overrides });
  const ptId = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
  return ptId;
}
const forgot = (email: string) => request(ctx.app).post('/api/auth/patient/forgot-password').send({ email });
const outbox = (to: string) =>
  ctx.db.prepare(`SELECT id, body, status, last_error FROM email_outbox WHERE "to" = ? ORDER BY id`).all(to) as {
    id: number;
    body: string;
    status: string;
    last_error: string | null;
  }[];
const tokenFrom = (body: string) => body.match(/\/reset-password#token=([A-Za-z0-9_-]+)/)?.[1] ?? '';
const latestToken = (to: string) => tokenFrom(outbox(to).at(-1)?.body ?? '');
const reset = (token: string, password = NEW_PW) =>
  request(ctx.app).post('/api/auth/patient/reset-password').send({ token, password });
const login = (email: string, password: string) => request(ctx.app).post(loginPath(email)).send({ email, password });

describe('patient password recovery', () => {
  it('answers every request the same way; only an eligible patient gets an email', async () => {
    const ptId = await setup();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const unverified = await insertActiveUser(ctx.db, 'patient', 'unverified@test.local');
    ctx.db.prepare(`UPDATE users SET email_verified = 0, status = 'pending' WHERE id = ?`).run(unverified);
    const disabled = await insertActiveUser(ctx.db, 'patient', 'off@test.local');
    ctx.db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(disabled);

    const answers = await Promise.all(
      ['pt@test.local', 'nobody@test.local', 'hw@test.local', 'unverified@test.local', 'off@test.local'].map((e) => forgot(e)),
    );
    for (const a of answers) {
      expect(a.status).toBe(200);
      expect(a.body).toEqual({ ok: true, message: PASSWORD_RESET_REQUESTED_MESSAGE });
    }
    expect(outbox('pt@test.local')).toHaveLength(1);
    for (const e of ['nobody@test.local', 'hw@test.local', 'unverified@test.local', 'off@test.local']) expect(outbox(e)).toHaveLength(0);
    const requested = ctx.db.prepare(`SELECT actor_id FROM audit_logs WHERE action = 'auth.password_reset_requested'`).all();
    expect(requested).toEqual([{ actor_id: ptId }]);
  });

  it('emails a link to the configured base URL with the token in the fragment; only its hash is stored, never logged', async () => {
    await setup();
    await forgot('PT@test.local '); // case and spaces don't matter
    const [mail] = outbox('pt@test.local');
    expect(mail.body).toContain('http://192.168.1.50:3000/reset-password#token=');
    expect(mail.body).not.toContain(PW);
    const token = tokenFrom(mail.body);
    expect(token.length).toBeGreaterThanOrEqual(40);
    const stored = ctx.db.prepare(`SELECT token_hash, expires_at FROM email_tokens WHERE purpose = 'password_reset'`).all() as {
      token_hash: string;
      expires_at: string;
    }[];
    expect(stored).toHaveLength(1);
    expect(stored[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored[0].token_hash).not.toBe(token);
    const minutes = (Date.parse(stored[0].expires_at) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30);
    expect(JSON.stringify(ctx.db.prepare(`SELECT details FROM audit_logs`).all())).not.toContain(token);
  });

  it('resets the password (argon2), signs out every device, and the new password works', async () => {
    const ptId = await setup();
    const device = request.agent(ctx.app);
    await device.post(loginPath('pt@test.local')).send({ email: 'pt@test.local', password: PW });
    expect((await device.get('/api/auth/me')).status).toBe(200);

    await forgot('pt@test.local');
    const token = latestToken('pt@test.local');
    expect((await request(ctx.app).post('/api/auth/patient/reset-password/check').send({ token })).body).toEqual({ ok: true });
    const res = await reset(token);
    expect(res.status).toBe(200);

    expect((await device.get('/api/auth/me')).status).toBe(401);
    expect((await login('pt@test.local', PW)).status).toBe(401);
    expect((await login('pt@test.local', NEW_PW)).status).toBe(200);
    const hash = (ctx.db.prepare(`SELECT password_hash FROM users WHERE id = ?`).get(ptId) as { password_hash: string }).password_hash;
    expect(hash).toMatch(/^\$argon2id\$/);
    const done = ctx.db.prepare(`SELECT details FROM audit_logs WHERE action = 'auth.password_reset_completed'`).get() as { details: string };
    expect(JSON.parse(done.details)).toEqual({ sessionsRevoked: 1 });
    expect(done.details).not.toContain(NEW_PW);
  });

  it('a link works once', async () => {
    await setup();
    await forgot('pt@test.local');
    const token = latestToken('pt@test.local');
    expect((await reset(token)).status).toBe(200);
    for (const res of [await reset(token, 'another-password-1'), await request(ctx.app).post('/api/auth/patient/reset-password/check').send({ token })]) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('TOKEN_USED');
    }
    expect((await login('pt@test.local', NEW_PW)).status).toBe(200);
  });

  it('expired, invalid and replaced links are refused', async () => {
    await setup();
    await forgot('pt@test.local');
    const first = latestToken('pt@test.local');
    await forgot('pt@test.local');
    const second = latestToken('pt@test.local');
    // The newer request kills the older link and its unsent email.
    expect((await reset(first)).body.error.code).toBe('INVALID_TOKEN');
    // P5: never sent, so 'cancelled' (was 'failed'), and only that purpose's mail.
    expect(outbox('pt@test.local')[0]).toMatchObject({ status: 'cancelled' });

    ctx.db.prepare(`UPDATE email_tokens SET expires_at = ? WHERE purpose = 'password_reset'`).run(new Date(Date.now() - 1000).toISOString());
    expect((await reset(second)).body.error.code).toBe('TOKEN_EXPIRED');
    expect((await reset('x'.repeat(43))).body.error.code).toBe('INVALID_TOKEN');
    expect((await reset('short')).status).toBe(400);
    expect((await login('pt@test.local', PW)).status).toBe(200); // unchanged
  });

  it('enforces the password policy without using up the link', async () => {
    await setup();
    setJsonSetting(ctx.db, 'portal_settings', { minPasswordLength: 12 });
    await forgot('pt@test.local');
    const token = latestToken('pt@test.local');
    const weak = await reset(token, 'short-pw1');
    expect(weak.status).toBe(400);
    expect(weak.body.error.message).toMatch(/at least 12/);
    expect((await reset(token, 'x'.repeat(129))).status).toBe(400);
    expect((await reset(token, 'long-enough-password')).status).toBe(200);
  });

  it('an account deactivated after the request cannot use its link', async () => {
    const ptId = await setup();
    await forgot('pt@test.local');
    const token = latestToken('pt@test.local');
    ctx.db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(ptId);
    expect((await reset(token)).body.error.code).toBe('INVALID_TOKEN');
    ctx.db.prepare(`UPDATE users SET status = 'active' WHERE id = ?`).run(ptId);
    expect((await reset(token)).status).toBe(200); // not consumed by the refusal
  });

  it('a reset link cannot verify an email, and a verification link cannot reset a password', async () => {
    await setup();
    await forgot('pt@test.local');
    const resetToken = latestToken('pt@test.local');
    expect((await request(ctx.app).post('/api/auth/patient/verify-email').send({ token: resetToken })).body.error.code).toBe('INVALID_TOKEN');
    const unverified = await insertActiveUser(ctx.db, 'patient', 'new@test.local');
    ctx.db.prepare(`UPDATE users SET email_verified = 0 WHERE id = ?`).run(unverified);
    await request(ctx.app).post('/api/auth/patient/resend-verification').send({ email: 'new@test.local' });
    const verifyToken = (outbox('new@test.local').at(-1)?.body ?? '').match(/verify-email\?token=([A-Za-z0-9_-]+)/)?.[1] ?? '';
    expect(verifyToken).not.toBe('');
    expect((await reset(verifyToken)).body.error.code).toBe('INVALID_TOKEN');
  });

  it('limits requests per email address and per client address', async () => {
    await setup();
    for (let i = 0; i < 3; i++) expect((await forgot('pt@test.local')).status).toBe(200);
    const limited = await forgot('pt@test.local');
    expect(limited.status).toBe(429);
    expect(outbox('pt@test.local')).toHaveLength(3);
    // Another address is not affected by that one's limit.
    expect((await forgot('other@test.local')).status).toBe(200);

    ctx.cleanup();
    await setup({ PASSWORD_RESET_RATE_LIMIT_MAX: 4 });
    for (let i = 0; i < 4; i++) await request(ctx.app).post('/api/auth/patient/reset-password').send({ token: `bad-token-value-${i}-xxxxxxxx`, password: NEW_PW });
    expect((await request(ctx.app).post('/api/auth/patient/reset-password').send({ token: 'bad-token-value-x-xxxxxxxx', password: NEW_PW })).status).toBe(429);
  });

  it('keeps the CSRF same-origin guard', async () => {
    await setup();
    const res = await request(ctx.app).post('/api/auth/patient/forgot-password').set('Origin', 'https://evil.example').send({ email: 'pt@test.local' });
    expect(res.status).toBe(403);
    expect(outbox('pt@test.local')).toHaveLength(0);
  });

  it('staff passwords are still reset by the SuperAdmin, unchanged', async () => {
    await setup();
    const hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const sa = request.agent(ctx.app);
    await sa.post(loginPath(ctx.config.SUPERADMIN_EMAIL)).send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
    const r = await sa.post(`/api/users/${hwId}/reset-password`).send({ forceChange: true, signOutAll: true });
    expect(r.status).toBe(200);
    expect((await login('hw@test.local', r.body.tempPassword)).status).toBe(200);
    // Patients still cannot be reset there.
    const ptId = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'pt@test.local'`).get() as { id: number }).id;
    expect((await sa.post(`/api/users/${ptId}/reset-password`).send({ forceChange: true, signOutAll: true })).status).toBe(409);
  });
});
