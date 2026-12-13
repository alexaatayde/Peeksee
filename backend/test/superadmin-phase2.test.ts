import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { attachSocket } from '../src/socket.js';
import { describeDevice } from '../src/routes/adminSessions.js';
import { clinicDate } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginCookie, type TestContext, loginPath } from './helpers.js';

type Agent = ReturnType<typeof request.agent>;

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

async function signedIn(ctx: TestContext, email: string, password: string, ua = CHROME_WIN): Promise<Agent> {
  const agent = request.agent(ctx.app);
  const res = await agent.post(loginPath(email)).set('User-Agent', ua).send({ email, password });
  expect(res.status).toBe(200);
  return agent;
}

function audits(ctx: TestContext, action: string) {
  return ctx.db.prepare(`SELECT * FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as {
    actor_id: number;
    entity_type: string;
    entity_id: number;
    details: string;
  }[];
}

describe('SuperAdmin portal, phase 2', () => {
  let ctx: TestContext;
  let superagent: Agent;
  let adminAgent: Agent;
  let hwAgent: Agent;
  let hwId: number;
  let superId: number;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    // Front-desk account (P3: registering patients is a Secretary's job).
    hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local', 'password-123', { subrole: 'secretary' });
    superagent = await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
    adminAgent = await signedIn(ctx, 'admin@test.local', 'password-123');
    hwAgent = await signedIn(ctx, 'hw@test.local', 'password-123');
    superId = (ctx.db.prepare(`SELECT id FROM users WHERE role = 'superadmin'`).get() as { id: number }).id;
  });
  afterEach(() => ctx.cleanup());

  /* ------------------------------------------------------------ facilities */
  describe('facilities', () => {
    async function addFacility(body: Record<string, unknown> = {}) {
      return superagent.post('/api/facilities').send({ name: 'Rural Health Unit 3', code: 'rhu3', address: 'Poblacion', phone: '0917', ...body });
    }

    it('SuperAdmin adds a facility (code upper-cased, audit-logged)', async () => {
      const res = await addFacility();
      expect(res.status).toBe(201);
      expect(res.body.facility).toMatchObject({
        code: 'RHU3', name: 'Rural Health Unit 3', type: 'rhu', address: 'Poblacion', phone: '0917', status: 'active', users: 0, patients: 0,
      });
      const logged = audits(ctx, 'facility.created');
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ actor_id: superId, entity_type: 'facility', entity_id: res.body.facility.id });
    });

    it('validates with zod and rejects duplicate codes', async () => {
      expect((await addFacility({ code: 'R' })).status).toBe(400);
      expect((await addFacility({ code: 'RHU-3' })).status).toBe(400);
      expect((await addFacility({ name: '' })).status).toBe(400);
      expect((await addFacility({ extra: true })).status).toBe(400);
      expect((await addFacility()).status).toBe(201);
      expect((await addFacility({ name: 'Other' })).status).toBe(409);
    });

    it('lists every facility with counts for the SuperAdmin; the public list shows active ones only', async () => {
      const a = (await addFacility()).body.facility;
      const b = (await addFacility({ code: 'BHS1', name: 'Barangay Station', type: 'bhs' })).body.facility;
      await superagent.patch(`/api/users/${hwId}`).send({ facilityCode: 'RHU3' });
      await hwAgent.post('/api/patients').send({ fullName: 'Count Me', dob: '1950-01-01', gender: 'male' });
      await superagent.patch(`/api/facilities/${b.id}`).send({ status: 'inactive' });

      const full = await superagent.get('/api/facilities');
      expect(full.status).toBe(200);
      const rhu3 = full.body.facilities.find((f: { id: number }) => f.id === a.id);
      expect(rhu3).toMatchObject({ users: 1, activeUsers: 1, patients: 1, status: 'active' });
      expect(full.body.facilities.find((f: { id: number }) => f.id === b.id).status).toBe('inactive');

      const pub = await request(ctx.app).get('/api/facilities');
      expect(pub.status).toBe(200);
      expect(pub.body.facilities).toEqual([{ code: 'RHU3', name: 'Rural Health Unit 3', type: 'rhu' }]);
      // Admins see the public shape too (no counts, no inactive facilities).
      expect((await adminAgent.get('/api/facilities')).body.facilities[0]).not.toHaveProperty('users');
    });

    it('edits a facility; the code freezes once staff belong to it; deactivation needs no active staff', async () => {
      const f = (await addFacility()).body.facility;
      const edit = await superagent.patch(`/api/facilities/${f.id}`).send({ name: 'RHU 3 Main', code: 'RHU33', phone: '' });
      expect(edit.status).toBe(200);
      expect(edit.body.facility).toMatchObject({ name: 'RHU 3 Main', code: 'RHU33', phone: null });
      expect(JSON.parse(audits(ctx, 'facility.updated')[0].details).changed).toEqual(['name', 'code', 'phone']);

      await superagent.patch(`/api/users/${hwId}`).send({ facilityCode: 'RHU33' });
      expect((await superagent.patch(`/api/facilities/${f.id}`).send({ code: 'RHU9' })).status).toBe(409);
      const blocked = await superagent.patch(`/api/facilities/${f.id}`).send({ status: 'inactive' });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.message).toContain('1 active staff account');

      await superagent.patch(`/api/users/${hwId}`).send({ facilityCode: null });
      const off = await superagent.patch(`/api/facilities/${f.id}`).send({ status: 'inactive' });
      expect(off.status).toBe(200);
      expect(off.body.facility.status).toBe('inactive');
      expect(JSON.parse(audits(ctx, 'facility.updated').at(-1)!.details)).toMatchObject({ status: 'inactive' });
      // An inactive facility can't take new staff or sign-ups.
      expect((await superagent.patch(`/api/users/${hwId}`).send({ facilityCode: 'RHU33' })).status).toBe(409);
      const created = await superagent.post('/api/users').send({ role: 'admin', email: 'x@test.local', password: 'password-123', fullName: 'X Y', facilityCode: 'RHU33' });
      expect(created.status).toBe(400);
    });

    it('404 for unknown facilities; no-op edits are not logged', async () => {
      expect((await superagent.patch('/api/facilities/9999').send({ name: 'Nope' })).status).toBe(404);
      const f = (await addFacility()).body.facility;
      expect((await superagent.patch(`/api/facilities/${f.id}`).send({ name: f.name })).status).toBe(200);
      expect(audits(ctx, 'facility.updated')).toHaveLength(0);
    });

    it('staff assignment is visible through the users list (facility filter) and audit-logged', async () => {
      await addFacility();
      await superagent.patch(`/api/users/${hwId}`).send({ facilityCode: 'RHU3' });
      const list = await superagent.get('/api/users?scope=staff&facility=RHU3');
      expect(list.body.users.map((u: { id: number }) => u.id)).toEqual([hwId]);
      expect(list.body.users[0].facilityName).toBe('Rural Health Unit 3');
      expect(JSON.parse(audits(ctx, 'user.updated').at(-1)!.details)).toEqual({ facility: 'RHU3' });
    });

    it('rejects cross-origin writes (CSRF guard)', async () => {
      const res = await superagent.post('/api/facilities').set('Origin', 'https://evil.example').send({ name: 'Evil', code: 'EVIL' });
      expect(res.status).toBe(403);
      expect(audits(ctx, 'facility.created')).toHaveLength(0);
    });

    it('403 for admin and healthworker writes, 401 signed out', async () => {
      const f = (await addFacility()).body.facility;
      for (const agent of [adminAgent, hwAgent]) {
        expect((await agent.post('/api/facilities').send({ name: 'Nope', code: 'NOPE' })).status).toBe(403);
        expect((await agent.patch(`/api/facilities/${f.id}`).send({ name: 'Nope' })).status).toBe(403);
      }
      expect((await request(ctx.app).post('/api/facilities').send({ name: 'Nope', code: 'NOPE' })).status).toBe(401);
    });
  });

  /* -------------------------------------------------------------- sessions */
  describe('sessions', () => {
    it('lists active sessions on every portal with device, address and last seen', async () => {
      const patientId = await insertActiveUser(ctx.db, 'patient', 'pat@test.local');
      await signedIn(ctx, 'pat@test.local', 'password-123', SAFARI_IPHONE);
      ctx.db.prepare(`UPDATE sessions SET ip = '112.198.10.20' WHERE user_id = ?`).run(patientId);

      const res = await superagent.get('/api/admin/sessions');
      expect(res.status).toBe(200);
      expect(res.body.sessions).toHaveLength(4);
      const mine = res.body.sessions.find((s: { current: boolean }) => s.current);
      expect(mine.user).toMatchObject({ id: superId, role: 'superadmin' });
      expect(mine).toMatchObject({ portal: 'admin', device: 'Chrome · Windows' });
      expect(mine.lastSeenAt).toEqual(expect.any(String));
      const hw = res.body.sessions.find((s: { user: { id: number } }) => s.user.id === hwId);
      expect(hw.portal).toBe('healthworker');
      expect(hw.ip).toEqual(expect.any(String));
      const pat = res.body.sessions.find((s: { user: { id: number } }) => s.user.id === patientId);
      expect(pat).toMatchObject({ portal: 'patient', device: 'Safari · iPhone', ip: '112.198.x.x' });
      expect(res.body.sessions.every((s: Record<string, unknown>) => !('jti' in s))).toBe(true);
    });

    it('last seen is refreshed at most once a minute', async () => {
      const id = (ctx.db.prepare(`SELECT id FROM sessions WHERE user_id = ?`).get(hwId) as { id: number }).id;
      const old = new Date(Date.now() - 5 * 60_000).toISOString();
      ctx.db.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`).run(old, id);
      await hwAgent.get('/api/auth/me');
      const refreshed = (ctx.db.prepare(`SELECT last_seen_at FROM sessions WHERE id = ?`).get(id) as { last_seen_at: string }).last_seen_at;
      expect(Date.parse(refreshed)).toBeGreaterThan(Date.parse(old));
      await hwAgent.get('/api/auth/me');
      const again = (ctx.db.prepare(`SELECT last_seen_at FROM sessions WHERE id = ?`).get(id) as { last_seen_at: string }).last_seen_at;
      expect(again).toBe(refreshed);
    });

    it('ends one session: the user is signed out, the entry is audit-logged', async () => {
      const list = (await superagent.get('/api/admin/sessions')).body.sessions;
      const hw = list.find((s: { user: { id: number } }) => s.user.id === hwId);
      const res = await superagent.delete(`/api/admin/sessions/${hw.id}`);
      expect(res.status).toBe(200);
      expect((await hwAgent.get('/api/auth/me')).status).toBe(401);
      expect((await adminAgent.get('/api/auth/me')).status).toBe(200);
      const logged = audits(ctx, 'session.revoked');
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ actor_id: superId, entity_type: 'user', entity_id: hwId });
      // Already ended → 404.
      expect((await superagent.delete(`/api/admin/sessions/${hw.id}`)).status).toBe(404);
    });

    it("refuses to end the caller's own session; 404 for unknown ids", async () => {
      const list = (await superagent.get('/api/admin/sessions')).body.sessions;
      const mine = list.find((s: { current: boolean }) => s.current);
      expect((await superagent.delete(`/api/admin/sessions/${mine.id}`)).status).toBe(409);
      expect((await superagent.delete('/api/admin/sessions/99999')).status).toBe(404);
      expect((await superagent.delete('/api/admin/sessions/abc')).status).toBe(404);
    });

    it('ends every session except the caller’s', async () => {
      const second = await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
      const res = await superagent.post('/api/admin/sessions/revoke-others').send({});
      expect(res.status).toBe(200);
      expect(res.body.revoked).toBe(3); // admin, healthworker, the other superadmin login
      expect((await superagent.get('/api/auth/me')).status).toBe(200);
      for (const agent of [adminAgent, hwAgent, second]) expect((await agent.get('/api/auth/me')).status).toBe(401);
      expect(JSON.parse(audits(ctx, 'sessions.revoked_others')[0].details)).toEqual({ count: 3 });
      expect((await superagent.get('/api/admin/sessions')).body.sessions).toHaveLength(1);
      // zod: no body fields accepted.
      expect((await superagent.post('/api/admin/sessions/revoke-others').send({ all: true })).status).toBe(400);
    });

    it('ending a session drops its live socket and blocks reconnecting', async () => {
      attachSocket(ctx.server, ctx.db, ctx.config);
      const cookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
      const connect = () =>
        new Promise<Socket>((resolve, reject) => {
          const s = ioc(`http://127.0.0.1:${ctx.port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
          s.on('connect', () => resolve(s));
          s.on('connect_error', reject);
        });
      const socket = await connect();
      const dropped = new Promise<void>((resolve) => socket.on('disconnect', () => resolve()));
      const list = (await superagent.get('/api/admin/sessions')).body.sessions as { id: number; user: { id: number }; signedInAt: string }[];
      const latest = list.filter((s) => s.user.id === hwId).sort((a, b) => b.id - a.id)[0];
      await superagent.delete(`/api/admin/sessions/${latest.id}`);
      await dropped;
      await expect(connect()).rejects.toThrow('unauthorized');
    });

    it('rejects cross-origin revocation (CSRF guard)', async () => {
      const list = (await superagent.get('/api/admin/sessions')).body.sessions;
      const hw = list.find((s: { user: { id: number } }) => s.user.id === hwId);
      expect((await superagent.delete(`/api/admin/sessions/${hw.id}`).set('Origin', 'https://evil.example')).status).toBe(403);
      expect((await hwAgent.get('/api/auth/me')).status).toBe(200);
    });

    it('403 for admin and healthworker, 401 signed out', async () => {
      for (const agent of [adminAgent, hwAgent]) {
        expect((await agent.get('/api/admin/sessions')).status).toBe(403);
        expect((await agent.delete('/api/admin/sessions/1')).status).toBe(403);
        expect((await agent.post('/api/admin/sessions/revoke-others').send({})).status).toBe(403);
      }
      expect((await request(ctx.app).get('/api/admin/sessions')).status).toBe(401);
      expect(audits(ctx, 'sessions.revoked_others')).toHaveLength(0);
    });

    it('describes common devices', () => {
      expect(describeDevice(CHROME_WIN)).toBe('Chrome · Windows');
      expect(describeDevice(SAFARI_IPHONE)).toBe('Safari · iPhone');
      expect(describeDevice('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/120 Chrome/120 Safari/537.36')).toBe('PeekSee kiosk · Raspberry Pi');
      expect(describeDevice('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 Edg/130')).toBe('Edge · Windows');
      expect(describeDevice(null)).toBe('Unknown device');
    });
  });

  /* ---------------------------------------------------------- activity logs */
  describe('activity logs filters', () => {
    beforeEach(async () => {
      // Keep the health worker signed in (the 403 check below needs the session).
      await superagent.post(`/api/users/${hwId}/reset-password`).send({ forceChange: false, signOutAll: false });
      await adminAgent.post('/api/patients').send({ fullName: 'Logged Patient', dob: '1950-01-01', gender: 'female' });
    });

    it('filters by action category, user, role and date; rows carry plain-language text', async () => {
      const reset = await superagent.get('/api/audit-logs?action=password_reset');
      expect(reset.status).toBe(200);
      expect(reset.body.logs.map((l: { action: string }) => l.action)).toEqual(['user.password_reset']);
      expect(reset.body.logs[0].text).toEqual({ action: 'Reset password', target: 'hw' });
      expect(reset.body.logs[0].actorRole).toBe('superadmin');

      const byAdmin = await superagent.get('/api/audit-logs?role=admin');
      expect(byAdmin.body.logs.length).toBeGreaterThan(0);
      expect(byAdmin.body.logs.every((l: { actorRole: string }) => l.actorRole === 'admin')).toBe(true);
      const registered = byAdmin.body.logs.find((l: { action: string }) => l.action === 'patient.created');
      expect(registered.text.action).toBe('Registered patient');
      expect(registered.text.target).toMatch(/^PK01-P\d{4}$/);

      const byUser = await superagent.get('/api/audit-logs?user=Test%20admin');
      expect(byUser.body.logs.length).toBeGreaterThan(0);
      expect(byUser.body.logs.every((l: { actor: string }) => l.actor === 'Test admin')).toBe(true);

      const logins = await superagent.get('/api/audit-logs?action=auth');
      expect(logins.body.logs.every((l: { action: string }) => l.action.startsWith('auth.'))).toBe(true);
      expect(logins.body.logs[0].text).toEqual({ action: 'Logged in', target: null });

      // from/to are clinic calendar dates (CLINIC_TIMEZONE), not the machine's local date.
      const today = clinicDate(ctx.config.CLINIC_TIMEZONE);
      expect((await superagent.get(`/api/audit-logs?from=${today}&to=${today}`)).body.total).toBeGreaterThan(0);
      expect((await superagent.get('/api/audit-logs?from=2000-01-01&to=2000-01-02')).body.total).toBe(0);
    });

    it('validates filter values', async () => {
      expect((await superagent.get('/api/audit-logs?action=everything')).status).toBe(400);
      expect((await superagent.get('/api/audit-logs?from=yesterday')).status).toBe(400);
      expect((await superagent.get('/api/audit-logs?role=root')).status).toBe(400);
    });

    it('CSV export honours the filters and records them in the audit entry', async () => {
      const res = await superagent.get('/api/audit-logs/export.csv?action=password_reset&role=superadmin');
      expect(res.status).toBe(200);
      const lines = res.text.trim().split('\r\n');
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain('user.password_reset');
      const exported = audits(ctx, 'audit.exported').at(-1)!;
      expect(JSON.parse(exported.details)).toMatchObject({ rows: 1, action: 'password_reset', role: 'superadmin' });
    });

    it('stays read-only and closed to health workers', async () => {
      expect((await hwAgent.get('/api/audit-logs')).status).toBe(403);
      expect((await hwAgent.get('/api/audit-logs/export.csv')).status).toBe(403);
      expect((await superagent.delete('/api/audit-logs/1')).status).toBe(404);
      expect((await superagent.patch('/api/audit-logs/1').send({})).status).toBe(404);
    });
  });
});
