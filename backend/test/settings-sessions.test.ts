import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { attachSocket } from '../src/socket.js';
import { parseUserAgent } from '../src/lib/device.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/** Audit M2: Settings → Devices lists only live sessions (with device info)
 *  and signs out other devices, one or all, for the caller's own account. */

const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const SAFARI_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

interface SessionView {
  id: number;
  browser: string | null;
  os: string | null;
  signedInAt: string;
  lastActiveAt: string;
  expiresAt: string;
  current: boolean;
}

describe('Settings → Devices (M2)', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'patient', 'pat@test.local');
    await insertActiveUser(ctx.db, 'patient', 'other@test.local');
  });
  afterEach(() => ctx.cleanup());

  /** Signs in with a given User-Agent (null = no header) and returns the cookie. */
  async function signIn(email: string, ua: string | null): Promise<string> {
    const req = request(ctx.app).post(loginPath(email));
    if (ua !== null) req.set('User-Agent', ua);
    else req.unset('User-Agent');
    const res = await req.send({ email, password: 'password-123' });
    expect(res.status).toBe(200);
    return (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
  }
  const list = async (cookie: string) => {
    const res = await request(ctx.app).get('/api/settings/sessions').set('Cookie', cookie);
    expect(res.status).toBe(200);
    return res.body.sessions as SessionView[];
  };
  const me = (cookie: string) => request(ctx.app).get('/api/auth/me').set('Cookie', cookie);
  const audits = (action: string) =>
    ctx.db.prepare(`SELECT details FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as { details: string | null }[];
  const latestSessionId = (email: string) =>
    (
      ctx.db
        .prepare(`SELECT s.id FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ? ORDER BY s.id DESC LIMIT 1`)
        .get(email) as { id: number }
    ).id;

  it('lists only active sessions: expired and revoked ones are left out', async () => {
    const here = await signIn('pat@test.local', CHROME_WIN);
    await signIn('pat@test.local', SAFARI_IPHONE);
    const expiredId = latestSessionId('pat@test.local');
    await signIn('pat@test.local', SAFARI_IPHONE);
    const revokedId = latestSessionId('pat@test.local');
    await signIn('pat@test.local', CHROME_WIN);
    const liveId = latestSessionId('pat@test.local');

    // Test fixtures: one session past its expiry, one revoked.
    ctx.db.prepare(`UPDATE sessions SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1000).toISOString(), expiredId);
    ctx.db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE id = ?`).run(revokedId);

    const sessions = await list(here);
    const ids = sessions.map((s) => s.id);
    expect(ids).not.toContain(expiredId);
    expect(ids).not.toContain(revokedId);
    expect(ids).toContain(liveId);
    expect(sessions).toHaveLength(2);
    for (const s of sessions) expect(Date.parse(s.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('marks exactly the current session, lists it first, and shows browser / OS', async () => {
    await signIn('pat@test.local', SAFARI_IPHONE);
    const here = await signIn('pat@test.local', CHROME_WIN);
    const sessions = await list(here);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ current: true, browser: 'Chrome', os: 'Windows' });
    expect(sessions[1]).toMatchObject({ current: false, browser: 'Safari', os: 'iPhone' });
    // ISO timestamps (UTC) for the UI.
    expect(sessions[0].signedInAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    expect(sessions[0].lastActiveAt).toMatch(/Z$/);
  });

  it('never exposes the token id (jti), IP address or raw User-Agent', async () => {
    const here = await signIn('pat@test.local', CHROME_WIN);
    const res = await request(ctx.app).get('/api/settings/sessions').set('Cookie', here);
    const jtis = (ctx.db.prepare(`SELECT jti FROM sessions`).all() as { jti: string }[]).map((r) => r.jti);
    const body = JSON.stringify(res.body);
    for (const jti of jtis) expect(body).not.toContain(jti);
    expect(body).not.toContain(here.split('=')[1]);
    expect(body).not.toContain('127.0.0.1');
    expect(body).not.toContain('Mozilla');
    expect(Object.keys(res.body.sessions[0]).sort()).toEqual(
      ['browser', 'current', 'expiresAt', 'id', 'lastActiveAt', 'os', 'signedInAt'].sort(),
    );
  });

  it('handles missing or unrecognised device data and a missing last-seen time', async () => {
    const here = await signIn('pat@test.local', null);
    await signIn('pat@test.local', 'curl/8.4.0');
    const otherId = latestSessionId('pat@test.local');
    ctx.db.prepare(`UPDATE sessions SET last_seen_at = NULL WHERE id = ?`).run(otherId);

    const sessions = await list(here);
    const current = sessions.find((s) => s.current)!;
    expect(current).toMatchObject({ browser: null, os: null });
    const other = sessions.find((s) => s.id === otherId)!;
    expect(other).toMatchObject({ browser: null, os: null });
    // No activity recorded since sign-in: last active falls back to the sign-in time.
    expect(other.lastActiveAt).toBe(other.signedInAt);
  });

  it('signs out one other device: it loses access, this device stays signed in, audited', async () => {
    const here = await signIn('pat@test.local', CHROME_WIN);
    const phone = await signIn('pat@test.local', SAFARI_IPHONE);
    const phoneId = latestSessionId('pat@test.local');

    const res = await request(ctx.app).delete(`/api/settings/sessions/${phoneId}`).set('Cookie', here);
    expect(res.status).toBe(200);
    expect((await me(phone)).status).toBe(401);
    expect((await request(ctx.app).get('/api/patients/me').set('Cookie', phone)).status).toBe(401);
    expect((await me(here)).status).toBe(200);
    // The refreshed list no longer shows it.
    expect((await list(here)).map((s) => s.id)).not.toContain(phoneId);
    expect(JSON.parse(audits('settings.session_revoked')[0].details!)).toEqual({ sessionId: phoneId });
    // A second attempt finds nothing to end.
    expect((await request(ctx.app).delete(`/api/settings/sessions/${phoneId}`).set('Cookie', here)).status).toBe(404);
  });

  it('refuses to end the current session here (that is Log out)', async () => {
    const here = await signIn('pat@test.local', CHROME_WIN);
    const id = latestSessionId('pat@test.local');
    const res = await request(ctx.app).delete(`/api/settings/sessions/${id}`).set('Cookie', here);
    expect(res.status).toBe(409);
    expect((await me(here)).status).toBe(200);
    expect(audits('settings.session_revoked')).toHaveLength(0);
  });

  it("cannot see or end another account's sessions", async () => {
    const mine = await signIn('pat@test.local', CHROME_WIN);
    const theirs = await signIn('other@test.local', SAFARI_IPHONE);
    const theirId = latestSessionId('other@test.local');

    expect((await list(mine)).map((s) => s.id)).not.toContain(theirId);
    const res = await request(ctx.app).delete(`/api/settings/sessions/${theirId}`).set('Cookie', mine);
    expect(res.status).toBe(404);
    expect((await me(theirs)).status).toBe(200);
    // "Sign out other devices" only touches the caller's own sessions.
    expect((await request(ctx.app).post('/api/settings/sessions/revoke').set('Cookie', mine)).status).toBe(200);
    expect((await me(theirs)).status).toBe(200);
    expect(audits('settings.session_revoked')).toHaveLength(0);
  });

  it('rejects bad ids, expired ids, signed-out callers and cross-origin requests', async () => {
    const here = await signIn('pat@test.local', CHROME_WIN);
    await signIn('pat@test.local', SAFARI_IPHONE);
    const otherId = latestSessionId('pat@test.local');
    expect((await request(ctx.app).delete('/api/settings/sessions/abc').set('Cookie', here)).status).toBe(404);
    expect((await request(ctx.app).delete(`/api/settings/sessions/${otherId}`)).status).toBe(401);
    expect((await request(ctx.app).get('/api/settings/sessions')).status).toBe(401);
    expect(
      (await request(ctx.app).delete(`/api/settings/sessions/${otherId}`).set('Cookie', here).set('Origin', 'https://evil.example')).status,
    ).toBe(403);
    ctx.db.prepare(`UPDATE sessions SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1000).toISOString(), otherId);
    expect((await request(ctx.app).delete(`/api/settings/sessions/${otherId}`).set('Cookie', here)).status).toBe(404);
  });

  describe('live connections', () => {
    beforeEach(() => {
      attachSocket(ctx.server, ctx.db, ctx.config);
      // Sockets accept active accounts only; the fixture patients are active.
    });
    const connect = (cookie: string) =>
      new Promise<Socket>((resolve, reject) => {
        const s = ioc(`http://127.0.0.1:${ctx.port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
      });

    it('signing out one device drops its socket and blocks reconnecting; this device stays connected', async () => {
      const here = await signIn('pat@test.local', CHROME_WIN);
      const phone = await signIn('pat@test.local', SAFARI_IPHONE);
      const phoneId = latestSessionId('pat@test.local');
      const hereSocket = await connect(here);
      const phoneSocket = await connect(phone);
      const dropped = new Promise<void>((resolve) => phoneSocket.on('disconnect', () => resolve()));

      await request(ctx.app).delete(`/api/settings/sessions/${phoneId}`).set('Cookie', here).expect(200);
      await dropped;
      await expect(connect(phone)).rejects.toThrow('unauthorized');
      expect(hereSocket.connected).toBe(true);
      hereSocket.close();
    });

    it('"Sign out other devices" drops the other sockets too', async () => {
      const here = await signIn('pat@test.local', CHROME_WIN);
      const phone = await signIn('pat@test.local', SAFARI_IPHONE);
      const hereSocket = await connect(here);
      const phoneSocket = await connect(phone);
      const dropped = new Promise<void>((resolve) => phoneSocket.on('disconnect', () => resolve()));

      await request(ctx.app).post('/api/settings/sessions/revoke').set('Cookie', here).expect(200);
      await dropped;
      expect((await me(phone)).status).toBe(401);
      expect(hereSocket.connected).toBe(true);
      expect((await list(here)).map((s) => s.current)).toEqual([true]);
      hereSocket.close();
    });
  });

  it('parses common user agents and leaves unknown ones empty', () => {
    expect(parseUserAgent(CHROME_WIN)).toEqual({ browser: 'Chrome', os: 'Windows' });
    expect(parseUserAgent(SAFARI_IPHONE)).toEqual({ browser: 'Safari', os: 'iPhone' });
    expect(parseUserAgent(null)).toEqual({ browser: null, os: null });
    expect(parseUserAgent('curl/8.4.0')).toEqual({ browser: null, os: null });
  });
});
