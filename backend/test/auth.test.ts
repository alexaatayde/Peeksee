import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

describe('auth', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext();
  });
  afterEach(() => ctx.cleanup());

  describe('login', () => {
    it('logs in the seeded SuperAdmin', async () => {
      const res = await request(ctx.app)
        .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
        .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
      expect(res.status).toBe(200);
      expect(res.body.user.role).toBe('superadmin');
      expect(res.headers['set-cookie']?.[0]).toMatch(/peeksee_token=/);
      expect(res.headers['set-cookie']?.[0]).toMatch(/HttpOnly/);
      expect(res.headers['set-cookie']?.[0]).toMatch(/SameSite=Strict/);
    });

    it('rejects a wrong password with 401 and no cookie', async () => {
      const res = await request(ctx.app)
        .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
        .send({ email: ctx.config.SUPERADMIN_EMAIL, password: 'wrong-password' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('blocks a pending account with PENDING_APPROVAL', async () => {
      const reg = await request(ctx.app).post('/api/auth/register').send({
        role: 'healthworker',
        email: 'hw.pending@test.local',
        password: 'password-123',
        fullName: 'Pending HW',
      });
      expect(reg.status).toBe(201);
      const res = await request(ctx.app)
        .post(loginPath('hw.pending@test.local'))
        .send({ email: 'hw.pending@test.local', password: 'password-123' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('PENDING_APPROVAL');
    });

    it('blocks a disabled account with ACCOUNT_DISABLED', async () => {
      const id = await insertActiveUser(ctx.db, 'healthworker', 'hw.disabled@test.local');
      ctx.db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(id);
      const res = await request(ctx.app)
        .post(loginPath('hw.disabled@test.local'))
        .send({ email: 'hw.disabled@test.local', password: 'password-123' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACCOUNT_DISABLED');
    });

    it('rejects malformed input with VALIDATION', async () => {
      const res = await request(ctx.app).post(loginPath('not-an-email')).send({ email: 'not-an-email' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    });
  });

  describe('register', () => {
    it('patient registration creates a pending account and stores demographics', async () => {
      const res = await request(ctx.app).post('/api/auth/register').send({
        role: 'patient',
        email: 'patient.new@test.local',
        password: 'password-123',
        fullName: 'New Patient',
        dob: '1970-05-29',
        gender: 'male',
        address: 'Test address',
      });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('pending');
      const row = ctx.db.prepare(`SELECT status, role FROM users WHERE email = ?`).get('patient.new@test.local') as
        | { status: string; role: string }
        | undefined;
      expect(row).toMatchObject({ status: 'pending', role: 'patient' });
      const reg = ctx.db
        .prepare(`SELECT dob, gender FROM patient_registrations WHERE user_id = ?`)
        .get(res.body.userId) as { dob: string; gender: string } | undefined;
      expect(reg).toMatchObject({ dob: '1970-05-29', gender: 'male' });
    });

    it('patient registration requires dob and gender', async () => {
      const res = await request(ctx.app).post('/api/auth/register').send({
        role: 'patient',
        email: 'patient.nodob@test.local',
        password: 'password-123',
        fullName: 'No Dob',
      });
      expect(res.status).toBe(400);
    });

    it('admin sign-up is an access request: pending and cannot sign in', async () => {
      const res = await request(ctx.app).post('/api/auth/register').send({
        role: 'admin',
        email: 'admin.request@test.local',
        password: 'password-123',
        fullName: 'Requesting Admin',
      });
      expect(res.status).toBe(201);
      const login = await request(ctx.app)
        .post(loginPath('admin.request@test.local'))
        .send({ email: 'admin.request@test.local', password: 'password-123' });
      expect(login.status).toBe(403);
      expect(login.body.error.code).toBe('PENDING_APPROVAL');
    });

    it('rejects superadmin self-registration', async () => {
      const res = await request(ctx.app).post('/api/auth/register').send({
        role: 'superadmin',
        email: 'evil@test.local',
        password: 'password-123',
        fullName: 'Evil',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    });

    it('rejects a duplicate email with 409', async () => {
      const body = {
        role: 'healthworker',
        email: 'dup@test.local',
        password: 'password-123',
        fullName: 'Duplicate',
      };
      expect((await request(ctx.app).post('/api/auth/register').send(body)).status).toBe(201);
      const res = await request(ctx.app).post('/api/auth/register').send(body);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CONFLICT');
    });

    it('rejects a short password', async () => {
      const res = await request(ctx.app).post('/api/auth/register').send({
        role: 'healthworker',
        email: 'short@test.local',
        password: 'short',
        fullName: 'Short Pw',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    });

    it('rejects an unknown facility code', async () => {
      const res = await request(ctx.app).post('/api/auth/register').send({
        role: 'healthworker',
        email: 'hw.facility@test.local',
        password: 'password-123',
        fullName: 'Bad Facility',
        facilityCode: 'RHU-NOPE',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.details.facilityCode).toBe('RHU-NOPE');
    });

    it('rate-limits registration bursts', async () => {
      // Test config allows 1000/min — build a tight-limit app instead.
      const tight = await createTestContext({ REGISTER_RATE_LIMIT_MAX: 2, REGISTER_RATE_LIMIT_WINDOW_MS: 60000 });
      try {
        const body = { role: 'healthworker', email: 'rl-1@test.local', password: 'password-123', fullName: 'RL 1' };
        await request(tight.app).post('/api/auth/register').send(body);
        await request(tight.app)
          .post('/api/auth/register')
          .send({ ...body, email: 'rl-2@test.local', fullName: 'RL 2' });
        const res = await request(tight.app)
          .post('/api/auth/register')
          .send({ ...body, email: 'rl-3@test.local', fullName: 'RL 3' });
        expect(res.status).toBe(429);
        expect(res.body.error.code).toBe('RATE_LIMITED');
      } finally {
        tight.cleanup();
      }
    });
  });

  describe('logout & me', () => {
    it('logs out and invalidates the session', async () => {
      const agent = request.agent(ctx.app);
      await agent
        .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
        .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
      expect((await agent.get('/api/auth/me')).status).toBe(200);
      const logout = await agent.post('/api/auth/logout');
      expect(logout.status).toBe(200);
      expect((await agent.get('/api/auth/me')).status).toBe(401);
    });

    it('audits login, logout, and register', async () => {
      const agent = request.agent(ctx.app);
      await agent
        .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
        .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
      await agent.post('/api/auth/logout');
      await request(ctx.app)
        .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
        .send({ email: ctx.config.SUPERADMIN_EMAIL, password: 'nope' });
      await request(ctx.app).post('/api/auth/register').send({
        role: 'patient',
        email: 'audit.patient@test.local',
        password: 'password-123',
        fullName: 'Audit Patient',
        dob: '1980-01-01',
        gender: 'female',
      });

      const actions = (
        ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]
      ).map((r) => r.action);
      expect(actions).toContain('auth.login');
      expect(actions).toContain('auth.logout');
      expect(actions).toContain('auth.login_failed');
      expect(actions).toContain('auth.register');
    });
  });
});
