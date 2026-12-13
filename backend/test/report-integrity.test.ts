import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, extractPdfText, insertActiveUser, readTestFile, type TestContext, loginPath, deskAgent } from './helpers.js';
import { buildReportContext, type ReportType } from '../src/services/reportService.js';
import type { Classification } from '../src/services/inferenceService.js';

/**
 * Report integrity (B1 follow-up): a Screening Report / Patient Information
 * Sheet shows only the eyes captured and analyzed in ITS screening. Another
 * screening of the same patient (earlier, later, released or not, minutes
 * or months apart) never fills the other eye — screenings carry no visit
 * link, so no such pairing can be established reliably.
 */
describe('report integrity: no cross-screening eye results', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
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
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    patientId = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Integrity Patient', dob: '1950-05-05', gender: 'female' })).body
      .patient.id;
  });
  afterEach(() => ctx.cleanup());

  async function start(laterality: 'od' | 'os' | 'unspecified'): Promise<number> {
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
  async function finishAndRelease(id: number) {
    expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(200);
  }
  /** A released single-eye screening dated `daysAgo` days back. */
  async function releasedSingleEye(eye: 'od' | 'os', c: Classification, conf: number, daysAgo = 0) {
    const id = await start(eye);
    await capture(id, eye);
    const resultId = await analyze(id, eye, c, conf);
    await finishAndRelease(id);
    if (daysAgo) {
      ctx.db.prepare(`UPDATE screenings SET started_at = datetime('now', ?) WHERE id = ?`).run(`-${daysAgo} days`, id);
    }
    return { id, resultId };
  }
  const reportCtx = (id: number, type: ReportType = 'provider_chart') => buildReportContext(ctx.db, ctx.config, id, type);
  async function pdf(id: number, type: ReportType = 'provider_chart'): Promise<string> {
    const gen = await hw.post(`/api/screenings/${id}/reports/${type}/generate`);
    expect([200, 201]).toContain(gen.status);
    return extractPdfText(gen.body.report.pdf_path).replace(/\s+/g, '').toLowerCase();
  }
  const resultBlocks = (text: string) => (text.match(/confidencescore/g) ?? []).length;

  it('OD-only screening: OD result shown, left eye explicitly not screened', async () => {
    const { id, resultId } = await releasedSingleEye('od', 'referral', 0.91);
    const c = reportCtx(id);
    expect(c.eyes.od.result?.id).toBe(resultId);
    expect(c.eyes.od.captured).toBe(true);
    expect(c.eyes.os).toMatchObject({ captured: false, imagePath: null, result: null });

    const chart = await pdf(id);
    expect(resultBlocks(chart)).toBe(1);
    expect(chart).toContain('91%');
    expect(chart).toContain('thelefteyewasnotscreenedinthissession');
    expect(chart).not.toContain('therighteyewasnotscreenedinthissession');
    const sheet = await pdf(id, 'patient_sheet');
    expect((sheet.match(/notscreenedinthissession/g) ?? []).length).toBe(1);
  });

  it('OS-only screening: OS result shown, right eye explicitly not screened', async () => {
    const { id, resultId } = await releasedSingleEye('os', 'normal', 0.83);
    const c = reportCtx(id);
    expect(c.eyes.os.result?.id).toBe(resultId);
    expect(c.eyes.od).toMatchObject({ captured: false, imagePath: null, result: null });

    const chart = await pdf(id);
    expect(resultBlocks(chart)).toBe(1);
    expect(chart).toContain('83%');
    expect(chart).toContain('therighteyewasnotscreenedinthissession');
    expect(chart).not.toContain('thelefteyewasnotscreenedinthissession');
  });

  it('both eyes in one screening: each eye keeps its own classification, confidence and capture', async () => {
    const id = await start('unspecified');
    await capture(id, 'od');
    const odResult = await analyze(id, 'od', 'referral', 0.88);
    await capture(id, 'os');
    const osResult = await analyze(id, 'os', 'normal', 0.72);
    await finishAndRelease(id);

    const c = reportCtx(id);
    expect(c.eyes.od.result).toMatchObject({ id: odResult, eye: 'od', classification: 'referral', confidence: 0.88, screening_id: id });
    expect(c.eyes.os.result).toMatchObject({ id: osResult, eye: 'os', classification: 'normal', confidence: 0.72, screening_id: id });
    const images = ctx.db.prepare(`SELECT eye, image_path FROM screening_images WHERE screening_id = ?`).all(id) as { eye: string; image_path: string }[];
    expect(images.find((i) => i.image_path === c.eyes.od.imagePath)?.eye).toBe('od');
    expect(images.find((i) => i.image_path === c.eyes.os.imagePath)?.eye).toBe('os');

    const chart = await pdf(id);
    expect(resultBlocks(chart)).toBe(2);
    // OD (RIGHT EYE) column comes first, so its confidence prints first.
    expect(chart.indexOf('88%')).toBeGreaterThan(-1);
    expect(chart.indexOf('88%')).toBeLessThan(chart.indexOf('72%'));
    expect(chart).not.toContain('notscreenedinthissession');
  });

  it('an unrelated earlier released screening of the other eye never fills the report', async () => {
    const old = await releasedSingleEye('os', 'referral', 0.95, 400);
    const { id } = await releasedSingleEye('od', 'normal', 0.8);

    const c = reportCtx(id);
    expect(c.eyes.os).toMatchObject({ captured: false, result: null });
    const chart = await pdf(id);
    expect(resultBlocks(chart)).toBe(1);
    expect(chart).not.toContain('95%');
    expect(chart).not.toContain('referralneeded');
    // And the old screening's own report still shows only its own eye.
    expect(reportCtx(old.id).eyes.od).toMatchObject({ captured: false, result: null });
    expect(reportCtx(old.id).eyes.os.result?.id).toBe(old.resultId);
  });

  it('multiple screenings on different dates: each report carries only its own screening', async () => {
    const a = await releasedSingleEye('od', 'referral', 0.9, 700);
    const b = await releasedSingleEye('os', 'inconclusive', 0.55, 300);
    const cur = await releasedSingleEye('od', 'normal', 0.81);

    for (const s of [a, b, cur]) {
      const c = reportCtx(s.id);
      const shown = (['od', 'os'] as const).map((e) => c.eyes[e].result).filter(Boolean);
      expect(shown).toHaveLength(1);
      expect(shown[0]!.id).toBe(s.resultId);
      expect(shown[0]!.screening_id).toBe(s.id);
    }
  });

  it('legacy split sessions minutes apart, both released: no inferred pairing', async () => {
    // Pre-B1 "Screen other eye" created a second screening; nothing links the two.
    const od = await releasedSingleEye('od', 'referral', 0.87);
    const os = await releasedSingleEye('os', 'normal', 0.76);

    expect(reportCtx(od.id).eyes.os.result).toBeNull();
    expect(reportCtx(os.id).eyes.od.result).toBeNull();
    const odChart = await pdf(od.id);
    expect(resultBlocks(odChart)).toBe(1);
    expect(odChart).toContain('thelefteyewasnotscreenedinthissession');
    const osSheet = await pdf(os.id, 'patient_sheet');
    expect((osSheet.match(/notscreenedinthissession/g) ?? []).length).toBe(1);
    expect(osSheet).not.toContain('87%');
  });

  it('retakes and re-analysis: only the current run per eye prints; history stays for audit', async () => {
    const id = await start('unspecified');
    await capture(id, 'od');
    await analyze(id, 'od', 'referral', 0.93);
    await capture(id, 'od'); // retake replaces the OD capture
    const odCurrent = await analyze(id, 'od', 'normal', 0.71);
    await capture(id, 'os');
    await analyze(id, 'os', 'inconclusive', 0.5);
    const osCurrent = await analyze(id, 'os', 'referral', 0.84); // re-analysis
    await finishAndRelease(id);

    const c = reportCtx(id);
    expect(c.eyes.od.result).toMatchObject({ id: odCurrent, classification: 'normal', confidence: 0.71 });
    expect(c.eyes.os.result).toMatchObject({ id: osCurrent, classification: 'referral', confidence: 0.84 });
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM ai_results WHERE screening_id = ?`).get(id)).toEqual({ n: 4 });

    const chart = await pdf(id);
    expect(resultBlocks(chart)).toBe(2);
    expect(chart).toContain('71%');
    expect(chart).toContain('84%');
    expect(chart).not.toContain('93%');
    // The heaviest test in the file (7 capture/analyze calls + release + PDF):
    // extra headroom so a loaded machine cannot time it out.
  }, 30_000);

  it('a captured but unanalyzed eye reads "no result recorded", not "not screened" (staff preview)', async () => {
    const id = await start('unspecified');
    await capture(id, 'od');
    await analyze(id, 'od', 'normal', 0.8);
    await capture(id, 'os');
    const chart = await pdf(id);
    expect(chart).toContain('noaiscreeningresultwasrecordedforthelefteyeinthissession');
    expect(chart).not.toContain('notscreenedinthissession');
  });

  it('existing PDFs are never rewritten by other screenings; generate stays idempotent', async () => {
    const os = await releasedSingleEye('os', 'normal', 0.76);
    const first = (await hw.post(`/api/screenings/${os.id}/reports/provider_chart/generate`)).body.report as {
      pdf_path: string;
      version: number;
    };
    const before = readTestFile(first.pdf_path);

    const od = await releasedSingleEye('od', 'referral', 0.87);
    await pdf(od.id);
    const again = await hw.post(`/api/screenings/${os.id}/reports/provider_chart/generate`);
    expect(again.status).toBe(200);
    expect(again.body.report.version).toBe(1);
    expect(again.body.report.pdf_path).toBe(first.pdf_path);
    expect(readTestFile(first.pdf_path).equals(before)).toBe(true);

    // Explicit regenerate writes a new version file and leaves v1 on disk.
    const regen = await hw.post(`/api/screenings/${os.id}/reports/provider_chart/regenerate`);
    expect(regen.body.report.version).toBe(2);
    expect(fs.existsSync(first.pdf_path)).toBe(true);
    expect(resultBlocks(extractPdfText(regen.body.report.pdf_path).replace(/\s+/g, '').toLowerCase())).toBe(1);
  });

  it('printing a released single-eye report still works', async () => {
    const { id } = await releasedSingleEye('od', 'normal', 0.8);
    for (const type of ['provider_chart', 'patient_sheet'] as const) {
      await hw.post(`/api/screenings/${id}/reports/${type}/generate`);
      expect((await hw.post(`/api/screenings/${id}/reports/${type}/print`)).status).toBe(201);
      expect((await hw.get(`/api/screenings/${id}/reports/${type}/pdf?download=1`)).status).toBe(200);
    }
  });
});
