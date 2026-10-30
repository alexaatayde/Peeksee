import fs from 'node:fs';
import { inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, readTestFile, type TestContext } from './helpers.js';

/**
 * Report generation (Increment 3): PDFKit Provider Medical Chart + Patient
 * Information Sheet, both carrying the patient ID and the report reference
 * number, versioned regenerations, preview/download, pairing tokens, audit.
 */

/** Minimal PDF text extraction: inflate content streams, pull Tj/TJ strings
 *  (PDFKit writes them as hex strings — <5045454b…> — as well as literals). */
function extractPdfText(file: string): string {
  const buf = readTestFile(file); // PDFs are encrypted at rest
  const text: string[] = [];
  const decode = (s: string): string => {
    if (s.startsWith('<')) {
      const hex = s.slice(1, -1);
      let out = '';
      for (let i = 0; i + 1 < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      return out;
    }
    return s.replace(/\\([()\\])/g, '$1');
  };
  const stringRe = /(?:\(((?:[^()\\]|\\.)*)\)|<([0-9a-fA-F]+)>)/g;
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(buf.toString('latin1')))) {
    let data: Buffer;
    try {
      data = inflateSync(Buffer.from(m[1], 'latin1'));
    } catch {
      continue;
    }
    const content = data.toString('latin1');
    for (const s of content.matchAll(new RegExp(`${stringRe.source}\\s*Tj`, 'g'))) {
      text.push(decode(s[0]));
    }
    for (const arr of content.matchAll(/\[((?:[^[\]]|\\.)*)\]\s*TJ/g)) {
      for (const part of arr[1].matchAll(stringRe)) {
        text.push(decode(part[0]));
      }
    }
  }
  return text.join(' ');
}

async function setup() {
  const ctx = await createTestContext();
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  const admin = request.agent(ctx.app);
  await admin.post('/api/auth/login').send({ email: 'admin@test.local', password: 'password-123' });
  const created = await admin.post('/api/patients').send({ fullName: 'Report Patient', dob: '1948-02-02', gender: 'female' });
  const verified = created; // the Patient ID is assigned at registration
  const hw = request.agent(ctx.app);
  await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
  const session = await hw.post('/api/screenings').send({ patientId: verified.body.patient.id, laterality: 'od' });
  const id = session.body.screening.id as number;
  await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
  const analyze = await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
  return {
    ctx,
    admin,
    hw,
    patient: verified.body.patient as { id: number; patient_code: string; full_name: string },
    screeningId: id,
    classification: analyze.body.result.classification as string,
  };
}

describe('reports', () => {
  let state: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    state = await setup();
  });
  afterEach(() => state.ctx.cleanup());

  it('generates both PDF types with patient ID and reference number on each', async () => {
    const { hw, screeningId, patient } = state;

    for (const type of ['provider_chart', 'patient_sheet']) {
      const gen = await hw.post(`/api/screenings/${screeningId}/reports/${type}/generate`);
      expect(gen.status).toBe(201);
      const report = gen.body.report as { reference: string; pdf_path: string; version: number; report_type: string };
      expect(report.report_type).toBe(type);
      expect(report.version).toBe(1);
      expect(report.reference).toMatch(/^PSR-\d{6}-/);
      expect(fs.existsSync(report.pdf_path)).toBe(true);

      const text = extractPdfText(report.pdf_path);
      expect(text).toContain(patient.patient_code); // patient ID on the document
      expect(text).toContain(report.reference); // reference number on the document
      // PDFKit splits words across TJ segments (kerning), so normalize
      // whitespace away before matching phrases.
      const squashed = text.replace(/\s+/g, '').toLowerCase();
      expect(squashed).toContain('notadiagnosis'); // screening-vs-diagnosis disclaimer
      expect(squashed).toContain('ophthalmologist'); // confirmation statement
    }

    // Both types listed by the reports endpoint.
    const list = await hw.get(`/api/screenings/${screeningId}/reports`);
    expect(list.body.reports.map((r: { report_type: string }) => r.report_type).sort()).toEqual([
      'patient_sheet',
      'provider_chart',
    ]);

    // Classification appears in the medical chart (whitespace-squashed —
    // PDFKit splits words across kerning segments).
    const chart = (list.body.reports as { pdf_path: string; report_type: string }[]).find(
      (r) => r.report_type === 'provider_chart',
    )!;
    const chartText = extractPdfText(chart.pdf_path).replace(/\s+/g, '');
    expect(chartText).toContain(
      state.classification === 'referral' ? 'ReferralNeeded' : state.classification === 'normal' ? 'Normal' : 'Inconclusive',
    );
  });

  it('the patient sheet mints a hashed pairing token (raw token only on paper)', async () => {
    const { ctx, hw, screeningId } = state;
    await hw.post(`/api/screenings/${screeningId}/reports/patient_sheet/generate`);
    const tokens = ctx.db
      .prepare(`SELECT token_hash, expires_at FROM pairing_tokens WHERE screening_id = ?`)
      .all(screeningId) as { token_hash: string; expires_at: string }[];
    expect(tokens.length).toBe(1);
    expect(tokens[0].token_hash).toMatch(/^[0-9a-f]{64}$/); // SHA-256, not the raw token
    expect(new Date(tokens[0].expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('regenerate bumps the version and re-renders; generate is idempotent', async () => {
    const { hw, screeningId } = state;
    const first = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);
    const again = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);
    expect(again.body.regenerated).toBe(false);
    expect(again.body.report.version).toBe(1);

    const regen = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/regenerate`);
    expect(regen.status).toBe(201);
    expect(regen.body.report.version).toBe(2);
    expect(regen.body.report.pdf_path).not.toBe(first.body.report.pdf_path);
    expect(fs.existsSync(regen.body.report.pdf_path)).toBe(true);
  });

  it('serves the PDF inline for preview and as attachment for download, audit-logged', async () => {
    const { ctx, hw, screeningId } = state;
    // Download (export) of a result-bearing report needs released results.
    await hw.post(`/api/screenings/${screeningId}/finish`);
    await hw.post(`/api/screenings/${screeningId}/release`);
    await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);

    const preview = await hw.get(`/api/screenings/${screeningId}/reports/provider_chart/pdf`);
    expect(preview.status).toBe(200);
    expect(preview.headers['content-type']).toContain('application/pdf');
    expect(preview.headers['content-disposition']).toBeUndefined();

    const download = await hw.get(`/api/screenings/${screeningId}/reports/provider_chart/pdf?download=1`);
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toContain('attachment');
    expect(download.body).toBeInstanceOf(Buffer);
    expect(download.body.length).toBeGreaterThan(1000);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('report.generated');
    expect(actions).toContain('report.exported');
  });

  it('fills the other eye column from a sibling-eye screening (Stitch two-column layout)', async () => {
    const { ctx, hw, screeningId, patient } = state;
    // Screen the other eye in a sibling session for the same patient.
    const sibling = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'os' });
    await hw.post(`/api/screenings/${sibling.body.screening.id}/capture`).send({ eye: 'os' });
    await hw.post(`/api/screenings/${sibling.body.screening.id}/analyze`).send({ eye: 'os' });
    await hw.post(`/api/screenings/${sibling.body.screening.id}/finish`);
    // Only a released sibling fills the other eye column.
    await hw.post(`/api/screenings/${sibling.body.screening.id}/release`);

    const gen = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);
    expect(gen.status).toBe(201);
    const text = extractPdfText(gen.body.report.pdf_path).replace(/\s+/g, '');
    // Both eye columns carry a classification (the sibling's result appears
    // under LEFT EYE (os) while this screening's od result sits under RIGHT EYE).
    expect(text).toContain('LEFTEYE');
    expect(text).toContain('RIGHTEYE');
    expect((text.match(/ConfidenceScore/g) ?? []).length).toBe(2);
    void ctx;
  });

  it('labels OD as the right eye and OS as the left eye', async () => {
    // setup() screens only OD, so the OD result must sit under RIGHT EYE
    // (first column) and the empty column must be the LEFT eye.
    const { hw, screeningId } = state;
    const gen = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);
    expect(gen.status).toBe(201);
    const text = extractPdfText(gen.body.report.pdf_path).replace(/\s+/g, '');
    expect(text.indexOf('RIGHTEYE')).toBeGreaterThan(-1);
    expect(text.indexOf('RIGHTEYE')).toBeLessThan(text.indexOf('LEFTEYE'));
    expect(text.toLowerCase()).toContain('noaiscreeningresultwasrecordedforthelefteye');
    expect(text.toLowerCase()).not.toContain('noaiscreeningresultwasrecordedfortherighteye');
  });

  it('404s on unknown report type and missing pdf file', async () => {
    const { hw, screeningId } = state;
    expect((await hw.post(`/api/screenings/${screeningId}/reports/bogus/generate`)).status).toBe(400);
    expect((await hw.get(`/api/screenings/${screeningId}/reports/patient_sheet/pdf`)).status).toBe(404);
  });

  it('a patient can fetch their own report PDF but nobody else\'s', async () => {
    const { ctx, admin, screeningId, patient } = state;
    await insertActiveUser(ctx.db, 'patient', 'rp@test.local');
    ctx.db
      .prepare(`UPDATE patients SET user_id = (SELECT id FROM users WHERE email = 'rp@test.local'), verified_at = datetime('now') WHERE uuid = ?`)
      .run(patient.id);
    const pt = request.agent(ctx.app);
    await pt.post('/api/auth/login').send({ email: 'rp@test.local', password: 'password-123' });

    await admin.post(`/api/screenings/${screeningId}/reports/patient_sheet/generate`);
    // Not before the results are released.
    expect((await pt.get(`/api/screenings/${screeningId}/reports/patient_sheet/pdf`)).status).toBe(403);
    await admin.post(`/api/screenings/${screeningId}/finish`);
    await admin.post(`/api/screenings/${screeningId}/release`);
    expect((await pt.get(`/api/screenings/${screeningId}/reports/patient_sheet/pdf`)).status).toBe(200);
    expect((await pt.get(`/api/screenings/${screeningId}/reports/patient_sheet/pdf?download=1`)).status).toBe(200);

    // A different patient cannot.
    await insertActiveUser(ctx.db, 'patient', 'rp2@test.local');
    const pt2 = request.agent(ctx.app);
    await pt2.post('/api/auth/login').send({ email: 'rp2@test.local', password: 'password-123' });
    expect((await pt2.get(`/api/screenings/${screeningId}/reports/patient_sheet/pdf`)).status).toBe(403);
  });
});
