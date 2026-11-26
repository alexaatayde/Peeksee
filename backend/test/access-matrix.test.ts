import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, fetchStream, insertActiveUser, loginCookie, type TestContext, loginPath } from './helpers.js';

/**
 * Exit criterion: unauthorized API calls return 401 or 403 — verified per role
 * against every protected route that exists in Phase 1.
 *
 * Role matrix for Phase 1 protected routes:
 *   GET  /api/auth/me           → any active role 200, anonymous 401
 *   GET  /api/camera/status     → superadmin/admin/healthworker 200, patient 403, anonymous 401
 *   POST /api/camera/capture    → same as camera/status
 *   GET  /api/camera/preview    → same as camera/status (stream; checked via status line below)
 */
describe('access matrix', () => {
  let ctx: TestContext;
  const passwords: Record<string, string> = {};

  beforeEach(async () => {
    ctx = await createTestContext();
    for (const [role, email] of [
      ['admin', 'admin@test.local'],
      ['healthworker', 'hw@test.local'],
      ['patient', 'patient@test.local'],
    ] as const) {
      const password = `pw-${role}-123`;
      passwords[role] = password;
      await insertActiveUser(ctx.db, role, email, password);
    }
    passwords.superadmin = ctx.config.SUPERADMIN_PASSWORD;
  });
  afterEach(() => ctx.cleanup());

  const emails = (): Record<string, string> => ({
    superadmin: ctx.config.SUPERADMIN_EMAIL,
    admin: 'admin@test.local',
    healthworker: 'hw@test.local',
    patient: 'patient@test.local',
  });

  async function agentFor(role: string | null) {
    const agent = request.agent(ctx.app);
    if (role && role !== 'anonymous') {
      const res = await agent
        .post(loginPath(emails()[role]))
        .send({ email: emails()[role], password: passwords[role] });
      expect(res.status).toBe(200);
    }
    return agent;
  }

  const cameraExpectation: Record<string, number> = {
    superadmin: 200,
    admin: 200,
    healthworker: 200,
    patient: 403,
    anonymous: 401,
  };

  it('GET /api/auth/me: 200 for every active role, 401 anonymous', async () => {
    for (const role of ['superadmin', 'admin', 'healthworker', 'patient']) {
      const agent = await agentFor(role);
      expect((await agent.get('/api/auth/me')).status, `role ${role}`).toBe(200);
    }
    expect((await request(ctx.app).get('/api/auth/me')).status).toBe(401);
  });

  it('GET /api/camera/status: camera roles 200, patient 403, anonymous 401', async () => {
    for (const role of Object.keys(cameraExpectation)) {
      const agent = await agentFor(role);
      const expected = cameraExpectation[role];
      const res = await agent.get('/api/camera/status');
      expect(res.status, `role ${role}`).toBe(expected);
      if (expected === 403) expect(res.body.error.code).toBe('FORBIDDEN');
      if (expected === 401) expect(res.body.error.code).toBe('UNAUTHORIZED');
    }
  });

  it('POST /api/camera/capture: camera roles 201, patient 403, anonymous 401', async () => {
    for (const role of Object.keys(cameraExpectation)) {
      const agent = await agentFor(role);
      const expected = cameraExpectation[role] === 200 ? 201 : cameraExpectation[role];
      const res = await agent.post('/api/camera/capture');
      expect(res.status, `role ${role}`).toBe(expected);
    }
  });

  it('GET /api/camera/preview: enforces the same camera-role policy', async () => {
    // Streaming route: use a raw http client that stops after the first bytes.
    for (const role of Object.keys(cameraExpectation)) {
      const expected = cameraExpectation[role];
      const cookie =
        role === 'anonymous' ? undefined : await loginCookie(ctx.app, emails()[role], passwords[role]);
      const res = await fetchStream(ctx.port, '/api/camera/preview', cookie, 2000);
      expect(res.status, `role ${role}`).toBe(expected);
      if (expected === 200) {
        expect(res.headers['content-type']).toContain('multipart/x-mixed-replace');
      }
    }
  });
});
