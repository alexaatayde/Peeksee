import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

describe('user management (SuperAdmin)', () => {
  let ctx: TestContext;
  let superagent: ReturnType<typeof request.agent>;
  let adminAgent: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    superagent = request.agent(ctx.app);
    adminAgent = request.agent(ctx.app);
    await superagent
      .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
      .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
    await adminAgent.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  it('SuperAdmin lists users with role/status filters; non-superadmins are refused', async () => {
    const all = await superagent.get('/api/users');
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThanOrEqual(2); // superadmin + admin inserted by this suite

    const pending = await superagent.get('/api/users?status=pending');
    expect(pending.status).toBe(200);

    expect((await adminAgent.get('/api/users')).status).toBe(403);
    expect((await request(ctx.app).get('/api/users')).status).toBe(401);
  });

  it('SuperAdmin creates an Admin directly (active, can sign in)', async () => {
    const created = await superagent.post('/api/users').send({
      role: 'admin',
      email: 'newadmin@test.local',
      password: 'password-123',
      fullName: 'New Admin',
    });
    expect(created.status).toBe(201);
    expect(created.body.user.status).toBe('active');

    const login = await request(ctx.app)
      .post(loginPath('newadmin@test.local'))
      .send({ email: 'newadmin@test.local', password: 'password-123' });
    expect(login.status).toBe(200);
  });

  it('approve and reject are audit-logged and change sign-in ability', async () => {
    const pendingAdmin = await request(ctx.app).post('/api/auth/register').send({
      role: 'admin',
      email: 'request1@test.local',
      password: 'password-123',
      fullName: 'Request One',
    });
    const pendingHw = await request(ctx.app).post('/api/auth/register').send({
      role: 'healthworker',
      email: 'request2@test.local',
      password: 'password-123',
      fullName: 'Request Two',
    });

    // Approve the admin request → sign-in works.
    const approve = await superagent.post(`/api/users/${pendingAdmin.body.userId}/approve`);
    expect(approve.status).toBe(200);
    const okLogin = await request(ctx.app)
      .post(loginPath('request1@test.local'))
      .send({ email: 'request1@test.local', password: 'password-123' });
    expect(okLogin.status).toBe(200);

    // Reject the healthworker request → sign-in stays blocked, row kept.
    const reject = await superagent.post(`/api/users/${pendingHw.body.userId}/reject`);
    expect(reject.status).toBe(200);
    const badLogin = await request(ctx.app)
      .post(loginPath('request2@test.local'))
      .send({ email: 'request2@test.local', password: 'password-123' });
    expect(badLogin.status).toBe(403);
    expect(badLogin.body.error.code).toBe('ACCOUNT_DISABLED');

    // Double-approve is refused.
    expect((await superagent.post(`/api/users/${pendingAdmin.body.userId}/approve`)).status).toBe(409);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map(
      (r) => r.action,
    );
    expect(actions).toContain('user.approved');
    expect(actions).toContain('user.rejected');
  });
});
