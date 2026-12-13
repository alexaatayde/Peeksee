import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, loginPath, type TestContext, deskAgent } from './helpers.js';

/**
 * Audit M6: GET /api/audit-logs/mine — a Health Worker's own recorded
 * actions, newest first, with categories, clinic-day date filters (M4),
 * pagination, and nothing that belongs to anyone else or is sensitive.
 */

describe('My Activity (GET /api/audit-logs/mine)', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let hwId: number;
  let otherId: number;

  beforeEach(async () => {
    ctx = await createTestContext();
    hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    otherId = await insertActiveUser(ctx.db, 'healthworker', 'other@test.local');
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    await insertActiveUser(ctx.db, 'patient', 'pat@test.local');
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' }).expect(200);
  });
  afterEach(() => {
    vi.useRealTimers();
    ctx.cleanup();
  });

  const agentFor = async (email: string) => {
    const a = request.agent(ctx.app);
    await a.post(loginPath(email)).send({ email, password: 'password-123' }).expect(200);
    return a;
  };
  /** Fixture audit rows (fresh in-memory database; audit_logs is append-only). */
  const log = (actorId: number | null, action: string, createdAt: string, extra: { entityType?: string; entityId?: number; details?: unknown } = {}) =>
    ctx.db
      .prepare(`INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(actorId, action, extra.entityType ?? null, extra.entityId ?? null, extra.details ? JSON.stringify(extra.details) : null, createdAt);
  const mine = async (q = '') => {
    const res = await hw.get(`/api/audit-logs/mine${q ? `?${q}` : ''}`);
    expect(res.status).toBe(200);
    return res.body as {
      activities: { id: number; action: string; label: string; text: { action: string; target: string | null }; category: string; outcome: string | null; patient: { id: string; code: string } | null; createdAt: string }[];
      total: number;
      page: number;
      pageSize: number;
      categories: { key: string; label: string }[];
    };
  };

  it("returns the worker's real recorded actions, newest first, with descriptions and categories", async () => {
    // Real actions through the API. P3: the front desk registers the patient;
    // the Doctor / Specialist (this worker) starts and cancels a screening.
    const created = await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Ana Cruz', dob: '1950-01-01', gender: 'female' }).expect(201);
    const sid = (await hw.post('/api/screenings').send({ patientId: created.body.patient.id, laterality: 'od' }).expect(201)).body.screening.id;
    await hw.post(`/api/screenings/${sid}/cancel`).expect(200);

    const body = await mine();
    const actions = body.activities.map((a) => a.action);
    expect(actions.slice(0, 2)).toEqual(['screening.cancelled', 'screening.started']);
    // The Secretary's registration is theirs, not this worker's.
    expect(actions).not.toContain('patient.created');
    expect(actions).toContain('auth.login');
    const started = body.activities[1];
    expect(started).toMatchObject({ category: 'screenings', label: 'Diagnostic Eye Scan', text: { action: 'Started screening' } });
    expect(started.patient).toEqual({ id: created.body.patient.id, code: created.body.patient.patient_code });
    expect(body.activities.find((a) => a.action === 'auth.login')).toMatchObject({ category: 'sign_in', text: { action: 'Logged in' } });
    expect(body.categories.map((c) => c.key)).toContain('consent');
  });

  it("never includes other workers', admins' or system entries", async () => {
    log(otherId, 'patient.created', '2026-11-16 01:00:00');
    log(null, 'auth.login_failed', '2026-11-16 01:00:00', { details: { email: 'hw@test.local' } });
    const admin = await agentFor('admin@test.local');
    await admin.post('/api/patients').send({ fullName: 'By Admin', dob: '1950-01-01', gender: 'male' }).expect(201);

    const body = await mine();
    expect(body.activities.every((a) => a.action === 'auth.login')).toBe(true); // only my own sign-in
    expect(body.total).toBe(1);
    const mineIds = (ctx.db.prepare(`SELECT id FROM audit_logs WHERE actor_id = ?`).all(hwId) as { id: number }[]).map((r) => r.id);
    for (const a of body.activities) expect(mineIds).toContain(a.id);
  });

  it('accepts no user / actor / role parameter (no way to ask for someone else)', async () => {
    for (const q of [`user=other@test.local`, `actorId=${otherId}`, `role=admin`, `sort=action`]) {
      expect((await hw.get(`/api/audit-logs/mine?${q}`)).status).toBe(400);
    }
  });

  it('is for Health Workers on the Health Worker portal only; the system-wide log stays Admin+', async () => {
    expect((await request(ctx.app).get('/api/audit-logs/mine')).status).toBe(401);
    for (const email of ['admin@test.local', 'pat@test.local', 'superadmin@test.local']) {
      const a = await (email.startsWith('superadmin')
        ? (async () => {
            const s = request.agent(ctx.app);
            await s.post(loginPath(email)).send({ email, password: 'superadmin-test-pw' }).expect(200);
            return s;
          })()
        : agentFor(email));
      expect((await a.get('/api/audit-logs/mine')).status).toBe(403);
    }
    // Health Workers still can't read the full Activity Logs.
    expect((await hw.get('/api/audit-logs')).status).toBe(403);
    expect((await hw.get('/api/audit-logs/export.csv')).status).toBe(403);
    // And the admin feed still works for Admins.
    expect((await (await agentFor('admin@test.local')).get('/api/audit-logs')).status).toBe(200);
  });

  it('filters by category, including offline sync, consent and account linking', async () => {
    log(hwId, 'patient.updated_offline', '2026-11-16 02:00:00');
    log(hwId, 'patient.sync_conflict', '2026-11-16 02:01:00');
    log(hwId, 'sync.write_discarded', '2026-11-16 02:02:00');
    log(hwId, 'consent.recorded', '2026-11-16 02:03:00', { details: { type: 'research', decision: 'granted' } });
    log(hwId, 'consent.withdrawn', '2026-11-16 02:04:00', { details: { type: 'research', decision: 'withdrawn' } });
    log(hwId, 'patient.account_linked', '2026-11-16 02:05:00');
    log(hwId, 'report.print_failed', '2026-11-16 02:06:00');
    log(hwId, 'device.camera_test', '2026-11-16 02:07:00');

    const sync = await mine('category=sync');
    expect(sync.activities.map((a) => [a.action, a.outcome])).toEqual([
      ['sync.write_discarded', 'discarded'],
      ['patient.sync_conflict', 'conflict'],
      ['patient.updated_offline', null],
    ]);
    const consent = await mine('category=consent');
    expect(consent.activities.map((a) => a.text.action)).toEqual(['Recorded withdrawal of research consent', 'Recorded research consent']);
    expect((await mine('category=accounts')).activities.map((a) => a.text.action)).toEqual(['Linked online account to patient']);
    expect((await mine('category=results')).activities[0]).toMatchObject({ action: 'report.print_failed', outcome: 'failed' });
    expect((await mine('category=other')).activities.map((a) => a.action)).toEqual(['device.camera_test']);
    expect((await hw.get('/api/audit-logs/mine?category=nope')).status).toBe(400);
  });

  it("date filters follow the clinic's calendar day (Asia/Manila), around midnight", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-17T01:30:00+08:00')); // 01:30 Manila; UTC is still Nov 16
    hw = await agentFor('hw@test.local'); // sign in at the faked time (token lifetime follows the clock)
    log(hwId, 'patient.created', '2026-11-16 15:59:59'); // Nov 16 23:59:59 Manila
    log(hwId, 'patient.updated', '2026-11-16 16:00:00'); // Nov 17 00:00:00 Manila
    log(hwId, 'screening.started', '2026-11-17 15:59:59'); // Nov 17 23:59:59 Manila

    const today = (await mine('range=today')).activities.map((a) => a.action).filter((a) => a !== 'auth.login');
    expect(today).toContain('patient.updated');
    expect(today).toContain('screening.started');
    expect(today).not.toContain('patient.created');
    // (Sign-ins are stamped by SQLite's real clock, so they are left out of these date checks.)
    expect((await mine('from=2026-11-16&to=2026-11-16')).activities.map((a) => a.action).filter((a) => a !== 'auth.login')).toEqual([
      'patient.created',
    ]);
    expect((await mine('from=2026-11-17&to=2026-11-17')).activities.map((a) => a.action).filter((a) => a !== 'auth.login')).toEqual([
      'screening.started',
      'patient.updated',
    ]);
    expect((await hw.get('/api/audit-logs/mine?from=17-11-2026')).status).toBe(400);
  });

  it('paginates newest first with a stable order (mixed timestamp formats, same-second ties)', async () => {
    for (let i = 0; i < 23; i++) log(hwId, 'patient.record_viewed', `2026-11-10 08:00:${String(i).padStart(2, '0')}`);
    log(hwId, 'patient.record_viewed', '2026-11-10T08:00:30.000Z'); // ISO format, newest
    log(hwId, 'patient.record_viewed', '2026-11-10 08:00:30'); // same second, later id
    const p1 = await mine('category=patients&pageSize=10&page=1');
    const p3 = await mine('category=patients&pageSize=10&page=3');
    expect(p1.total).toBe(25);
    expect(p1.activities).toHaveLength(10);
    expect(p3.activities).toHaveLength(5);
    const all = [...p1.activities, ...(await mine('category=patients&pageSize=10&page=2')).activities, ...p3.activities];
    expect(new Set(all.map((a) => a.id)).size).toBe(25); // no duplicates or gaps across pages
    const times = all.map((a) => Date.parse(a.createdAt.includes('T') ? a.createdAt : `${a.createdAt.replace(' ', 'T')}Z`));
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeLessThanOrEqual(times[i - 1]);
    expect(all[0].id).toBeGreaterThan(all[1].id); // same-second tie: higher id first
    expect((await mine('page=99')).activities).toEqual([]);
  });

  it('exposes no raw details, names, emails, tokens or signatures', async () => {
    const created = await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Secret Name', dob: '1950-01-01', gender: 'female', email: 'secret@patient.local' }).expect(201);
    log(hwId, 'patient.updated', '2026-11-16 02:02:00', { entityType: 'patient', entityId: 1, details: { patientId: 1 } });
    log(hwId, 'consent.recorded', '2026-11-16 02:03:00', {
      entityType: 'patient',
      details: { type: 'care', decision: 'granted', signaturePng: 'data:image/png;base64,SIGNATURE', token: 'raw-token-value', patientId: 1 },
    });
    await hw.patch('/api/settings/password').send({ oldPassword: 'password-123', newPassword: 'new-password-456' }).expect(200);

    const res = await hw.get('/api/audit-logs/mine');
    const text = JSON.stringify(res.body);
    for (const secret of ['Secret Name', 'secret@patient.local', 'SIGNATURE', 'raw-token-value', 'password-123', 'new-password-456', 'hw@test.local', 'details']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain(created.body.patient.patient_code); // the display ID is enough to identify the record
    expect(res.body.activities[0]).toMatchObject({ action: 'settings.password_changed', text: { action: 'Changed own password' } });
  });

  it('is read-only: no write methods on My Activity and audit rows stay unchanged', async () => {
    const before = ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number };
    for (const method of ['post', 'patch', 'put', 'delete'] as const) {
      expect([404, 405]).toContain((await hw[method]('/api/audit-logs/mine')).status);
    }
    expect(() => ctx.db.prepare(`DELETE FROM audit_logs WHERE actor_id = ?`).run(hwId)).toThrow();
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n).toBe(before.n);
  });
});
