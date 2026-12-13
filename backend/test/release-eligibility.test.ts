import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { createTestContext, insertActiveUser, loginCookie, type TestContext, loginPath, deskAgent } from './helpers.js';
import { setJsonSetting } from '../src/services/systemSettings.js';
import type { Classification } from '../src/services/inferenceService.js';

/**
 * Audit CR2: POST /api/screenings/:id/release (the only release entry point,
 * used by the Screening Result page and the Patient Reports modal) refuses a
 * screening unless every screened eye has a CURRENT AI result
 * (services/currentResults.ts). A refused release has no side effects.
 */
describe('release eligibility', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let patient: ReturnType<typeof request.agent>;
  let patientId: string;
  let ptUserId: number;
  let script: { classification: Classification; confidence: number }[];
  /** When set, the next inference waits for this promise (concurrency tests). */
  let gate: Promise<void> | null;

  beforeEach(async () => {
    ctx = await createTestContext();
    attachSocket(ctx.server, ctx.db, ctx.config);
    script = [];
    gate = null;
    const original = ctx.inference.infer.bind(ctx.inference);
    ctx.inference.infer = async (opts) => {
      if (gate) await gate;
      const result = await original(opts);
      const next = script.shift();
      return next ? { ...result, ...next } : result;
    };
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    ptUserId = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`).run(ptUserId);
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    patientId = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Release Gate', dob: '1955-06-07', gender: 'female' })).body.patient.id;
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptUserId, patientId);
    patient = request.agent(ctx.app);
    await patient.post('/api/auth/patient/login').send({ email: 'pt@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  const start = async (laterality: 'od' | 'os' | 'unspecified') =>
    (await hw.post('/api/screenings').send({ patientId, laterality })).body.screening.id as number;
  const capture = async (id: number, eye: 'od' | 'os') =>
    expect((await hw.post(`/api/screenings/${id}/capture`).send({ eye })).status).toBe(201);
  const analyze = async (id: number, eye: 'od' | 'os', classification: Classification = 'normal') => {
    script.push({ classification, confidence: 0.8 });
    expect((await hw.post(`/api/screenings/${id}/analyze`).send({ eye })).status).toBe(201);
  };
  const finish = async (id: number) => expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
  const release = (id: number) => hw.post(`/api/screenings/${id}/release`);
  const row = (id: number) =>
    ctx.db.prepare(`SELECT status, reviewed_by, reviewed_at FROM screenings WHERE id = ?`).get(id) as {
      status: string;
      reviewed_by: number | null;
      reviewed_at: string | null;
    };
  const count = (sql: string, ...args: unknown[]) => (ctx.db.prepare(sql).get(...args) as { n: number }).n;

  /** The refusal shape every caller (both screens) relies on, plus "nothing changed". */
  async function expectRefused(id: number, issues: Record<string, string>) {
    const res = await release(id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RELEASE_NOT_ELIGIBLE');
    expect(res.body.error.message).toMatch(/^Release is unavailable: /);
    const reported = Object.fromEntries(
      (res.body.error.details.eyes as { eye: string; issue: string | null }[]).filter((e) => e.issue).map((e) => [e.eye, e.issue]),
    );
    expect(reported).toEqual(issues);
    // Same answer on the detail the screens read before offering Release.
    const detail = (await hw.get(`/api/screenings/${id}`)).body;
    expect(detail.releaseEligibility).toMatchObject({ eligible: false, code: 'RELEASE_NOT_ELIGIBLE', message: res.body.error.message });
    // No side effects.
    expect(row(id)).toEqual({ status: 'pending_review', reviewed_by: null, reviewed_at: null });
    expect(count(`SELECT count(*) AS n FROM audit_logs WHERE action = 'screening.released' AND entity_id = ?`, id)).toBe(0);
    expect((await patient.get(`/api/screenings/${id}`)).status).toBe(403);
    return res;
  }

  async function expectReleased(id: number, classification: string) {
    const detail = (await hw.get(`/api/screenings/${id}`)).body;
    expect(detail.releaseEligibility).toMatchObject({ eligible: true, code: null, message: null });
    const res = await release(id);
    expect(res.status).toBe(200);
    expect(res.body.screening.status).toBe('released');
    expect(res.body.screening.classification).toBe(classification);
    expect(count(`SELECT count(*) AS n FROM audit_logs WHERE action = 'screening.released' AND entity_id = ?`, id)).toBe(1);
    const pt = await patient.get(`/api/screenings/${id}`);
    expect(pt.status).toBe(200);
    expect(pt.body.screening.classification).toBe(classification);
    // The eligibility block is staff-only.
    expect(pt.body.releaseEligibility).toBeUndefined();
  }

  it('no AI runs: refused', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await finish(id);
    await expectRefused(id, { od: 'not_analyzed' });
  });

  it('nothing captured at all: refused', async () => {
    const id = await start('unspecified');
    await finish(id);
    const res = await expectRefused(id, {});
    expect(res.body.error.message).toMatch(/no eye was captured/);
  });

  it('chosen eye never captured: refused', async () => {
    const id = await start('od');
    await finish(id);
    await expectRefused(id, { od: 'not_captured' });
  });

  it('retake without re-analysis (only superseded runs): refused', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'referral');
    await capture(id, 'od'); // retake
    await finish(id);
    const res = await expectRefused(id, { od: 'superseded' });
    expect(res.body.error.message).toMatch(/retaken/);
    // History kept.
    expect(count(`SELECT count(*) AS n FROM ai_results WHERE screening_id = ?`, id)).toBe(1);
  });

  it('retake then re-analysis: released with the new result', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'referral');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal');
    await finish(id);
    await expectReleased(id, 'normal');
  });

  it.each(['normal', 'referral', 'inconclusive'] as const)('valid current %s result: released', async (classification) => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', classification);
    await finish(id);
    await expectReleased(id, classification);
  });

  it('two eyes: every captured eye needs a current result', async () => {
    const id = await start('unspecified');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal');
    await capture(id, 'os'); // captured, never analyzed
    await finish(id);
    await expectRefused(id, { os: 'not_analyzed' });
  });

  it('two eyes, both analyzed: released (most severe wins)', async () => {
    const id = await start('unspecified');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal');
    await capture(id, 'os');
    await analyze(id, 'os', 'referral');
    await finish(id);
    await expectReleased(id, 'referral');
  });

  it('chosen eye OD but only OS screened: OD still required', async () => {
    const id = await start('od');
    await capture(id, 'os');
    await analyze(id, 'os', 'normal');
    await finish(id);
    await expectRefused(id, { od: 'not_captured' });
  });

  it('only staff may release; patients and signed-out callers are refused', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od');
    await finish(id);
    expect((await patient.post(`/api/screenings/${id}/release`)).status).toBe(403);
    expect((await request(ctx.app).post(`/api/screenings/${id}/release`)).status).toBe(401);
    expect(row(id).status).toBe('pending_review');
  });

  it('refused release: no patient notification, no report, no auto-print', async () => {
    setJsonSetting(ctx.db, 'portal_settings', { autoPrintAfterRelease: true });
    const id = await start('od');
    await capture(id, 'od');
    await finish(id);
    const socket: Socket = await new Promise((resolve, reject) => {
      void loginCookie(ctx.app, 'pt@test.local', 'password-123').then((cookie) => {
        const s = ioc(`http://127.0.0.1:${ctx.port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
      });
    });
    const events: unknown[] = [];
    socket.on('screening:released', (e: unknown) => events.push(e));
    await expectRefused(id, { od: 'not_analyzed' });
    await new Promise((r) => setTimeout(r, 200));
    expect(events).toEqual([]);
    expect(count(`SELECT count(*) AS n FROM reports WHERE screening_id = ?`, id)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM print_jobs`)).toBe(0);
    socket.close();
  });

  it('eligibility is read from the current database state at release time', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od');
    await finish(id);
    expect((await hw.get(`/api/screenings/${id}`)).body.releaseEligibility.eligible).toBe(true);
    // A retake committed just before the release (e.g. another tab) replaces the analyzed capture.
    ctx.db
      .prepare(`INSERT INTO screening_images (screening_id, eye, image_path, shot_index, capture_group, capture_source) VALUES (?, 'od', '/x.png', 0, 'newer-group', 'mock')`)
      .run(id);
    await expectRefused(id, { od: 'superseded' });
  });

  it('an analysis still running when the session is released cannot change it afterwards', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal');
    // Second analysis starts, then waits inside inference.
    let open!: () => void;
    gate = new Promise<void>((r) => (open = r));
    script.push({ classification: 'referral', confidence: 0.99 });
    const pending = hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' }).then((r) => r);
    await new Promise((r) => setTimeout(r, 100));
    await finish(id);
    expect((await release(id)).status).toBe(200);
    open();
    const late = await pending;
    expect(late.status).toBe(409);
    // The released screening keeps its status, its result and its single AI run.
    expect(row(id).status).toBe('released');
    expect(count(`SELECT count(*) AS n FROM ai_results WHERE screening_id = ?`, id)).toBe(1);
    expect((await patient.get(`/api/screenings/${id}`)).body.screening.classification).toBe('normal');
  });

  it('a second release is refused as already released', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od');
    await finish(id);
    expect((await release(id)).status).toBe(200);
    const again = await release(id);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('Results have already been released');
    expect(count(`SELECT count(*) AS n FROM audit_logs WHERE action = 'screening.released' AND entity_id = ?`, id)).toBe(1);
  });
});
