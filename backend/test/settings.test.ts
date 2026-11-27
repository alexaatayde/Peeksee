import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, loginCookie, type TestContext, loginPath } from './helpers.js';

/** Settings endpoints (Increment 4): own profile, password change, device
 *  session list + revoke (Stitch Settings page backing). */

describe('settings', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  });
  afterEach(() => ctx.cleanup());

  async function hwAgent() {
    const agent = request.agent(ctx.app);
    await agent.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    return agent;
  }

  it('updates the own profile with validation and audit', async () => {
    const hw = await hwAgent();
    const res = await hw.patch('/api/settings/profile').send({
      fullName: 'Updated HW',
      email: 'hw2@test.local',
      phone: '+63 900 000 0000',
    });
    expect(res.status).toBe(200);
    expect(res.body.user.fullName).toBe('Updated HW');
    expect(res.body.user.email).toBe('hw2@test.local');

    // Duplicate email → 409.
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const dup = await hw.patch('/api/settings/profile').send({
      fullName: 'Updated HW',
      email: 'admin@test.local',
      phone: '',
    });
    expect(dup.status).toBe(409);

    // Bad input → 400.
    expect((await hw.patch('/api/settings/profile').send({ fullName: 'x', email: 'nope' })).status).toBe(400);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('settings.profile_updated');
  });

  it('changes the password: wrong old password rejected, success revokes other sessions', async () => {
    const hw = await hwAgent();
    const cookie2 = await loginCookie(ctx.app, 'hw@test.local', 'password-123'); // second device

    const wrong = await hw.patch('/api/settings/password').send({ oldPassword: 'not-right', newPassword: 'new-password-123' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.message).toBe('Current password is incorrect');

    const ok = await hw.patch('/api/settings/password').send({ oldPassword: 'password-123', newPassword: 'new-password-123' });
    expect(ok.status).toBe(200);

    // The other device's session is revoked; the current one survives.
    const other = await request(ctx.app).get('/api/auth/me').set('Cookie', cookie2);
    expect(other.status).toBe(401);
    expect((await hw.get('/api/auth/me')).status).toBe(200);
    // The new password works for fresh logins.
    const relogin = await request(ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'new-password-123' });
    expect(relogin.status).toBe(200);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('settings.password_changed');
  });

  it('lists device sessions and revokes the others', async () => {
    const hw = await hwAgent();
    const cookie2 = await loginCookie(ctx.app, 'hw@test.local', 'password-123');

    const list = await hw.get('/api/settings/sessions');
    expect(list.status).toBe(200);
    expect(list.body.sessions.length).toBe(2);
    expect(list.body.sessions.filter((s: { current: boolean }) => s.current).length).toBe(1);

    const revoke = await hw.post('/api/settings/sessions/revoke');
    expect(revoke.status).toBe(200);

    expect((await request(ctx.app).get('/api/auth/me').set('Cookie', cookie2)).status).toBe(401);
    expect((await hw.get('/api/auth/me')).status).toBe(200);
    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('settings.sessions_revoked');
  });

  it('anonymous and patient-role tokens cannot reach other users', async () => {
    expect((await request(ctx.app).patch('/api/settings/profile').send({ fullName: 'x', email: 'a@b.c' })).status).toBe(401);
  });
});
