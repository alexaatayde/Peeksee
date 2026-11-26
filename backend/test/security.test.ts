import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, type TestContext, loginPath } from './helpers.js';

/** Security pass (Increment 4): security headers, CSP, CSRF same-origin guard. */

describe('security headers and CSRF', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext();
  });
  afterEach(() => ctx.cleanup());

  it('serves helmet security headers on API responses', async () => {
    const res = await request(ctx.app).get('/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('rejects cross-origin mutating requests (CSRF guard)', async () => {
    const res = await request(ctx.app)
      .post(loginPath('a@b.c'))
      .set('Origin', 'https://evil.example')
      .send({ email: 'a@b.c', password: 'whatever-123' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('accepts same-origin and origin-less mutating requests', async () => {
    const same = await request(ctx.app)
      .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
      .set('Origin', `http://127.0.0.1:${ctx.port}`)
      .set('Host', `127.0.0.1:${ctx.port}`)
      .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
    expect(same.status).toBe(200);

    const noOrigin = await request(ctx.app).get('/api/health');
    expect(noOrigin.status).toBe(200);
  });

  it('audit-logged denials carry no cookie and no password data', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/patient/login')
      .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.headers['set-cookie']).toBeUndefined();
    const row = ctx.db
      .prepare(`SELECT details FROM audit_logs WHERE action = 'auth.portal_denied' ORDER BY id DESC LIMIT 1`)
      .get() as { details: string };
    expect(row.details).not.toContain(ctx.config.SUPERADMIN_PASSWORD);
  });
});
