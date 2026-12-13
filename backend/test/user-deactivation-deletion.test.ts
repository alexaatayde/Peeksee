import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

type Agent = ReturnType<typeof request.agent>;

async function signedIn(ctx: TestContext, email: string, password = 'password-123'): Promise<Agent> {
  const agent = request.agent(ctx.app);
  const res = await agent.post(loginPath(email)).send({ email, password });
  expect(res.status).toBe(200);
  return agent;
}

function audits(ctx: TestContext, action: string) {
  return ctx.db.prepare(`SELECT * FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as {
    actor_id: number;
    entity_id: number;
    details: string;
  }[];
}

const userExists = (ctx: TestContext, id: number) => Boolean(ctx.db.prepare(`SELECT 1 FROM users WHERE id = ?`).get(id));

describe('SuperAdmin: deactivate, reactivate and delete users', () => {
  let ctx: TestContext;
  let superagent: Agent;
  let adminAgent: Agent;
  let hwAgent: Agent;
  let superId: number;
  let adminId: number;
  let hwId: number;

  beforeEach(async () => {
    ctx = await createTestContext();
    adminId = await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    superagent = await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
    adminAgent = await signedIn(ctx, 'admin@test.local');
    hwAgent = await signedIn(ctx, 'hw@test.local');
    superId = (ctx.db.prepare(`SELECT id FROM users WHERE role = 'superadmin'`).get() as { id: number }).id;
  });
  afterEach(() => ctx.cleanup());

  /** A staff account created by the SuperAdmin and never used. */
  async function createUnusedUser(email = 'new@test.local'): Promise<number> {
    const res = await superagent
      .post('/api/users')
      .send({ role: 'healthworker', email, password: 'password-123', fullName: 'New Worker' });
    expect(res.status).toBe(201);
    return res.body.user.id as number;
  }

  describe('deactivate', () => {
    it('revokes every open session in the database and logs how many', async () => {
      // A second device for the same user.
      await signedIn(ctx, 'hw@test.local');
      const res = await superagent.patch(`/api/users/${hwId}`).send({ status: 'disabled' });
      expect(res.status).toBe(200);
      const open = ctx.db
        .prepare(`SELECT count(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL`)
        .get(hwId) as { n: number };
      expect(open.n).toBe(0);
      expect(JSON.parse(audits(ctx, 'user.updated').at(-1)!.details)).toEqual({ status: 'disabled', sessionsRevoked: 2 });
      expect((await hwAgent.get('/api/auth/me')).status).toBe(401);
      const login = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
      expect(login.status).toBe(403);
      expect(login.body.error.code).toBe('ACCOUNT_DISABLED');
    });

    it('keeps the account row and its audit history', async () => {
      const before = (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE actor_id = ?`).get(hwId) as { n: number }).n;
      expect(before).toBeGreaterThan(0);
      await superagent.patch(`/api/users/${hwId}`).send({ status: 'disabled' });
      expect(userExists(ctx, hwId)).toBe(true);
      const after = (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE actor_id = ?`).get(hwId) as { n: number }).n;
      expect(after).toBe(before);
    });

    it('a disabled patient account is refused even with a verified email', async () => {
      await insertActiveUser(ctx.db, 'patient', 'pat@test.local');
      const patient = await signedIn(ctx, 'pat@test.local');
      expect((await patient.get('/api/auth/me')).status).toBe(200);
      // Status flipped without touching sessions: the middleware alone must refuse.
      ctx.db.prepare(`UPDATE users SET status = 'disabled' WHERE email = 'pat@test.local'`).run();
      expect((await patient.get('/api/auth/me')).status).toBe(401);
    });

    it('refuses self-deactivation', async () => {
      const res = await superagent.patch(`/api/users/${superId}`).send({ status: 'disabled' });
      expect(res.status).toBe(409);
    });

    it('can deactivate another SuperAdmin while one active SuperAdmin remains', async () => {
      const otherId = await insertActiveUser(ctx.db, 'superadmin', 'super2@test.local');
      const res = await superagent.patch(`/api/users/${otherId}`).send({ status: 'disabled' });
      expect(res.status).toBe(200);
      const active = ctx.db.prepare(`SELECT count(*) AS n FROM users WHERE role = 'superadmin' AND status = 'active'`).get() as { n: number };
      expect(active.n).toBe(1);
    });

    it('is SuperAdmin-only on the server', async () => {
      expect((await adminAgent.patch(`/api/users/${hwId}`).send({ status: 'disabled' })).status).toBe(403);
      expect((await hwAgent.patch(`/api/users/${adminId}`).send({ status: 'disabled' })).status).toBe(403);
      expect((await request(ctx.app).patch(`/api/users/${hwId}`).send({ status: 'disabled' })).status).toBe(401);
      expect(ctx.db.prepare(`SELECT status FROM users WHERE id = ?`).get(hwId)).toEqual({ status: 'active' });
    });

    it('404 for a missing user', async () => {
      expect((await superagent.patch('/api/users/99999').send({ status: 'disabled' })).status).toBe(404);
    });
  });

  describe('reactivate', () => {
    it('restores sign-in with the existing password and logs it', async () => {
      const hashBefore = (ctx.db.prepare(`SELECT password_hash FROM users WHERE id = ?`).get(hwId) as { password_hash: string }).password_hash;
      await superagent.patch(`/api/users/${hwId}`).send({ status: 'disabled' });
      const res = await superagent.patch(`/api/users/${hwId}`).send({ status: 'active' });
      expect(res.status).toBe(200);
      expect(res.body.user.status).toBe('active');
      const hashAfter = (ctx.db.prepare(`SELECT password_hash FROM users WHERE id = ?`).get(hwId) as { password_hash: string }).password_hash;
      expect(hashAfter).toBe(hashBefore);
      expect(JSON.parse(audits(ctx, 'user.updated').at(-1)!.details)).toEqual({ status: 'active' });
      await signedIn(ctx, 'hw@test.local');
    });

    it('does not let a pending request skip approval', async () => {
      const id = Number(
        ctx.db
          .prepare(`INSERT INTO users (email, password_hash, full_name, role, status) VALUES ('p@test.local', 'x', 'Pending', 'admin', 'pending')`)
          .run().lastInsertRowid,
      );
      const res = await superagent.patch(`/api/users/${id}`).send({ status: 'active' });
      expect(res.status).toBe(409);
    });
  });

  describe('deletion check', () => {
    it('allows an account that was never used', async () => {
      const id = await createUnusedUser();
      const res = await superagent.get(`/api/users/${id}/deletion-check`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ deletable: true, reason: null, dependencies: [] });
    });

    it('blocks an account with activity history and says why', async () => {
      const res = await superagent.get(`/api/users/${hwId}/deletion-check`);
      expect(res.status).toBe(200);
      expect(res.body.deletable).toBe(false);
      expect(res.body.reason).toMatch(/activity history.*Deactivate it instead/);
      expect(res.body.dependencies).toEqual([expect.objectContaining({ label: 'activity history' })]);
    });

    it('blocks self', async () => {
      const res = await superagent.get(`/api/users/${superId}/deletion-check`);
      expect(res.body).toMatchObject({ deletable: false, reason: "You can't delete your own account" });
    });

    it('is SuperAdmin-only', async () => {
      expect((await adminAgent.get(`/api/users/${hwId}/deletion-check`)).status).toBe(403);
      expect((await request(ctx.app).get(`/api/users/${hwId}/deletion-check`)).status).toBe(401);
      expect((await superagent.get('/api/users/99999/deletion-check')).status).toBe(404);
    });
  });

  describe('DELETE /api/users/:id', () => {
    it('deletes an unused account, clears its short-lived rows, and keeps the audit trail', async () => {
      const id = await createUnusedUser();
      // A leftover link code (short-lived) must not block the delete.
      ctx.db
        .prepare(`INSERT INTO link_codes (user_id, code_hash, expires_at) VALUES (?, 'hash-1', '2099-01-01T00:00:00Z')`)
        .run(id);
      const res = await superagent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ deleted: true, id, role: 'healthworker', removed: { link_codes: 1 } });
      expect(userExists(ctx, id)).toBe(false);
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM link_codes WHERE user_id = ?`).get(id)).toEqual({ n: 0 });

      // The creation entry stays; the deletion is logged with who did it.
      expect(audits(ctx, 'user.created').some((a) => a.entity_id === id)).toBe(true);
      const deleted = audits(ctx, 'user.deleted').at(-1)!;
      expect(deleted).toMatchObject({ actor_id: superId, entity_id: id });
      // No name or email is kept for a deleted account.
      expect(JSON.parse(deleted.details)).toEqual({ role: 'healthworker', removed: { link_codes: 1 } });
      expect(deleted.details).not.toContain('new@test.local');

      // Foreign keys still on and nothing dangling.
      expect(ctx.db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(ctx.db.pragma('foreign_key_check')).toEqual([]);
    });

    it('shows the deletion in Activity Logs by role, without the email', async () => {
      const id = await createUnusedUser('gone@test.local');
      await superagent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' });
      const res = await superagent.get('/api/system/overview');
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain('Deleted user Health Worker account');
      expect(JSON.stringify(res.body)).not.toContain('Deleted user gone');
    });

    it('requires the typed DELETE confirmation', async () => {
      const id = await createUnusedUser();
      expect((await superagent.delete(`/api/users/${id}`)).status).toBe(400);
      expect((await superagent.delete(`/api/users/${id}`).send({ confirm: 'delete' })).status).toBe(400);
      expect(userExists(ctx, id)).toBe(true);
    });

    it('removes the credentials, sessions and tokens; the deleted account cannot sign in', async () => {
      const id = await createUnusedUser();
      // Short-lived rows a never-used account can still have.
      ctx.db.prepare(`INSERT INTO email_tokens (user_id, token_hash, expires_at) VALUES (?, 'tok-1', '2099-01-01T00:00:00Z')`).run(id);
      ctx.db.prepare(`INSERT INTO email_outbox (user_id, "to", subject, body) VALUES (?, 'new@test.local', 's', 'b')`).run(id);
      ctx.db.prepare(`INSERT INTO sessions (jti, user_id, expires_at) VALUES ('jti-1', ?, '2099-01-01T00:00:00Z')`).run(id);
      const res = await superagent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(200);
      expect(res.body.removed).toEqual({ sessions: 1, email_tokens: 1, email_outbox: 1 });
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM users WHERE email = 'new@test.local'`).get()).toEqual({ n: 0 });
      for (const table of ['sessions', 'email_tokens', 'email_outbox', 'link_codes']) {
        expect(ctx.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id = ?`).get(id)).toEqual({ n: 0 });
      }
      const login = await request(ctx.app).post(loginPath('new@test.local')).send({ email: 'new@test.local', password: 'password-123' });
      expect(login.status).toBe(401);
      expect(login.body.error.code).toBe('INVALID_CREDENTIALS');
    });

    it('a second delete of the same account is a clean 404', async () => {
      const id = await createUnusedUser();
      expect((await superagent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' })).status).toBe(200);
      expect((await superagent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' })).status).toBe(404);
      expect(audits(ctx, 'user.deleted').filter((a) => a.entity_id === id)).toHaveLength(1);
    });

    it('409 for an account with activity history; nothing is removed', async () => {
      const auditCount = (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n;
      const res = await superagent.delete(`/api/users/${hwId}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('DELETE_BLOCKED');
      expect(res.body.error.message).toMatch(/Deactivate it instead/);
      expect(res.body.error.message).not.toMatch(/SQLITE|FOREIGN KEY/i);
      expect(userExists(ctx, hwId)).toBe(true);
      expect((ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n).toBe(auditCount);
    });

    it('409 for an unused account that is linked to a patient record', async () => {
      const id = await createUnusedUser();
      ctx.db
        .prepare(`INSERT INTO patients (patient_code, full_name, dob, gender, status, created_by) VALUES ('P900', 'Ada', '1990-01-01', 'female', 'active', ?)`)
        .run(id);
      const res = await superagent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/patient records/);
      expect(userExists(ctx, id)).toBe(true);
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM patients WHERE created_by = ?`).get(id)).toEqual({ n: 1 });
    });

    it('409 for self', async () => {
      const res = await superagent.delete(`/api/users/${superId}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(409);
      expect(userExists(ctx, superId)).toBe(true);
    });

    it('403 for Admin and Health Worker, 401 signed out, 404 missing', async () => {
      const id = await createUnusedUser();
      expect((await adminAgent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' })).status).toBe(403);
      expect((await hwAgent.delete(`/api/users/${id}`).send({ confirm: 'DELETE' })).status).toBe(403);
      expect((await request(ctx.app).delete(`/api/users/${id}`).send({ confirm: 'DELETE' })).status).toBe(401);
      expect(userExists(ctx, id)).toBe(true);
      expect((await superagent.delete('/api/users/99999').send({ confirm: 'DELETE' })).status).toBe(404);
    });

    it('audit rows stay append-only', () => {
      expect(() => ctx.db.prepare(`DELETE FROM audit_logs`).run()).toThrow(/append-only/);
    });
  });
});

describe('SuperAdmin: patient portal accounts in User Management', () => {
  let ctx: TestContext;
  let superagent: Agent;
  let hwAgent: Agent;
  let adminAgent: Agent;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    superagent = await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
    hwAgent = await signedIn(ctx, 'hw@test.local');
    adminAgent = await signedIn(ctx, 'admin@test.local');
  });
  afterEach(() => ctx.cleanup());

  /** Real sign-up: account + linked patient profile + registration snapshot. */
  async function signUpPatient(email = 'pat@test.local', verify = true): Promise<number> {
    const res = await request(ctx.app).post('/api/auth/patient/signup').send({
      fullName: 'Ana Cruz',
      email,
      password: 'password-123',
      dob: '1962-05-05',
      gender: 'female',
    });
    expect(res.status).toBe(201);
    if (verify) {
      const body = (ctx.db.prepare(`SELECT body FROM email_outbox WHERE "to" = ? ORDER BY id DESC`).get(email) as { body: string }).body;
      const token = body.match(/verify-email\?token=([A-Za-z0-9_-]+)/)![1];
      expect((await request(ctx.app).post('/api/auth/patient/verify-email').send({ token })).status).toBe(200);
    }
    return res.body.userId as number;
  }

  const profileOf = (ctx: TestContext, userId: number) =>
    ctx.db.prepare(`SELECT id, uuid, patient_code, status, user_id, deleted_at FROM patients WHERE user_id = ?`).get(userId) as {
      id: number;
      uuid: string;
      patient_code: string;
      status: string;
      user_id: number;
      deleted_at: string | null;
    };

  describe('listing', () => {
    it('lists patient accounts with Patient ID, created date and verification, separately from staff', async () => {
      const userId = await signUpPatient();
      const code = profileOf(ctx, userId).patient_code;
      // A walk-in patient profile with no portal account is not an account.
      ctx.db.prepare(`INSERT INTO patients (full_name, dob, gender, status) VALUES ('Walk In', '1950-01-01', 'male', 'active')`).run();

      const patients = await superagent.get('/api/users?scope=patients');
      expect(patients.status).toBe(200);
      expect(patients.body.total).toBe(1);
      expect(patients.body.users[0]).toMatchObject({
        id: userId,
        role: 'patient',
        status: 'active',
        patientCode: code,
        emailVerified: true,
        rejected: false,
      });
      expect(patients.body.users[0].createdAt).toEqual(expect.any(String));
      // Only account fields: no medical profile data in this table.
      expect(patients.body.users[0]).not.toHaveProperty('dob');
      expect(patients.body.users[0]).not.toHaveProperty('passwordHash');

      const staff = await superagent.get('/api/users?scope=staff');
      expect(staff.body.users.map((u: { role: string }) => u.role)).not.toContain('patient');
      expect(staff.body.users[0]).not.toHaveProperty('patientCode');

      const all = await superagent.get('/api/users?pageSize=100');
      expect(all.body.total).toBe(4); // superadmin, admin, healthworker, patient
      expect(all.body.users.map((u: { fullName: string }) => u.fullName)).not.toContain('Walk In');
    });

    it('searches patient accounts by name, email and Patient ID, and paginates', async () => {
      const userId = await signUpPatient();
      await signUpPatient('other@test.local');
      const code = profileOf(ctx, userId).patient_code;
      const byCode = await superagent.get(`/api/users?scope=patients&q=${encodeURIComponent(code)}`);
      expect(byCode.body.users.map((u: { id: number }) => u.id)).toEqual([userId]);
      expect((await superagent.get('/api/users?q=other@test')).body.total).toBe(1);
      expect((await superagent.get('/api/users?scope=patients&q=Ana')).body.total).toBe(2);
      const page2 = await superagent.get('/api/users?scope=patients&pageSize=1&page=2');
      expect(page2.body).toMatchObject({ total: 2, page: 2, pageSize: 1 });
      expect(page2.body.users).toHaveLength(1);
    });

    it('is SuperAdmin-only', async () => {
      expect((await adminAgent.get('/api/users?scope=patients')).status).toBe(403);
      expect((await hwAgent.get('/api/users?scope=patients')).status).toBe(403);
      expect((await request(ctx.app).get('/api/users?scope=patients')).status).toBe(401);
    });
  });

  describe('deactivate and reactivate', () => {
    it('deactivation ends the patient session now and keeps the medical record reachable for staff', async () => {
      const userId = await signUpPatient();
      const patient = await signedIn(ctx, 'pat@test.local');
      expect((await patient.get('/api/auth/me')).status).toBe(200);
      const profileBefore = profileOf(ctx, userId);
      const consentsBefore = ctx.db.prepare(`SELECT count(*) AS n FROM consents WHERE user_id = ?`).get(userId);

      const res = await superagent.patch(`/api/users/${userId}`).send({ status: 'disabled' });
      expect(res.status).toBe(200);
      expect(res.body.user.status).toBe('disabled');
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL`).get(userId)).toEqual({ n: 0 });
      expect((await patient.get('/api/auth/me')).status).toBe(401);
      const login = await request(ctx.app).post(loginPath('pat@test.local')).send({ email: 'pat@test.local', password: 'password-123' });
      expect(login.status).toBe(403);
      expect(login.body.error.code).toBe('ACCOUNT_DISABLED');

      // Profile, link and consents untouched; a health worker still opens the record.
      expect(profileOf(ctx, userId)).toEqual(profileBefore);
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM consents WHERE user_id = ?`).get(userId)).toEqual(consentsBefore);
      expect((await hwAgent.get(`/api/patients/${profileBefore.uuid}`)).status).toBe(200);
      expect(JSON.parse(audits(ctx, 'user.updated').at(-1)!.details)).toEqual({ status: 'disabled', sessionsRevoked: 1 });
    });

    it('reactivation restores sign-in with the same password', async () => {
      const userId = await signUpPatient();
      await superagent.patch(`/api/users/${userId}`).send({ status: 'disabled' });
      const res = await superagent.patch(`/api/users/${userId}`).send({ status: 'active' });
      expect(res.status).toBe(200);
      expect(res.body.user.status).toBe('active');
      const patient = await signedIn(ctx, 'pat@test.local');
      expect((await patient.get('/api/auth/me')).status).toBe(200);
    });

    it('reactivating an unverified patient never skips email verification', async () => {
      const userId = await signUpPatient('new@test.local', false);
      expect((await superagent.patch(`/api/users/${userId}`).send({ status: 'disabled' })).status).toBe(200);
      const res = await superagent.patch(`/api/users/${userId}`).send({ status: 'active' });
      expect(res.status).toBe(200);
      expect(res.body.user.status).toBe('pending');
      expect(JSON.parse(audits(ctx, 'user.updated').at(-1)!.details)).toEqual({ status: 'active', restoredStatus: 'pending' });
      const login = await request(ctx.app).post(loginPath('new@test.local')).send({ email: 'new@test.local', password: 'password-123' });
      expect(login.body.error.code).toBe('EMAIL_UNVERIFIED');
    });

    it('pending patients cannot be activated, approved or rejected from here', async () => {
      const userId = await signUpPatient('new@test.local', false);
      expect((await superagent.patch(`/api/users/${userId}`).send({ status: 'active' })).status).toBe(409);
      expect((await superagent.post(`/api/users/${userId}/approve`)).status).toBe(409);
      expect((await superagent.post(`/api/users/${userId}/reject`)).status).toBe(409);
      expect(ctx.db.prepare(`SELECT status, email_verified FROM users WHERE id = ?`).get(userId)).toEqual({ status: 'pending', email_verified: 0 });
    });

    it('patient actions are SuperAdmin-only', async () => {
      const userId = await signUpPatient();
      expect((await adminAgent.patch(`/api/users/${userId}`).send({ status: 'disabled' })).status).toBe(403);
      expect((await hwAgent.patch(`/api/users/${userId}`).send({ status: 'disabled' })).status).toBe(403);
      expect((await hwAgent.delete(`/api/users/${userId}`).send({ confirm: 'DELETE' })).status).toBe(403);
      expect(ctx.db.prepare(`SELECT status FROM users WHERE id = ?`).get(userId)).toEqual({ status: 'active' });
    });
  });

  describe('rejected and pending staff requests', () => {
    async function requestAccess(email: string): Promise<number> {
      const res = await request(ctx.app)
        .post('/api/auth/healthworker/signup')
        .send({ fullName: 'Req Worker', email, password: 'password-123' });
      expect(res.status).toBe(201);
      return res.body.userId as number;
    }

    it('a rejected request is flagged, cannot be reactivated, and can be approved instead', async () => {
      const id = await requestAccess('req@test.local');
      expect((await superagent.post(`/api/users/${id}/reject`)).status).toBe(200);
      const listed = (await superagent.get('/api/users?status=disabled')).body.users.find((u: { id: number }) => u.id === id);
      expect(listed).toMatchObject({ status: 'disabled', rejected: true });

      const reactivate = await superagent.patch(`/api/users/${id}`).send({ status: 'active' });
      expect(reactivate.status).toBe(409);
      expect(reactivate.body.error.message).toMatch(/rejected/);
      // A Health Worker is approved together with its clinic role.
      expect((await superagent.post(`/api/users/${id}/approve`)).body.error.code).toBe('CLINIC_ROLE_REQUIRED');
      const approve = await superagent.post(`/api/users/${id}/approve`).send({ subrole: 'secretary' });
      expect(approve.status).toBe(200);
      expect(approve.body.user.status).toBe('active');
      expect(approve.body.user.subrole).toBe('secretary');
    });

    it('a deactivated (not rejected) staff account reactivates normally', async () => {
      const id = await requestAccess('req@test.local');
      await superagent.post(`/api/users/${id}/approve`).send({ subrole: 'secretary' });
      await superagent.patch(`/api/users/${id}`).send({ status: 'disabled' });
      expect((await superagent.get('/api/users?status=disabled')).body.users.find((u: { id: number }) => u.id === id).rejected).toBe(false);
      expect((await superagent.patch(`/api/users/${id}`).send({ status: 'active' })).status).toBe(200);
    });

    it('a pending request is rejected, not deactivated', async () => {
      const id = await requestAccess('req@test.local');
      expect((await superagent.patch(`/api/users/${id}`).send({ status: 'disabled' })).status).toBe(409);
    });
  });

  describe('deletion', () => {
    it('blocks a registered patient account and keeps profile, consents and audit history', async () => {
      const userId = await signUpPatient();
      const profile = profileOf(ctx, userId);
      const auditCount = (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n;

      const check = await superagent.get(`/api/users/${userId}/deletion-check`);
      expect(check.body.deletable).toBe(false);
      const labels = check.body.dependencies.map((d: { label: string }) => d.label);
      expect(labels).toEqual(expect.arrayContaining(['a linked patient profile', 'activity history']));
      expect(check.body.reason).toMatch(/Deactivate it instead/);

      const res = await superagent.delete(`/api/users/${userId}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(409);
      expect(userExists(ctx, userId)).toBe(true);
      expect(profileOf(ctx, userId)).toEqual(profile);
      expect((ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n).toBe(auditCount);
    });

    it('blocks an account linked to a patient profile even with no other history', async () => {
      const userId = await insertActiveUser(ctx.db, 'patient', 'linked@test.local');
      ctx.db
        .prepare(`INSERT INTO patients (patient_code, full_name, dob, gender, status, user_id) VALUES ('P901', 'Linked', '1990-01-01', 'female', 'active', ?)`)
        .run(userId);
      const res = await superagent.delete(`/api/users/${userId}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/a linked patient profile/);
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM patients WHERE user_id = ?`).get(userId)).toEqual({ n: 1 });
    });

    it('deletes a patient account with no records and logs it', async () => {
      const userId = await insertActiveUser(ctx.db, 'patient', 'unused@test.local');
      expect((await superagent.get(`/api/users/${userId}/deletion-check`)).body.deletable).toBe(true);
      const res = await superagent.delete(`/api/users/${userId}`).send({ confirm: 'DELETE' });
      expect(res.status).toBe(200);
      expect(userExists(ctx, userId)).toBe(false);
      expect(JSON.parse(audits(ctx, 'user.deleted').at(-1)!.details)).toEqual({ role: 'patient', removed: {} });
      const login = await request(ctx.app).post(loginPath('unused@test.local')).send({ email: 'unused@test.local', password: 'password-123' });
      expect(login.status).toBe(401);
      expect(ctx.db.pragma('foreign_key_check')).toEqual([]);
    });
  });
});
