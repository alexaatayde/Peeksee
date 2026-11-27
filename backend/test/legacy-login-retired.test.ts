import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext } from './helpers.js';
import { setJsonSetting } from '../src/services/systemSettings.js';

/**
 * Audit H6: the role-agnostic legacy POST /api/auth/login had no IP rate
 * limit. No supported client used it, so it was retired. Sign-in exists
 * only on POST /api/auth/:portal/login, which keeps the rate limit, the
 * account lockout, the portal-role check, the CSRF guard and auditing.
 */
describe('legacy /api/auth/login is retired', () => {
  let ctx: TestContext;
  const accounts = (): [string, string, string][] => [
    // [email, password, portal]
    [ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD, 'admin'],
    ['admin@test.local', 'password-123', 'admin'],
    ['hw@test.local', 'password-123', 'healthworker'],
    ['pt@test.local', 'password-123', 'patient'],
  ];
  const count = (sql: string) => (ctx.db.prepare(sql).get() as { n: number }).n;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
  });
  afterEach(() => ctx.cleanup());

  it('answers 404 for every role with valid credentials: no cookie, no session, no sign-in, no audit', async () => {
    const sessions = count(`SELECT count(*) AS n FROM sessions`);
    const audits = count(`SELECT count(*) AS n FROM audit_logs WHERE action LIKE 'auth.%'`);
    for (const [email, password] of accounts()) {
      const res = await request(ctx.app).post('/api/auth/login').send({ email, password });
      expect(res.status, email).toBe(404);
      expect(res.body.error.code, email).toBe('NOT_FOUND');
      expect(res.headers['set-cookie'], email).toBeUndefined();
    }
    expect(count(`SELECT count(*) AS n FROM sessions`)).toBe(sessions);
    expect(count(`SELECT count(*) AS n FROM audit_logs WHERE action LIKE 'auth.%'`)).toBe(audits);
    expect(count(`SELECT count(*) AS n FROM users WHERE last_login_at IS NOT NULL`)).toBe(0);
  });

  it('gives the same 404 for wrong or malformed credentials (no account oracle)', async () => {
    for (const body of [
      { email: 'hw@test.local', password: 'wrong' },
      { email: 'nobody@test.local', password: 'wrong' },
      { email: 'not-an-email' },
      {},
    ]) {
      const res = await request(ctx.app).post('/api/auth/login').send(body);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
  });

  it('a burst of legacy attempts never signs in and leaves portal sign-in unaffected', async () => {
    for (let i = 0; i < 30; i++) {
      expect((await request(ctx.app).post('/api/auth/login').send({ email: 'hw@test.local', password: `guess-${i}` })).status).toBe(404);
    }
    const ok = await request(ctx.app).post('/api/auth/healthworker/login').send({ email: 'hw@test.local', password: 'password-123' });
    expect(ok.status).toBe(200);
  });

  it('every portal sign-in still works and still enforces the portal role', async () => {
    for (const [email, password, portal] of accounts()) {
      const res = await request(ctx.app).post(`/api/auth/${portal}/login`).send({ email, password });
      expect(res.status, email).toBe(200);
      expect(res.body.portal).toBe(portal);
      expect(res.headers['set-cookie']?.[0]).toMatch(/HttpOnly/);
      expect(res.headers['set-cookie']?.[0]).toMatch(/SameSite=Strict/);
    }
    // Wrong portal: refused after the password check, no cookie.
    const wrong = await request(ctx.app).post('/api/auth/patient/login').send({ email: 'hw@test.local', password: 'password-123' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe('PORTAL_MISMATCH');
    expect(wrong.headers['set-cookie']).toBeUndefined();
  });

  it('portal sign-in keeps the CSRF same-origin guard', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/healthworker/login')
      .set('Origin', 'https://evil.example')
      .send({ email: 'hw@test.local', password: 'password-123' });
    expect(res.status).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('portal sign-in keeps the per-account lockout (System Settings)', async () => {
    setJsonSetting(ctx.db, 'portal_settings', { loginLockoutAttempts: 5 });
    for (let i = 0; i < 5; i++) {
      expect((await request(ctx.app).post('/api/auth/healthworker/login').send({ email: 'hw@test.local', password: 'wrong' })).status).toBe(401);
    }
    const locked = await request(ctx.app).post('/api/auth/healthworker/login').send({ email: 'hw@test.local', password: 'password-123' });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
  });
});

describe('portal sign-in rate limit', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('limits sign-in attempts per address on the portal route', async () => {
    ctx = await createTestContext({ LOGIN_RATE_LIMIT_MAX: 3 });
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    for (let i = 0; i < 3; i++) {
      expect((await request(ctx.app).post('/api/auth/healthworker/login').send({ email: 'hw@test.local', password: 'wrong' })).status).toBe(401);
    }
    const limited = await request(ctx.app).post('/api/auth/healthworker/login').send({ email: 'hw@test.local', password: 'password-123' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(limited.headers['set-cookie']).toBeUndefined();
  });
});
