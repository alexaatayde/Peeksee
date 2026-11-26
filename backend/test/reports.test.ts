import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, extractPdfText, insertActiveUser, readTestFile, loginPath } from './helpers.js';

/**
 * Report generation (Increment 3): PDFKit Provider Medical Chart + Patient
 * Information Sheet, both carrying the patient ID and the report reference
 * number, versioned regenerations, preview/download, audit. The patient
 * sheet carries no QR or pairing token (audit M5).
 */


async function setup() {
  const ctx = await createTestContext();
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  const admin = request.agent(ctx.app);
  await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
  const created = await admin.post('/api/patients').send({ fullName: 'Report Patient', dob: '1948-02-02', gender: 'female' });
  const verified = created; // the Patient ID is assigned at registration
  const hw = request.agent(ctx.app);
  await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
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

  /*
   * Audit M5: the sheet used to print a "Follow your screening live" QR for a
   * "PeekSee patient app" that does not exist, encoding a pairing token that
   * no endpoint could redeem. It is removed; nothing on the sheet points
   * anywhere and no token is minted.
   */
  it('the patient sheet makes no live-update / app / QR promise and mints no pairing token', async () => {
    const { ctx, hw, screeningId, patient } = state;
    const gen = await hw.post(`/api/screenings/${screeningId}/reports/patient_sheet/generate`);
    expect(gen.status).toBe(201);
    const pdfPath = gen.body.report.pdf_path as string;
    const squashed = extractPdfText(pdfPath).replace(/\s+/g, '').toLowerCase();
    for (const claim of ['followyourscreeninglive', 'patientapp', 'real-time', 'realtime', 'scanthiscode', 'worksonce', 'qr']) {
      expect(squashed).not.toContain(claim);
    }
    // No image at all on the sheet (the QR was its only one) and no link of any kind.
    const raw = readTestFile(pdfPath).toString('latin1');
    expect(raw).not.toMatch(/\/Subtype\s*\/Image/);
    expect(raw).not.toMatch(/\/URI|https?:\/\//i);
    expect(raw).not.toContain('peeksee-pairing');
    // Nothing minted: no unredeemable token sits in the database.
    expect((ctx.db.prepare(`SELECT count(*) AS n FROM pairing_tokens`).get() as { n: number }).n).toBe(0);
    expect((gen.body.report as { pairing_token_hash: string | null }).pairing_token_hash).toBeNull();
    // Still the patient's sheet: identity, result section, next step, disclaimer.
    expect(squashed).toContain('patientinformationsheet');
    expect(squashed).toContain(patient.full_name.replace(/\s+/g, '').toLowerCase());
    expect(squashed).toContain(patient.patient_code.toLowerCase());
    expect(squashed).toContain('righteye');
    expect(squashed).toContain('notadiagnosis');
  });

  it('the provider chart (Screening Report) is unaffected: images, findings and classification still render', async () => {
    const { hw, screeningId } = state;
    const gen = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);
    expect(gen.status).toBe(201);
    const raw = readTestFile(gen.body.report.pdf_path as string).toString('latin1');
    expect(raw).toMatch(/\/Subtype\s*\/Image/); // fundus capture still embedded
    const squashed = extractPdfText(gen.body.report.pdf_path as string).replace(/\s+/g, '').toLowerCase();
    expect(squashed).toContain('righteye');
    expect(squashed).toContain('confidence');
    expect(squashed).not.toContain('followyourscreeninglive');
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

  it('never fills the other eye column from a separate screening of the same patient', async () => {
    const { hw, screeningId, patient } = state;
    // The left eye screened in its own released session: unrelated to this
    // OD screening (no visit link), so it must not appear in its report.
    // One unfinished session per patient (audit B3): this OD session ends first.
    expect((await hw.post(`/api/screenings/${screeningId}/finish`)).status).toBe(200);
    const other = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'os' });
    await hw.post(`/api/screenings/${other.body.screening.id}/capture`).send({ eye: 'os' });
    await hw.post(`/api/screenings/${other.body.screening.id}/analyze`).send({ eye: 'os' });
    await hw.post(`/api/screenings/${other.body.screening.id}/finish`);
    await hw.post(`/api/screenings/${other.body.screening.id}/release`);

    const gen = await hw.post(`/api/screenings/${screeningId}/reports/provider_chart/generate`);
    expect(gen.status).toBe(201);
    const text = extractPdfText(gen.body.report.pdf_path).replace(/\s+/g, '');
    expect((text.match(/ConfidenceScore/g) ?? []).length).toBe(1);
    expect(text.toLowerCase()).toContain('thelefteyewasnotscreenedinthissession');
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
    expect(text.toLowerCase()).toContain('thelefteyewasnotscreenedinthissession');
    expect(text.toLowerCase()).not.toContain('therighteyewasnotscreenedinthissession');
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
    await pt.post(loginPath('rp@test.local')).send({ email: 'rp@test.local', password: 'password-123' });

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
    await pt2.post(loginPath('rp2@test.local')).send({ email: 'rp2@test.local', password: 'password-123' });
    expect((await pt2.get(`/api/screenings/${screeningId}/reports/patient_sheet/pdf`)).status).toBe(403);
  });
});
