import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

type Agent = ReturnType<typeof request.agent>;

async function signedIn(ctx: TestContext, email: string, password: string): Promise<Agent> {
  const agent = request.agent(ctx.app);
  const res = await agent.post(loginPath(email)).send({ email, password });
  expect(res.status).toBe(200);
  return agent;
}

function auditActions(ctx: TestContext, action: string) {
  return ctx.db.prepare(`SELECT * FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as {
    actor_id: number;
    entity_id: number;
    details: string;
  }[];
}

describe('SuperAdmin portal, phase 1', () => {
  let ctx: TestContext;
  let superagent: Agent;
  let adminAgent: Agent;
  let hwAgent: Agent;
  let hwId: number;
  let superId: number;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    superagent = await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
    adminAgent = await signedIn(ctx, 'admin@test.local', 'password-123');
    hwAgent = await signedIn(ctx, 'hw@test.local', 'password-123');
    superId = (ctx.db.prepare(`SELECT id FROM users WHERE role = 'superadmin'`).get() as { id: number }).id;
  });
  afterEach(() => ctx.cleanup());

  describe('GET /api/system/overview', () => {
    it('returns KPIs, health, storage, last backup and recent activity', async () => {
      const res = await superagent.get('/api/system/overview');
      expect(res.status).toBe(200);
      expect(res.body.kpis).toMatchObject({
        activeUsers: 3, // superadmin + admin + healthworker
        admins: 1,
        healthWorkers: 1,
        inactiveUsers: 0,
        screeningsToday: 0,
        eyesCapturedToday: 0,
        pendingReview: 0,
        activeSessions: 3,
        sessionPortals: 2, // admin portal + healthworker portal
      });
      expect(res.body.health).toMatchObject({
        api: 'online',
        sidecar: { mode: 'mock', status: 'mock' },
        database: { encrypted: true },
        camera: { mode: 'mock' },
        printer: { mode: 'mock', available: true, lastJob: null },
      });
      expect(res.body.storage).toEqual(
        expect.objectContaining({ filesBytes: expect.any(Number), databaseBytes: expect.any(Number) }),
      );
      expect(res.body.storage.databaseBytes).toBeGreaterThan(0);
      expect(res.body.lastBackupAt).toBeNull();
      expect(res.body.recentActivity.length).toBeGreaterThan(0);
      expect(res.body.recentActivity[0]).toEqual(
        expect.objectContaining({ actor: expect.any(String), summary: expect.any(String), createdAt: expect.any(String) }),
      );
    });

    it('reads the unit name and last backup from system settings', async () => {
      ctx.db.prepare(`INSERT INTO system_settings (key, value) VALUES ('unit_name', 'Rural Health Unit 1')`).run();
      ctx.db.prepare(`INSERT INTO system_settings (key, value) VALUES ('last_backup_at', '2026-10-31T10:00:00.000Z')`).run();
      const res = await superagent.get('/api/system/overview');
      expect(res.body.unitName).toBe('Rural Health Unit 1');
      expect(res.body.lastBackupAt).toBe('2026-10-31T10:00:00.000Z');
    });

    it('describes user actions in recent activity', async () => {
      await superagent.patch(`/api/users/${hwId}`).send({ status: 'disabled' });
      const res = await superagent.get('/api/system/overview');
      expect(res.body.recentActivity[0].summary).toBe('Deactivated user hw');
      expect(res.body.recentActivity[0].actorRole).toBe('superadmin');
    });

    it('403 for admin and healthworker, 401 signed out', async () => {
      expect((await adminAgent.get('/api/system/overview')).status).toBe(403);
      expect((await hwAgent.get('/api/system/overview')).status).toBe(403);
      expect((await request(ctx.app).get('/api/system/overview')).status).toBe(401);
    });
  });

  describe('GET /api/users?scope=staff', () => {
    it('lists staff only, with the facility name', async () => {
      await insertActiveUser(ctx.db, 'patient', 'pat@test.local');
      const res = await superagent.get('/api/users?scope=staff&pageSize=100');
      expect(res.status).toBe(200);
      const roles = res.body.users.map((u: { role: string }) => u.role);
      expect(roles).not.toContain('patient');
      expect(roles).toEqual(expect.arrayContaining(['superadmin', 'admin', 'healthworker']));
      expect(res.body.users[0]).toHaveProperty('facilityName');
      expect(res.body.users[0]).toHaveProperty('mustChangePassword', false);
    });
  });

  describe('deactivate (PATCH /api/users/:id)', () => {
    it('deactivates another user (audit-logged, sign-in blocked)', async () => {
      const res = await superagent.patch(`/api/users/${hwId}`).send({ status: 'disabled' });
      expect(res.status).toBe(200);
      expect(res.body.user.status).toBe('disabled');
      const logged = auditActions(ctx, 'user.updated').at(-1)!;
      expect(logged.entity_id).toBe(hwId);
      expect(JSON.parse(logged.details)).toEqual({ status: 'disabled', sessionsRevoked: 1 });
      // Existing session stops working; sign-in refused.
      expect((await hwAgent.get('/api/auth/me')).status).toBe(401);
      const login = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
      expect(login.status).toBe(403);
    });

    it("refuses to deactivate the caller's own account", async () => {
      const res = await superagent.patch(`/api/users/${superId}`).send({ status: 'disabled' });
      expect(res.status).toBe(409);
    });

    it('403 for admin and healthworker', async () => {
      expect((await adminAgent.patch(`/api/users/${hwId}`).send({ status: 'disabled' })).status).toBe(403);
      expect((await hwAgent.patch(`/api/users/${hwId}`).send({ status: 'disabled' })).status).toBe(403);
    });
  });

  describe('POST /api/users/:id/reset-password', () => {
    it('returns a one-time temporary password, expiring in 24 h, and audit-logs it', async () => {
      const before = Date.now();
      const res = await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: true, signOutAll: true });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.tempPassword).toMatch(/^[A-Za-z2-9]{3}-[A-Za-z2-9]{3}-[A-Za-z2-9]{3}$/);
      const expiresIn = Date.parse(res.body.expiresAt) - before;
      expect(expiresIn).toBeGreaterThan(23.9 * 3600_000);
      expect(expiresIn).toBeLessThanOrEqual(24 * 3600_000 + 5_000);

      const row = ctx.db
        .prepare(`SELECT password_hash, must_change_password, temp_password_expires_at FROM users WHERE id = ?`)
        .get(hwId) as { password_hash: string; must_change_password: number; temp_password_expires_at: string };
      expect(row.password_hash).toMatch(/^\$argon2id\$/);
      expect(row.password_hash).not.toContain(res.body.tempPassword);
      expect(row.must_change_password).toBe(1);
      expect(row.temp_password_expires_at).toBe(res.body.expiresAt);

      const logged = auditActions(ctx, 'user.password_reset');
      expect(logged).toHaveLength(1);
      expect(logged[0].actor_id).toBe(superId);
      expect(logged[0].entity_id).toBe(hwId);
      const details = JSON.parse(logged[0].details);
      expect(details).toEqual({ forceChange: true, signOutAll: true, sessionsRevoked: 1 });
      expect(logged[0].details).not.toContain(res.body.tempPassword);
    });

    it('signOutAll ends the user’s sessions; the old password stops working', async () => {
      const res = await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: true, signOutAll: true });
      expect(res.status).toBe(200);
      expect((await hwAgent.get('/api/auth/me')).status).toBe(401);
      const old = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
      expect(old.status).toBe(401);
    });

    it('signOutAll: false keeps existing sessions', async () => {
      await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: false, signOutAll: false });
      expect((await hwAgent.get('/api/auth/me')).status).toBe(200);
    });

    it('forced change: sign-in flags it, the server blocks other APIs until a new password is set', async () => {
      const { body } = await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: true, signOutAll: true });
      const agent = request.agent(ctx.app);
      const login = await agent.post('/api/auth/healthworker/login').send({ email: 'hw@test.local', password: body.tempPassword });
      expect(login.status).toBe(200);
      expect(login.body.user.mustChangePassword).toBe(true);

      expect((await agent.get('/api/auth/me')).body.user.mustChangePassword).toBe(true);
      const blocked = await agent.get('/api/dashboard/stats');
      expect(blocked.status).toBe(403);
      expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

      // The temporary password can't be kept as the new one.
      const same = await agent.patch('/api/settings/password').send({ oldPassword: body.tempPassword, newPassword: body.tempPassword });
      expect(same.status).toBe(400);

      const changed = await agent.patch('/api/settings/password').send({ oldPassword: body.tempPassword, newPassword: 'brand-new-pw-1' });
      expect(changed.status).toBe(200);
      expect((await agent.get('/api/auth/me')).body.user.mustChangePassword).toBe(false);
      expect((await agent.get('/api/dashboard/stats')).status).toBe(200);

      const row = ctx.db
        .prepare(`SELECT must_change_password, temp_password_expires_at FROM users WHERE id = ?`)
        .get(hwId) as { must_change_password: number; temp_password_expires_at: string | null };
      expect(row).toEqual({ must_change_password: 0, temp_password_expires_at: null });
    });

    it('first sign-in uses up the 24 h window', async () => {
      const { body } = await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: false, signOutAll: true });
      const login = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: body.tempPassword });
      expect(login.status).toBe(200);
      expect(login.body.user.mustChangePassword).toBe(false);
      const row = ctx.db.prepare(`SELECT temp_password_expires_at FROM users WHERE id = ?`).get(hwId) as {
        temp_password_expires_at: string | null;
      };
      expect(row.temp_password_expires_at).toBeNull();
    });

    it('an expired temporary password is refused', async () => {
      const { body } = await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: true, signOutAll: true });
      ctx.db
        .prepare(`UPDATE users SET temp_password_expires_at = ? WHERE id = ?`)
        .run(new Date(Date.now() - 1000).toISOString(), hwId);
      const login = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: body.tempPassword });
      expect(login.status).toBe(401);
      expect(login.body.error.code).toBe('TEMP_PASSWORD_EXPIRED');
      expect(login.headers['set-cookie']).toBeUndefined();
    });

    it('forced change is the default: a reset with no options still requires a new password', async () => {
      const res = await superagent.post(`/api/users/${hwId}/reset-password`).send({});
      expect(res.status).toBe(200);
      const row = ctx.db.prepare(`SELECT must_change_password FROM users WHERE id = ?`).get(hwId) as { must_change_password: number };
      expect(row.must_change_password).toBe(1);
      // The default also signs the user out everywhere.
      expect((await hwAgent.get('/api/auth/me')).status).toBe(401);

      const agent = request.agent(ctx.app);
      const login = await agent.post('/api/auth/healthworker/login').send({ email: 'hw@test.local', password: res.body.tempPassword });
      expect(login.status).toBe(200);
      expect(login.body.user.mustChangePassword).toBe(true);
      expect((await agent.get('/api/patients')).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    });

    it('opting out of the forced change still works (explicit forceChange: false)', async () => {
      const res = await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: false });
      expect(res.status).toBe(200);
      const login = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: res.body.tempPassword });
      expect(login.body.user.mustChangePassword).toBe(false);
    });

    it('the temporary password works once the user has replaced it — never again', async () => {
      const { body } = await superagent.post(`/api/users/${hwId}/reset-password`).send({});
      const agent = request.agent(ctx.app);
      await agent.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: body.tempPassword });
      await agent.patch('/api/settings/password').send({ oldPassword: body.tempPassword, newPassword: 'brand-new-pw-1' });
      const reuse = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: body.tempPassword });
      expect(reuse.status).toBe(401);
      // Each reset issues a different password.
      const second = await superagent.post(`/api/users/${hwId}/reset-password`).send({});
      expect(second.body.tempPassword).not.toBe(body.tempPassword);
    });

    it('validates the body with zod', async () => {
      expect((await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: 'yes' })).status).toBe(400);
      expect((await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: true, role: 'superadmin' })).status).toBe(400);
      // Defaults: both on.
      const res = await superagent.post(`/api/users/${hwId}/reset-password`).send({});
      expect(res.status).toBe(200);
      expect(JSON.parse(auditActions(ctx, 'user.password_reset')[0].details)).toMatchObject({ forceChange: true, signOutAll: true });
    });

    it('rejects cross-origin requests (CSRF guard)', async () => {
      const res = await superagent
        .post(`/api/users/${hwId}/reset-password`)
        .set('Origin', 'https://evil.example')
        .send({ forceChange: true, signOutAll: true });
      expect(res.status).toBe(403);
      expect(auditActions(ctx, 'user.password_reset')).toHaveLength(0);
    });

    it('404 for an unknown user, 409 for your own or a patient account', async () => {
      expect((await superagent.post('/api/users/99999/reset-password').send({})).status).toBe(404);
      expect((await superagent.post('/api/users/abc/reset-password').send({})).status).toBe(404);
      expect((await superagent.post(`/api/users/${superId}/reset-password`).send({})).status).toBe(409);
      const patientId = await insertActiveUser(ctx.db, 'patient', 'pat@test.local');
      expect((await superagent.post(`/api/users/${patientId}/reset-password`).send({})).status).toBe(409);
    });

    it('403 for admin and healthworker, 401 signed out', async () => {
      expect((await adminAgent.post(`/api/users/${hwId}/reset-password`).send({})).status).toBe(403);
      expect((await hwAgent.post(`/api/users/${hwId}/reset-password`).send({})).status).toBe(403);
      expect((await request(ctx.app).post(`/api/users/${hwId}/reset-password`).send({})).status).toBe(401);
      expect(auditActions(ctx, 'user.password_reset')).toHaveLength(0);
    });
  });
});
