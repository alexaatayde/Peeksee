import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, extractPdfText, insertActiveUser, loginPath, type TestContext, deskAgent } from './helpers.js';
import { buildReportContext } from '../src/services/reportService.js';
import type { Classification } from '../src/services/inferenceService.js';

/**
 * Audit B1: both eyes are screened inside ONE screening session. "Screen
 * other eye" no longer starts a second screening; the wizard switches the
 * eye and keeps using the same screening id. These tests drive that exact
 * sequence through the API the wizard calls (capture / analyze per eye on one
 * id) and check that CR1 (current result per eye) and CR2 (release
 * eligibility) hold, and that staff, patient and report views all show both
 * eyes from the one session.
 */
describe('two eyes in one screening session (B1)', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let patient: ReturnType<typeof request.agent>;
  let patientId: string;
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
    const created = await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Two Eyes', dob: '1950-04-05', gender: 'female' });
    patientId = created.body.patient.id;
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptUserId, patientId);

    patient = request.agent(ctx.app);
    expect((await patient.post('/api/auth/patient/login').send({ email: 'pt@test.local', password: 'password-123' })).status).toBe(200);
  });
  afterEach(() => ctx.cleanup());

  async function start(laterality: 'od' | 'os'): Promise<number> {
    const res = await hw.post('/api/screenings').send({ patientId, laterality });
    expect(res.status).toBe(201);
    return res.body.screening.id as number;
  }
  async function capture(id: number, eye: 'od' | 'os') {
    expect((await hw.post(`/api/screenings/${id}/capture`).send({ eye })).status).toBe(201);
  }
  async function analyze(id: number, eye: 'od' | 'os', classification: Classification, confidence: number): Promise<number> {
    script.push({ classification, confidence });
    const res = await hw.post(`/api/screenings/${id}/analyze`).send({ eye });
    expect(res.status).toBe(201);
    return res.body.result.id as number;
  }
  const screeningCount = () =>
    (
      ctx.db
        .prepare(`SELECT count(*) AS n FROM screenings s JOIN patients p ON p.id = s.patient_id WHERE p.uuid = ?`)
        .get(patientId) as { n: number }
    ).n;
  const statusOf = (id: number) => (ctx.db.prepare(`SELECT status FROM screenings WHERE id = ?`).get(id) as { status: string }).status;
  /** Current result id per eye, as the staff screens read it (aiResults[].current). */
  async function currentIds(id: number): Promise<{ od: number | null; os: number | null }> {
    const detail = (await hw.get(`/api/screenings/${id}`)).body as { aiResults: { id: number; eye: string; current: boolean }[] };
    const pick = (eye: string) => detail.aiResults.find((r) => r.eye === eye && r.current)?.id ?? null;
    return { od: pick('od'), os: pick('os') };
  }
  const historyCount = (id: number) =>
    (ctx.db.prepare(`SELECT count(*) AS n FROM ai_results WHERE screening_id = ?`).get(id) as { n: number }).n;

  /** Staff detail, both patient endpoints, the staff Reports list and the PDF agree on one session with these eyes. */
  async function expectBothEyesEverywhere(id: number, classification: string, eyes: { od: number; os: number }) {
    const staff = (await hw.get(`/api/screenings/${id}`)).body;
    expect(staff.screening.classification).toBe(classification);
    expect(await currentIds(id)).toEqual(eyes);

    const pt = await patient.get(`/api/screenings/${id}`);
    expect(pt.status).toBe(200);
    expect(pt.body.screening.classification).toBe(classification);

    for (const agent of [patient, hw]) {
      const rows = (await agent.get(`/api/patients/${patientId}/screenings`)).body.screenings as { id: number; classification: string }[];
      expect(rows.map((r) => r.id)).toEqual([id]); // one visit, one screening
      expect(rows[0].classification).toBe(classification);
    }
    const listed = (await hw.get('/api/screenings')).body.screenings.filter((s: { patientId: string }) => s.patientId === patientId);
    expect(listed.map((s: { id: number }) => s.id)).toEqual([id]);

    const report = buildReportContext(ctx.db, ctx.config, id, 'provider_chart');
    expect(report.eyes.od.result?.id).toBe(eyes.od);
    expect(report.eyes.os.result?.id).toBe(eyes.os);
    expect(report.eyes.od.captured && report.eyes.os.captured).toBe(true);

    const gen = await hw.post(`/api/screenings/${id}/reports/provider_chart/generate`);
    expect(gen.status).toBe(201);
    const text = extractPdfText(gen.body.report.pdf_path).replace(/\s+/g, '');
    expect(text).toContain('RIGHTEYE');
    expect(text).toContain('LEFTEYE');
    expect((text.match(/ConfidenceScore/g) ?? []).length).toBe(2);
  }

  it('OD then OS in the same session: one screening, both eyes, finished once, released', async () => {
    const id = await start('od');
    await capture(id, 'od');
    const od = await analyze(id, 'od', 'normal', 0.93);
    // "Screen other eye": same id, other eye. No new screening row.
    await capture(id, 'os');
    const os = await analyze(id, 'os', 'referral', 0.84);
    expect(screeningCount()).toBe(1);
    expect(statusOf(id)).toBe('analyzed'); // switching eyes never finishes or releases

    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    expect(statusOf(id)).toBe('pending_review');
    // Finishes exactly once.
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(409);
    // No more captures once finished.
    expect((await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'os' })).status).toBe(409);

    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(200);
    await expectBothEyesEverywhere(id, 'referral', { od, os });
  });

  it('OS then OD in the same session', async () => {
    const id = await start('os');
    await capture(id, 'os');
    const os = await analyze(id, 'os', 'inconclusive', 0.6);
    await capture(id, 'od');
    const od = await analyze(id, 'od', 'normal', 0.9);
    expect(screeningCount()).toBe(1);
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(200);
    await expectBothEyesEverywhere(id, 'inconclusive', { od, os });
  });

  it('single-eye screening still works: one eye, finish, release; the other column stays empty', async () => {
    const id = await start('od');
    await capture(id, 'od');
    const od = await analyze(id, 'od', 'normal', 0.88);
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(200);
    expect(await currentIds(id)).toEqual({ od, os: null });
    const report = buildReportContext(ctx.db, ctx.config, id, 'provider_chart');
    expect(report.eyes.od.result?.id).toBe(od);
    expect(report.eyes.os.captured).toBe(false);
    expect(report.eyes.os.result).toBeNull();
    expect(screeningCount()).toBe(1);
  });

  it('retaking OD clears only OD; OS keeps its result; re-analysis restores release', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'referral', 0.9);
    await capture(id, 'os');
    const os = await analyze(id, 'os', 'normal', 0.8);

    await capture(id, 'od'); // retake
    expect(await currentIds(id)).toEqual({ od: null, os });
    const blocked = (await hw.get(`/api/screenings/${id}`)).body.releaseEligibility;
    expect(blocked.eligible).toBe(false);

    const od = await analyze(id, 'od', 'normal', 0.95);
    expect(await currentIds(id)).toEqual({ od, os });
    expect(historyCount(id)).toBe(3); // the superseded OD run stays for audit
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(200);
  });

  it('retaking OS clears only OS; OD keeps its result', async () => {
    const id = await start('od');
    await capture(id, 'od');
    const od = await analyze(id, 'od', 'normal', 0.9);
    await capture(id, 'os');
    await analyze(id, 'os', 'referral', 0.85);

    await capture(id, 'os'); // retake
    expect(await currentIds(id)).toEqual({ od, os: null });
    const os = await analyze(id, 'os', 'normal', 0.82);
    expect(await currentIds(id)).toEqual({ od, os });
    expect(historyCount(id)).toBe(3);
  });

  it('re-analyzing either eye: the latest run wins for that eye only', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal', 0.9);
    await capture(id, 'os');
    const os1 = await analyze(id, 'os', 'normal', 0.8);

    const od2 = await analyze(id, 'od', 'referral', 0.7);
    expect(await currentIds(id)).toEqual({ od: od2, os: os1 });
    const os2 = await analyze(id, 'os', 'inconclusive', 0.65);
    expect(await currentIds(id)).toEqual({ od: od2, os: os2 });
    expect(historyCount(id)).toBe(4);
    expect((await hw.get(`/api/screenings/${id}`)).body.screening.classification).toBe('referral');
  });

  it('release is refused while the second eye is captured but not analyzed', async () => {
    const id = await start('od');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal', 0.9);
    await capture(id, 'os'); // switched eye, captured, never analyzed
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    const res = await hw.post(`/api/screenings/${id}/release`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RELEASE_NOT_ELIGIBLE');
    const issues = (res.body.error.details.eyes as { eye: string; issue: string | null }[]).filter((e) => e.issue);
    expect(issues).toEqual([expect.objectContaining({ eye: 'os', issue: 'not_analyzed' })]);
    expect(statusOf(id)).toBe('pending_review');
  });

  it('reload mid-workflow: the session detail carries both eyes as they stand', async () => {
    const id = await start('od');
    await capture(id, 'od');
    const od = await analyze(id, 'od', 'normal', 0.9);
    await capture(id, 'os');
    // A browser refresh re-reads this: OD analyzed, OS captured without a result.
    const detail = (await hw.get(`/api/screenings/${id}`)).body;
    expect(detail.screening.status).toBe('captured');
    expect(detail.screening.laterality).toBe('od');
    expect(new Set(detail.images.map((i: { eye: string }) => i.eye))).toEqual(new Set(['od', 'os']));
    expect(await currentIds(id)).toEqual({ od, os: null });
  });
});
