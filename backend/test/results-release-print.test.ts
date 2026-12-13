import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, readTestFile, type TestContext, loginPath, deskAgent } from './helpers.js';

/** Text of a PDFKit file (enough to look for the eye-column labels). */
function pdfText(file: string): string {
  const out: string[] = [];
  const raw = readTestFile(file).toString('latin1'); // PDFs are encrypted at rest
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
    let s: string;
    try {
      s = inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    for (const t of s.matchAll(/<([0-9a-fA-F]+)>|\(((?:[^()\\]|\\.)*)\)/g)) {
      out.push(t[1] ? t[1].replace(/../g, (h) => String.fromCharCode(parseInt(h, 16))) : t[2]);
    }
  }
  return out.join('').replace(/\s+/g, '');
}

describe('printing / downloading reports before release', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let patientId: number;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    patientId = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Print Gate', dob: '1955-01-01', gender: 'male' })).body.patient.id;
  });
  afterEach(() => ctx.cleanup());

  async function analyzedSession(eye: 'od' | 'os') {
    const id = (await hw.post('/api/screenings').send({ patientId, laterality: eye })).body.screening.id as number;
    await hw.post(`/api/screenings/${id}/capture`).send({ eye });
    await hw.post(`/api/screenings/${id}/analyze`).send({ eye });
    return id;
  }

  it.each(['provider_chart', 'patient_sheet'])('%s with an AI result: blocked until release, preview allowed', async (type) => {
    const id = await analyzedSession('od');
    await hw.post(`/api/screenings/${id}/finish`);
    expect((await hw.post(`/api/screenings/${id}/reports/${type}/generate`)).status).toBe(201);

    const print = await hw.post(`/api/screenings/${id}/reports/${type}/print`);
    expect(print.status).toBe(409);
    expect(print.body.error.code).toBe('RESULTS_NOT_RELEASED');
    const download = await hw.get(`/api/screenings/${id}/reports/${type}/pdf?download=1`);
    expect(download.status).toBe(409);
    // Staff preview for the review is still available.
    expect((await hw.get(`/api/screenings/${id}/reports/${type}/pdf`)).status).toBe(200);
    expect(ctx.db.prepare(`SELECT count(*) AS n FROM print_jobs`).get()).toEqual({ n: 0 });

    await hw.post(`/api/screenings/${id}/release`);
    expect((await hw.post(`/api/screenings/${id}/reports/${type}/print`)).status).toBe(201);
    expect((await hw.get(`/api/screenings/${id}/reports/${type}/pdf?download=1`)).status).toBe(200);
  });

  it('a patient sheet with no AI result can be printed before release', async () => {
    const id = (await hw.post('/api/screenings').send({ patientId, laterality: 'od' })).body.screening.id;
    await hw.post(`/api/screenings/${id}/finish`);
    await hw.post(`/api/screenings/${id}/reports/patient_sheet/generate`);
    const print = await hw.post(`/api/screenings/${id}/reports/patient_sheet/print`);
    expect(print.status).toBe(201);
  });

  it('never fills the other eye from another screening, released or not', async () => {
    const od = await analyzedSession('od');
    await hw.post(`/api/screenings/${od}/finish`);
    const os = await analyzedSession('os');
    await hw.post(`/api/screenings/${os}/finish`);
    await hw.post(`/api/screenings/${os}/release`);

    // OS released, OD still pending review: OS report has only its OS result.
    const gen = await hw.post(`/api/screenings/${os}/reports/provider_chart/generate`);
    const resultBlocks = (file: string) => (pdfText(file).match(/ConfidenceScore/g) ?? []).length;
    expect(resultBlocks(gen.body.report.pdf_path)).toBe(1);

    // Releasing OD does not change that: separate screenings are separate reports.
    await hw.post(`/api/screenings/${od}/release`);
    const regen = await hw.post(`/api/screenings/${os}/reports/provider_chart/regenerate`);
    expect(resultBlocks(regen.body.report.pdf_path)).toBe(1);
  });
});
