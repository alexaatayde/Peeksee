import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath, deskAgent } from './helpers.js';
import { buildReportContext } from '../src/services/reportService.js';
import { aggregateResult, type AiResultRecord } from '../src/services/currentResults.js';
import type { Classification } from '../src/services/inferenceService.js';

/**
 * Audit CR1: every result display uses the CURRENT AI result per eye (the
 * latest run on the eye's current capture group). Runs superseded by a
 * retake or a re-analysis stay in ai_results (audit) but never drive the
 * screening classification shown to staff, the patient or the PDF.
 */
describe('current AI result per eye', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let patient: ReturnType<typeof request.agent>;
  let patientId: string;
  /** Classifications the next analyses return, in order (mock provider otherwise). */
  let script: { classification: Classification; confidence: number }[];

  beforeEach(async () => {
    ctx = await createTestContext();
    script = [];
    const original = ctx.inference.infer.bind(ctx.inference);
    ctx.inference.infer = async (opts) => {
      const result = await original(opts);
      const next = script.shift();
      return next ? { ...result, ...next } : result;
    };

    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    const ptUserId = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    ctx.db.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`).run(ptUserId);

    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    const created = await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Current Result', dob: '1951-02-03', gender: 'male' });
    patientId = created.body.patient.id;
    // Linked in person, so the patient may read released results.
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptUserId, patientId);

    patient = request.agent(ctx.app);
    expect((await patient.post('/api/auth/patient/login').send({ email: 'pt@test.local', password: 'password-123' })).status).toBe(200);
  });
  afterEach(() => ctx.cleanup());

  async function start(laterality: 'od' | 'os' | 'unspecified' = 'unspecified'): Promise<number> {
    const res = await hw.post('/api/screenings').send({ patientId, laterality });
    expect(res.status).toBe(201);
    return res.body.screening.id as number;
  }
  async function capture(id: number, eye: 'od' | 'os') {
    expect((await hw.post(`/api/screenings/${id}/capture`).send({ eye })).status).toBe(201);
  }
  async function analyze(id: number, eye: 'od' | 'os', classification: Classification, confidence: number) {
    script.push({ classification, confidence });
    const res = await hw.post(`/api/screenings/${id}/analyze`).send({ eye });
    expect(res.status).toBe(201);
    return res.body as { result: { id: number }; screening: { classification: string | null; confidence: number | null } };
  }
  async function finishAndRelease(id: number) {
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(200);
  }
  const staffDetail = async (id: number) => (await hw.get(`/api/screenings/${id}`)).body;
  const storedClass = (id: number) =>
    ctx.db.prepare(`SELECT classification, confidence FROM screenings WHERE id = ?`).get(id) as {
      classification: string | null;
      confidence: number | null;
    };
  const historyCount = (id: number) =>
    (ctx.db.prepare(`SELECT count(*) AS n FROM ai_results WHERE screening_id = ?`).get(id) as { n: number }).n;

  /** Staff detail, patient detail, patient lists, Reports list and the report context all agree. */
  async function expectConsistent(id: number, classification: string | null, confidence: number | null) {
    const staff = await staffDetail(id);
    expect(staff.screening.classification).toBe(classification);
    expect(staff.screening.confidence).toBe(confidence);

    const pt = await patient.get(`/api/screenings/${id}`);
    expect(pt.status).toBe(200);
    expect(pt.body.screening.classification).toBe(classification);
    expect(pt.body.screening.confidence).toBe(confidence);

    for (const url of [`/api/patients/${patientId}/screenings`, `/api/patients/${patientId}`]) {
      for (const agent of [patient, hw]) {
        const row = (await agent.get(url)).body.screenings.find((s: { id: number }) => s.id === id);
        expect(row.classification, url).toBe(classification);
      }
    }
    const listed = (await hw.get('/api/screenings')).body.screenings.find((s: { id: number }) => s.id === id);
    expect(listed.classification).toBe(classification);

    // The PDF's per-eye results are exactly the rows flagged current.
    const report = buildReportContext(ctx.db, ctx.config, id, 'provider_chart');
    for (const eye of ['od', 'os'] as const) {
      const flagged = (staff.aiResults as { id: number; eye: string; current: boolean }[]).find((r) => r.eye === eye && r.current);
      expect(report.eyes[eye].result?.id ?? null, eye).toBe(flagged?.id ?? null);
    }
  }

  it('a retake supersedes the earlier result; history is kept', async () => {
    const id = await start('od');
    await capture(id, 'od');
    const first = await analyze(id, 'od', 'referral', 0.91);
    expect(first.screening.classification).toBe('referral');

    await capture(id, 'od'); // retake
    // Until the new capture is analyzed there is no current result at all.
    expect(storedClass(id)).toEqual({ classification: null, confidence: null });
    expect((await staffDetail(id)).screening.classification).toBeNull();

    const second = await analyze(id, 'od', 'normal', 0.83);
    expect(second.screening.classification).toBe('normal');
    expect(storedClass(id)).toEqual({ classification: 'normal', confidence: 0.83 });

    const detail = await staffDetail(id);
    expect(historyCount(id)).toBe(2); // superseded run kept for audit
    expect(detail.aiResults).toHaveLength(2);
    const current = detail.aiResults.filter((r: { current: boolean }) => r.current);
    expect(current.map((r: { id: number }) => r.id)).toEqual([second.result.id]);

    await finishAndRelease(id);
    await expectConsistent(id, 'normal', 0.83);
  });

  it('re-analyzing the same capture: the latest run wins', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal', 0.8);
    await analyze(id, 'od', 'referral', 0.88);
    await finishAndRelease(id);
    await expectConsistent(id, 'referral', 0.88);
  });

  it('two eyes: the most severe current eye drives the screening, with that eye’s confidence', async () => {
    const id = await start('unspecified');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal', 0.95);
    await capture(id, 'os');
    await analyze(id, 'os', 'referral', 0.81);
    expect(storedClass(id)).toEqual({ classification: 'referral', confidence: 0.81 });

    // Retake OS and it comes back normal: OD's normal and OS's new normal remain.
    await capture(id, 'os');
    expect(storedClass(id)).toEqual({ classification: 'normal', confidence: 0.95 });
    await analyze(id, 'os', 'normal', 0.86);
    await finishAndRelease(id);
    // Tie on severity → the newer row (OS) supplies the confidence.
    await expectConsistent(id, 'normal', 0.86);
    expect(historyCount(id)).toBe(3);
  });

  it('inconclusive ranks above normal and below referral', async () => {
    const id = await start('unspecified');
    await capture(id, 'od');
    await analyze(id, 'od', 'inconclusive', 0.6);
    await capture(id, 'os');
    await analyze(id, 'os', 'normal', 0.9);
    await finishAndRelease(id);
    await expectConsistent(id, 'inconclusive', 0.6);
  });

  it('no analysis: no result anywhere (staff, patient, lists, report)', async () => {
    const id = await start('od');
    await capture(id, 'od');
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    // CR2 now refuses this release; screenings released before that fix exist, so simulate one.
    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(409);
    ctx.db.prepare(`UPDATE screenings SET status = 'released' WHERE id = ?`).run(id);
    await expectConsistent(id, null, null);
  });

  it('rows written before this fix: a stale stored aggregate is corrected on read', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal', 0.84);
    // Simulate the old bug's stored value without touching ai_results.
    ctx.db.prepare(`UPDATE screenings SET classification = 'referral', confidence = 0.99 WHERE id = ?`).run(id);
    await finishAndRelease(id);
    await expectConsistent(id, 'normal', 0.84);
  });

  it('legacy results without a capture group count only if recorded after the current capture', async () => {
    const id = await start('od');
    await capture(id, 'od');
    const insert = (createdAt: string, classification: Classification) =>
      Number(
        ctx.db
          .prepare(
            `INSERT INTO ai_results (screening_id, eye, classification, confidence, inference_time_ms, model_version, provider, created_at)
             VALUES (?, 'od', ?, 0.7, 10, 'mock-1.0.0', 'mock', ?)`,
          )
          .run(id, classification, createdAt).lastInsertRowid,
      );
    insert('2000-01-01 00:00:00', 'referral'); // before the capture: superseded
    let detail = await staffDetail(id);
    expect(detail.screening.classification).toBeNull();
    const after = insert('2999-01-01 00:00:00', 'normal');
    detail = await staffDetail(id);
    expect(detail.screening.classification).toBe('normal');
    expect(detail.aiResults.find((r: { current: boolean }) => r.current).id).toBe(after);
  });

  it('release permissions are unchanged: an unreleased screening still hides its result from the patient', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'referral', 0.9);
    await hw.post(`/api/screenings/${id}/finish`);
    expect((await patient.get(`/api/screenings/${id}`)).status).toBe(403);
    const row = (await patient.get(`/api/patients/${patientId}/screenings`)).body.screenings[0];
    expect(row.classification).toBeNull();
    expect(row.confidence).toBeNull();
  });
});

describe('aggregateResult', () => {
  const row = (id: number, eye: 'od' | 'os', classification: Classification, confidence: number) =>
    ({ id, screening_id: 1, eye, classification, confidence, capture_group: 'g', created_at: '' }) as AiResultRecord;

  it('is null with no current result', () => {
    expect(aggregateResult({ od: null, os: null })).toEqual({ classification: null, confidence: null });
  });
  it('takes the most severe eye and its own confidence', () => {
    expect(aggregateResult({ od: row(1, 'od', 'referral', 0.7), os: row(2, 'os', 'normal', 0.99) })).toEqual({
      classification: 'referral',
      confidence: 0.7,
    });
  });
  it('breaks severity ties with the newer row', () => {
    expect(aggregateResult({ od: row(5, 'od', 'normal', 0.9), os: row(3, 'os', 'normal', 0.8) }).confidence).toBe(0.9);
  });
});
