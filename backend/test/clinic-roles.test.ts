import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { emitStaffEvent } from '../src/socket/events.js';
import { createTestContext, insertActiveUser, loginCookie, loginPath, type TestContext } from './helpers.js';

/** Phase 1 of the Secretary / Doctor split: subroles, fail-closed unassigned
 *  Health Workers, SuperAdmin assignment, audit evidence, session revocation.
 *  (Route-by-route Secretary vs Doctor separation is Phase 2/3.) */

const NOTE = 'Authorized by Dr. Example, RHU head; eye-screening training batch 2026-11 (synthetic).';

function connect(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

describe('Health Worker clinic roles (P1)', () => {
  let ctx: TestContext;
  let superagent: ReturnType<typeof request.agent>;
  let unassignedId: number;

  beforeEach(async () => {
    ctx = await createTestContext();
    unassignedId = await insertActiveUser(ctx.db, 'healthworker', 'legacy@test.local', 'password-123', { subrole: null });
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    superagent = request.agent(ctx.app);
    const login = await superagent
      .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
      .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
    expect(login.status).toBe(200);
  });
  afterEach(() => ctx.cleanup());

  async function agent(email: string) {
    const a = request.agent(ctx.app);
    const res = await a.post(loginPath(email)).send({ email, password: 'password-123' });
    expect(res.status).toBe(200);
    return a;
  }

  const superadminId = () =>
    (ctx.db.prepare(`SELECT id FROM users WHERE role = 'superadmin'`).get() as { id: number }).id;

  describe('unassigned Health Worker (existing accounts after migration)', () => {
    it('can sign in and manage their own account, nothing else', async () => {
      const hw = await agent('legacy@test.local');
      const me = await hw.get('/api/auth/me');
      expect(me.status).toBe(200);
      expect(me.body.user).toMatchObject({ role: 'healthworker', subrole: null, professionalTitle: null });
      expect((await hw.get('/api/settings/sessions')).status).toBe(200);
      expect((await hw.get('/api/meta')).status).toBe(200);

      for (const [method, url] of [
        ['get', '/api/patients'],
        ['post', '/api/patients'],
        ['get', '/api/screenings'],
        ['post', '/api/screenings'],
        ['get', '/api/screenings/1'],
        ['get', '/api/appointments'],
        ['post', '/api/appointments'],
        ['get', '/api/dashboard/stats'],
        ['get', '/api/camera/status'],
        ['post', '/api/camera/capture'],
        ['get', '/api/gpio/status'],
        ['post', '/api/gpio/mode'],
        ['get', '/api/print/queue'],
        ['get', '/api/audit-logs/mine'],
        ['post', '/api/sync'],
        ['get', '/api/users'],
      ] as const) {
        const res = await hw[method](url).send({});
        expect(res.status, `${method} ${url}`).toBe(403);
        expect(res.body.error.code, `${method} ${url}`).toBe('ROLE_NOT_ASSIGNED');
      }
    });

    it('a professional title alone grants nothing', async () => {
      ctx.db.prepare(`UPDATE users SET professional_title = 'physician' WHERE id = ?`).run(unassignedId);
      const hw = await agent('legacy@test.local');
      expect((await hw.get('/api/patients')).body.error.code).toBe('ROLE_NOT_ASSIGNED');
      expect((await hw.get('/api/screenings')).status).toBe(403);
    });

    it('access follows the database row on every request, not the token', async () => {
      await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local');
      const doc = await agent('doc@test.local');
      expect((await doc.get('/api/patients')).status).toBe(200);
      // Cleared directly in the database (no session revocation): the very next call is refused.
      ctx.db.prepare(`UPDATE users SET subrole = NULL WHERE email = 'doc@test.local'`).run();
      expect((await doc.get('/api/patients')).body.error.code).toBe('ROLE_NOT_ASSIGNED');
    });

    it('is not an operator on sockets: no staff room, no screening rooms', async () => {
      attachSocket(ctx.server, ctx.db, ctx.config);
      const socket = await connect(ctx.port, await loginCookie(ctx.app, 'legacy@test.local', 'password-123'));
      let staffEvents = 0;
      socket.on('test:staff', () => staffEvents++);
      const joined = await new Promise<Record<string, unknown>>((resolve) =>
        socket.emit('screening:join', { screeningId: 1 }, resolve),
      );
      expect(joined).toMatchObject({ ok: false });
      emitStaffEvent('test:staff');
      await new Promise((r) => setTimeout(r, 150));
      expect(staffEvents).toBe(0);
      socket.close();
    });
  });

  describe('assigned Health Workers', () => {
    it('Secretary and Doctor both see their subrole on /me and keep clinic access (split is P2/P3)', async () => {
      await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', 'password-123', { subrole: 'secretary', professionalTitle: 'administrative_staff' });
      await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', 'password-123', { subrole: 'doctor', professionalTitle: 'nurse' });
      const sec = await agent('sec@test.local');
      const doc = await agent('doc@test.local');
      expect((await sec.get('/api/auth/me')).body.user).toMatchObject({ subrole: 'secretary', professionalTitle: 'administrative_staff' });
      expect((await doc.get('/api/auth/me')).body.user).toMatchObject({ subrole: 'doctor', professionalTitle: 'nurse' });
      expect((await sec.get('/api/patients')).status).toBe(200);
      expect((await doc.get('/api/patients')).status).toBe(200);
      // Clinic accounts never manage users.
      expect((await doc.get('/api/users')).status).toBe(403);
      expect((await doc.put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'doctor', authorizationNote: NOTE })).status).toBe(403);
    });
  });

  describe('SuperAdmin assignment (PUT /api/users/:id/clinic-role)', () => {
    it('the SuperAdmin can still sign in, list unassigned Health Workers and assign a Secretary', async () => {
      const list = await superagent.get('/api/users?subrole=unassigned');
      expect(list.status).toBe(200);
      expect(list.body.users.map((u: { email: string }) => u.email)).toEqual(['legacy@test.local']);

      const res = await superagent.put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'secretary', professionalTitle: 'midwife' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ changed: true, user: { subrole: 'secretary', professionalTitle: 'midwife' } });
      const row = ctx.db.prepare(`SELECT subrole_assigned_by, subrole_assigned_at FROM users WHERE id = ?`).get(unassignedId) as {
        subrole_assigned_by: number;
        subrole_assigned_at: string | null;
      };
      expect(row.subrole_assigned_by).toBe(superadminId());
      expect(row.subrole_assigned_at).toBeTruthy();
      expect((await superagent.get('/api/users?subrole=unassigned')).body.users).toEqual([]);
      expect((await superagent.get('/api/users?subrole=secretary')).body.users[0]).toMatchObject({ email: 'legacy@test.local', subroleAssignedAt: expect.any(String) });

      const hw = await agent('legacy@test.local');
      expect((await hw.get('/api/patients')).status).toBe(200);
    });

    it('Doctor / Specialist needs an authorization note, which is audited with the decision', async () => {
      const missing = await superagent.put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'doctor', professionalTitle: 'nurse' });
      expect(missing.status).toBe(400);
      expect(missing.body.error.code).toBe('AUTHORIZATION_NOTE_REQUIRED');
      const tooShort = await superagent.put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'doctor', authorizationNote: '  ok  ' });
      expect(tooShort.body.error.code).toBe('AUTHORIZATION_NOTE_REQUIRED');
      expect(ctx.db.prepare(`SELECT subrole FROM users WHERE id = ?`).get(unassignedId)).toEqual({ subrole: null });

      const ok = await superagent.put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'doctor', professionalTitle: 'nurse', authorizationNote: NOTE });
      expect(ok.status).toBe(200);
      const entry = ctx.db
        .prepare(`SELECT actor_id, details FROM audit_logs WHERE action = 'user.clinic_role_assigned' AND entity_id = ?`)
        .get(unassignedId) as { actor_id: number; details: string };
      expect(entry.actor_id).toBe(superadminId());
      expect(JSON.parse(entry.details)).toMatchObject({ from: null, to: 'doctor', professionalTitle: 'nurse', authorizationNote: NOTE });
    });

    it('refuses non-Health-Worker targets and non-SuperAdmin callers', async () => {
      const adminId = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'admin@test.local'`).get() as { id: number }).id;
      expect((await superagent.put(`/api/users/${adminId}/clinic-role`).send({ subrole: 'secretary' })).status).toBe(409);
      expect((await superagent.put(`/api/users/${superadminId()}/clinic-role`).send({ subrole: 'doctor', authorizationNote: NOTE })).status).toBe(409);
      expect((await superagent.put(`/api/users/9999/clinic-role`).send({ subrole: 'secretary' })).status).toBe(404);
      expect((await superagent.put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'nurse' })).status).toBe(400);

      const admin = await agent('admin@test.local');
      expect((await admin.put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'secretary' })).status).toBe(403);
      expect((await request(ctx.app).put(`/api/users/${unassignedId}/clinic-role`).send({ subrole: 'secretary' })).status).toBe(401);
      expect(ctx.db.prepare(`SELECT subrole FROM users WHERE id = ?`).get(unassignedId)).toEqual({ subrole: null });
    });

    it('a subrole change ends every session and live connection of the account', async () => {
      await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', 'password-123', { subrole: 'secretary' });
      const id = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'sec@test.local'`).get() as { id: number }).id;
      attachSocket(ctx.server, ctx.db, ctx.config);
      const laptop = await agent('sec@test.local');
      const tablet = await agent('sec@test.local');
      const socket = await connect(ctx.port, await loginCookie(ctx.app, 'sec@test.local', 'password-123'));
      const dropped = new Promise<string>((resolve) => socket.on('disconnect', (reason) => resolve(reason)));

      const res = await superagent.put(`/api/users/${id}/clinic-role`).send({ subrole: 'doctor', authorizationNote: NOTE });
      expect(res.status).toBe(200);
      expect(res.body.sessionsRevoked).toBe(3);
      expect(await dropped).toBe('io server disconnect');
      expect((await laptop.get('/api/auth/me')).status).toBe(401);
      expect((await tablet.get('/api/auth/me')).status).toBe(401);
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL`).get(id)).toEqual({ n: 0 });
      // Signing in again picks up the new role.
      expect((await (await agent('sec@test.local')).get('/api/auth/me')).body.user.subrole).toBe('doctor');
    });

    it('a title-only change keeps sessions; a no-op changes and logs nothing', async () => {
      await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', 'password-123', { subrole: 'doctor', professionalTitle: 'nurse' });
      const id = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'doc@test.local'`).get() as { id: number }).id;
      const doc = await agent('doc@test.local');

      const title = await superagent.put(`/api/users/${id}/clinic-role`).send({ subrole: 'doctor', professionalTitle: 'midwife' });
      expect(title.body).toMatchObject({ changed: true, sessionsRevoked: 0, user: { subrole: 'doctor', professionalTitle: 'midwife' } });
      expect((await doc.get('/api/auth/me')).status).toBe(200);

      const before = (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n;
      const same = await superagent.put(`/api/users/${id}/clinic-role`).send({ subrole: 'doctor' });
      expect(same.body).toMatchObject({ changed: false, sessionsRevoked: 0 });
      expect((ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n).toBe(before);
      expect(
        ctx.db.prepare(`SELECT details FROM audit_logs WHERE action = 'user.professional_title_changed' AND entity_id = ?`).get(id),
      ).toEqual({ details: JSON.stringify({ from: 'nurse', to: 'midwife' }) });
    });

    it('clearing the subrole returns the account to fail-closed', async () => {
      await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', 'password-123', { subrole: 'secretary' });
      const id = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'sec@test.local'`).get() as { id: number }).id;
      expect((await superagent.put(`/api/users/${id}/clinic-role`).send({ subrole: null })).status).toBe(200);
      const sec = await agent('sec@test.local');
      expect((await sec.get('/api/patients')).body.error.code).toBe('ROLE_NOT_ASSIGNED');
    });
  });

  describe('create and approve', () => {
    it('creating a Health Worker can set the clinic role; Doctor needs the note; Admins take none', async () => {
      const base = { role: 'healthworker', password: 'password-123', fullName: 'New Worker' };
      const noNote = await superagent.post('/api/users').send({ ...base, email: 'a@test.local', subrole: 'doctor' });
      expect(noNote.body.error.code).toBe('AUTHORIZATION_NOTE_REQUIRED');
      expect(ctx.db.prepare(`SELECT 1 FROM users WHERE email = 'a@test.local'`).get()).toBeUndefined();

      const doc = await superagent.post('/api/users').send({ ...base, email: 'a@test.local', subrole: 'doctor', professionalTitle: 'nurse', authorizationNote: NOTE });
      expect(doc.status).toBe(201);
      expect(doc.body.user).toMatchObject({ subrole: 'doctor', professionalTitle: 'nurse' });

      const plain = await superagent.post('/api/users').send({ ...base, email: 'b@test.local' });
      expect(plain.status).toBe(201);
      expect(plain.body.user.subrole).toBeNull();

      const adminWithRole = await superagent.post('/api/users').send({ ...base, role: 'admin', email: 'c@test.local', subrole: 'secretary' });
      expect(adminWithRole.status).toBe(400);
    });

    it('approving a Health Worker request requires choosing the clinic role', async () => {
      const signup = await request(ctx.app)
        .post('/api/auth/healthworker/signup')
        .send({ fullName: 'Req Worker', email: 'req@test.local', password: 'password-123' });
      const id = signup.body.userId as number;
      expect((await superagent.post(`/api/users/${id}/approve`)).body.error.code).toBe('CLINIC_ROLE_REQUIRED');
      expect((await superagent.post(`/api/users/${id}/approve`).send({ subrole: 'doctor' })).body.error.code).toBe('AUTHORIZATION_NOTE_REQUIRED');
      expect(ctx.db.prepare(`SELECT status, subrole FROM users WHERE id = ?`).get(id)).toEqual({ status: 'pending', subrole: null });

      const ok = await superagent.post(`/api/users/${id}/approve`).send({ subrole: 'doctor', professionalTitle: 'nurse', authorizationNote: NOTE });
      expect(ok.status).toBe(200);
      expect(ok.body.user).toMatchObject({ status: 'active', subrole: 'doctor', professionalTitle: 'nurse' });
      const actions = (ctx.db.prepare(`SELECT action FROM audit_logs WHERE entity_id = ? AND entity_type = 'user' ORDER BY id`).all(id) as { action: string }[]).map((r) => r.action);
      expect(actions).toEqual(expect.arrayContaining(['user.approved', 'user.clinic_role_assigned']));
    });
  });
});
