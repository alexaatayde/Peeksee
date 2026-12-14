import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, extractPdfText, insertActiveUser, loginPath, type TestContext } from './helpers.js';
import { resetLinkCodeThrottle } from '../src/services/linkCodes.js';
import {
  ensureReport,
  ensureReleasedPatientSheet,
  PATIENT_DEVELOPMENT_RESULT,
  releasedWithoutPatientSheet,
} from '../src/services/reportService.js';
import { backfillPatientSheets } from '../src/services/patientSheetBackfill.js';
import { createAuditService } from '../src/services/auditService.js';

/**
 * Patient report access (fix/patient-report-access). A patient may open only
 * the patient information sheet of their own, released, linked screening.
 * The clinician-facing provider chart is refused on every route (list,
 * detail, inline PDF, download), and patient responses carry no server file
 * paths, token hashes or raw image / AI rows. Staff access is unchanged.
 * Synthetic data, temporary encrypted databases, mock hardware only.
 */

type Agent = ReturnType<typeof request.agent>;

let ctx: TestContext;
/** Clinical operator: screens, finishes, releases (a Doctor once roles are split). */
let hw: Agent;
let hwId: number;
/** Front desk for in-person identity linking (Admin can link with or without the role split). */
let frontDesk: Agent;

async function staff(role: 'admin' | 'superadmin' | 'healthworker', email: string): Promise<Agent> {
  await insertActiveUser(ctx.db, role, email);
  const agent = request.agent(ctx.app);
  expect((await agent.post(loginPath(email)).send({ email, password: 'password-123' })).status).toBe(200);
  return agent;
}

/** Self-registered, email-verified patient account (not yet linked in person). */
async function registeredPatient(email: string) {
  await request(ctx.app).post('/api/auth/patient/signup').send({
    fullName: 'Synthetic Patient',
    email,
    password: 'password-123',
    dob: '1955-05-05',
    gender: 'female',
  });
  const user = ctx.db.prepare(`SELECT id FROM users WHERE email = ?`).get(email) as { id: number };
  ctx.db.prepare(`UPDATE users SET email_verified = 1, status = 'active' WHERE id = ?`).run(user.id);
  const record = ctx.db.prepare(`SELECT uuid AS id FROM patients WHERE user_id = ?`).get(user.id) as { id: string };
  const agent = request.agent(ctx.app);
  expect((await agent.post('/api/auth/patient/login').send({ email, password: 'password-123' })).status).toBe(200);
  return { recordId: record.id, agent };
}

/** Staff check the patient's ID in person and link the account. */
async function link(pt: { recordId: string; agent: Agent }) {
  const code = (await pt.agent.post('/api/patients/me/link-code')).body.code as string;
  expect((await frontDesk.post(`/api/patients/${pt.recordId}/link-account`).send({ code })).status).toBe(200);
}

async function finishedScreening(patientId: string): Promise<number> {
  const id = (await hw.post('/api/screenings').send({ patientId, laterality: 'od' })).body.screening.id as number;
  await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
  await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
  expect((await hw.post(`/api/screenings/${id}/finish`)).status).toBe(200);
  return id;
}

async function releasedScreening(patientId: string): Promise<number> {
  const id = await finishedScreening(patientId);
  const release = await hw.post(`/api/screenings/${id}/release`);
  expect(release.status).toBe(200);
  expect(release.body.patientSheet).toBe('ready');
  return id;
}

const reportRows = (screeningId: number) =>
  ctx.db.prepare(`SELECT id, report_type, version, generated_by FROM reports WHERE screening_id = ? ORDER BY report_type`).all(screeningId) as {
    id: number;
    report_type: string;
    version: number;
    generated_by: number | null;
  }[];

const generatedAudits = (screeningId: number, afterId = 0) =>
  (
    ctx.db
      .prepare(`SELECT actor_id, details FROM audit_logs WHERE action = 'report.generated' AND entity_id = ? AND id > ? ORDER BY id`)
      .all(screeningId, afterId) as { actor_id: number | null; details: string }[]
  ).map((r) => ({ actorId: r.actor_id, ...JSON.parse(r.details) }));

/** Every patient-readable route for one screening. */
const patientUrls = (id: number) => ({
  detail: `/api/screenings/${id}`,
  list: `/api/screenings/${id}/reports`,
  sheet: `/api/screenings/${id}/reports/patient_sheet/pdf`,
  sheetDownload: `/api/screenings/${id}/reports/patient_sheet/pdf?download=1`,
  chart: `/api/screenings/${id}/reports/provider_chart/pdf`,
  chartDownload: `/api/screenings/${id}/reports/provider_chart/pdf?download=1`,
});

/** No server path, token hash or internal row anywhere in a patient response. */
function expectNoInternals(body: unknown) {
  const json = JSON.stringify(body);
  for (const key of ['pdf_path', 'pairing_token_hash', 'report_pdf_path', 'image_path', 'grad_cam_path', 'processed_image_path', 'findings_json', 'operator_id', 'timings', 'lastPrint']) {
    expect(json, key).not.toContain(`"${key}"`);
  }
  expect(json).not.toMatch(/\/(data|reports|captures)\//);
  expect(json).not.toContain(ctx.config.DATA_DIR);
}

beforeEach(async () => {
  resetLinkCodeThrottle();
  ctx = await createTestContext();
  hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  hw = request.agent(ctx.app);
  await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  frontDesk = await staff('admin', 'frontdesk@test.local');
});
afterEach(() => ctx.cleanup());

describe('patient report access', () => {
  it('a linked patient opens and downloads their own released patient information sheet', async () => {
    const pt = await registeredPatient('own@test.local');
    await link(pt);
    const id = await releasedScreening(pt.recordId);
    const urls = patientUrls(id);

    const view = await pt.agent.get(urls.sheet);
    expect(view.status).toBe(200);
    expect(view.headers['content-type']).toContain('application/pdf');
    expect(view.headers['content-disposition']).toBeUndefined();

    const download = await pt.agent.get(urls.sheetDownload);
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toMatch(/attachment; filename=".*_PatientInfo_v1\.pdf"/);

    const exported = ctx.db.prepare(`SELECT details FROM audit_logs WHERE action = 'report.exported'`).all() as { details: string }[];
    expect(exported.map((r) => JSON.parse(r.details).reportType)).toEqual(['patient_sheet']);
  });

  it('refuses the clinician provider chart to the patient: inline view and download, even when it exists', async () => {
    const pt = await registeredPatient('chart@test.local');
    await link(pt);
    const id = await releasedScreening(pt.recordId);
    expect((await hw.post(`/api/screenings/${id}/reports/provider_chart/generate`)).status).toBe(201);
    const urls = patientUrls(id);

    for (const url of [urls.chart, urls.chartDownload]) {
      const res = await pt.agent.get(url);
      expect(res.status, url).toBe(403);
      expect(res.body.error.code, url).toBe('REPORT_NOT_FOR_PATIENTS');
      expect(res.headers['content-type'], url).not.toContain('application/pdf');
    }
    // A refused download is not an export.
    const exported = ctx.db.prepare(`SELECT details FROM audit_logs WHERE action = 'report.exported'`).all() as { details: string }[];
    expect(exported.map((r) => JSON.parse(r.details).reportType)).not.toContain('provider_chart');
    // Unknown report types are still a validation error, not a file lookup.
    expect((await pt.agent.get(`/api/screenings/${id}/reports/../../x/pdf`)).status).toBeGreaterThanOrEqual(400);
  });

  it('report list and screening detail show only the patient sheet, with no internal paths, hashes or raw rows', async () => {
    const pt = await registeredPatient('lists@test.local');
    await link(pt);
    const id = await releasedScreening(pt.recordId);
    await hw.post(`/api/screenings/${id}/reports/provider_chart/generate`);
    await hw.post(`/api/screenings/${id}/reports/patient_sheet/print`);
    const urls = patientUrls(id);

    const list = await pt.agent.get(urls.list);
    expect(list.status).toBe(200);
    expect(list.body.reports).toHaveLength(1);
    expect(list.body.reports[0]).toMatchObject({ report_type: 'patient_sheet', title: 'PATIENT INFORMATION SHEET', version: 1 });
    expect(list.body.reports[0].fileName).toMatch(/_PatientInfo_v1\.pdf$/);
    expectNoInternals(list.body);

    const detail = await pt.agent.get(urls.detail);
    expect(detail.status).toBe(200);
    expect(detail.body.reports.map((r: { report_type: string }) => r.report_type)).toEqual(['patient_sheet']);
    expect(detail.body).not.toHaveProperty('images');
    expect(detail.body).not.toHaveProperty('aiResults');
    expect(detail.body).not.toHaveProperty('releaseEligibility');
    expect(detail.body).not.toHaveProperty('appointment');
    expect(detail.body.screening).toMatchObject({ id, status: 'released', classification: expect.any(String) });
    expect(Object.keys(detail.body.screening).sort()).toEqual(
      ['classification', 'completed_at', 'confidence', 'created_at', 'id', 'laterality', 'patient_id', 'remarks', 'reviewed_at', 'screening_code', 'started_at', 'status'].sort(),
    );
    expectNoInternals({ ...detail.body, patient: undefined });

    const history = await pt.agent.get(`/api/patients/${pt.recordId}/screenings`);
    expect(history.status).toBe(200);
    expectNoInternals(history.body);
    expect(history.body.screenings[0]).toMatchObject({ id, status: 'released' });
  });

  it('refuses everything before release and without in-person identity linking', async () => {
    const pt = await registeredPatient('gates@test.local');
    // Linked, but not released yet: no sheet exists and nothing is readable.
    await link(pt);
    const pending = await finishedScreening(pt.recordId);
    expect(reportRows(pending)).toEqual([]);
    for (const url of Object.values(patientUrls(pending))) {
      const res = await pt.agent.get(url);
      expect(res.status, url).toBe(403);
      expect(res.body.error.code, url).toBe('RESULTS_NOT_RELEASED');
    }

    // Released, but the account is not linked in person.
    const unlinked = await registeredPatient('unlinked@test.local');
    const id = await releasedScreening(unlinked.recordId);
    for (const url of Object.values(patientUrls(id))) {
      expect((await unlinked.agent.get(url)).status, url).toBe(403);
    }
    // Signed out: 401 everywhere.
    for (const url of Object.values(patientUrls(id))) {
      expect((await request(ctx.app).get(url)).status, url).toBe(401);
    }
  });

  it("isolates patients: another patient's released reports are refused on every route", async () => {
    const a = await registeredPatient('a@test.local');
    const b = await registeredPatient('b@test.local');
    await link(a);
    await link(b);
    const aScreening = await releasedScreening(a.recordId);
    await hw.post(`/api/screenings/${aScreening}/reports/provider_chart/generate`);
    for (const url of Object.values(patientUrls(aScreening))) {
      const res = await b.agent.get(url);
      expect(res.status, url).toBe(403);
      expect(res.headers['content-type'], url).not.toContain('application/pdf');
    }
    expect((await b.agent.get(`/api/patients/${a.recordId}/screenings`)).status).toBe(403);
  });

  it('keeps generation, regeneration, printing and release staff-only', async () => {
    const pt = await registeredPatient('writes@test.local');
    await link(pt);
    const pending = await finishedScreening(pt.recordId);
    expect((await pt.agent.post(`/api/screenings/${pending}/release`)).status).toBe(403);
    expect(ctx.db.prepare(`SELECT status FROM screenings WHERE id = ?`).pluck().get(pending)).toBe('pending_review');

    const id = await releasedScreening(pt.recordId);
    for (const type of ['patient_sheet', 'provider_chart']) {
      for (const action of ['generate', 'regenerate', 'print']) {
        const res = await pt.agent.post(`/api/screenings/${id}/reports/${type}/${action}`);
        expect(res.status, `${type} ${action}`).toBe(403);
      }
    }
    expect(reportRows(id).map((r) => [r.report_type, r.version])).toEqual([['patient_sheet', 1]]);
    expect(ctx.db.prepare(`SELECT count(*) FROM print_jobs`).pluck().get()).toBe(0);
  });

  it('staff keep both reports: health worker, Admin and SuperAdmin', async () => {
    const pt = await registeredPatient('staff@test.local');
    await link(pt);
    const id = await releasedScreening(pt.recordId);
    expect((await hw.post(`/api/screenings/${id}/reports/provider_chart/generate`)).status).toBe(201);
    const admin = await staff('admin', 'admin@test.local');
    const superadmin = await staff('superadmin', 'super@test.local');
    for (const [name, agent] of [['healthworker', hw], ['admin', admin], ['superadmin', superadmin]] as const) {
      const list = await agent.get(`/api/screenings/${id}/reports`);
      expect(list.status, name).toBe(200);
      expect(list.body.reports.map((r: { report_type: string }) => r.report_type), name).toEqual(['patient_sheet', 'provider_chart']);
      expect(list.body.reports[0], name).toHaveProperty('lastPrint');
      const detail = await agent.get(`/api/screenings/${id}`);
      expect(detail.status, name).toBe(200);
      expect(detail.body, name).toHaveProperty('images');
      expect(detail.body, name).toHaveProperty('aiResults');
      expect(detail.body, name).toHaveProperty('releaseEligibility');
      for (const type of ['provider_chart', 'patient_sheet']) {
        expect((await agent.get(`/api/screenings/${id}/reports/${type}/pdf`)).status, `${name} ${type}`).toBe(200);
        expect((await agent.get(`/api/screenings/${id}/reports/${type}/pdf?download=1`)).status, `${name} ${type} download`).toBe(200);
      }
    }
  });
});

describe('patient information sheet generation', () => {
  it('is generated by the release itself, attributed to the releasing clinician, exactly once', async () => {
    const pt = await registeredPatient('release@test.local');
    const id = await finishedScreening(pt.recordId);
    expect(reportRows(id)).toEqual([]); // nothing before release
    await hw.post(`/api/screenings/${id}/release`);
    expect(reportRows(id)).toMatchObject([{ report_type: 'patient_sheet', version: 1, generated_by: hwId }]);
    expect(generatedAudits(id)).toMatchObject([{ actorId: hwId, reportType: 'patient_sheet', trigger: 'release' }]);

    // A second release is refused and generates nothing.
    expect((await hw.post(`/api/screenings/${id}/release`)).status).toBe(409);
    // Generate is idempotent: the existing sheet comes back unchanged.
    const again = await hw.post(`/api/screenings/${id}/reports/patient_sheet/generate`);
    expect(again.status).toBe(200);
    expect(reportRows(id)).toMatchObject([{ report_type: 'patient_sheet', version: 1 }]);
    expect(generatedAudits(id)).toHaveLength(1);
  });

  it('is never generated for a screening that is not released', async () => {
    const pt = await registeredPatient('notreleased@test.local');
    const id = await finishedScreening(pt.recordId);
    expect(await ensureReleasedPatientSheet(ctx.db, ctx.config, id)).toBeNull();
    expect(reportRows(id)).toEqual([]);
  });

  it('concurrent generation of the same report inserts one row (release, auto-print, double click)', async () => {
    const pt = await registeredPatient('race@test.local');
    const id = await finishedScreening(pt.recordId);
    const results = await Promise.all([
      ensureReport(ctx.db, ctx.config, id, 'provider_chart', hwId),
      ensureReport(ctx.db, ctx.config, id, 'provider_chart', hwId),
      ensureReport(ctx.db, ctx.config, id, 'provider_chart', hwId),
    ]);
    expect(results.filter((r) => r.generated)).toHaveLength(1);
    expect(new Set(results.map((r) => r.report.id)).size).toBe(1);

    const clicks = await Promise.all([1, 2, 3].map(() => hw.post(`/api/screenings/${id}/reports/patient_sheet/generate`)));
    expect(clicks.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    expect(reportRows(id).map((r) => [r.report_type, r.version])).toEqual([
      ['patient_sheet', 1],
      ['provider_chart', 1],
    ]);
    // Concurrent regenerations get distinct versions, in order.
    const regen = await Promise.all([1, 2].map(() => hw.post(`/api/screenings/${id}/reports/provider_chart/regenerate`)));
    expect(regen.map((r) => r.body.report.version).sort()).toEqual([2, 3]);
  });

  it('legacy released screenings without a sheet: backfilled once, released only, by the releasing clinician', async () => {
    const pt = await registeredPatient('legacy@test.local');
    await link(pt);
    const legacy = await releasedScreening(pt.recordId);
    const pending = await finishedScreening(pt.recordId);
    // As released before this change: no patient sheet row.
    ctx.db.prepare(`DELETE FROM reports WHERE screening_id = ?`).run(legacy);
    // The audit log is append-only: only entries after this point count.
    const auditMark = ctx.db.prepare(`SELECT max(id) FROM audit_logs`).pluck().get() as number;
    expect(releasedWithoutPatientSheet(ctx.db)).toEqual([legacy]);

    // The portal shows it as pending (the list has no sheet); a GET never generates one.
    expect((await pt.agent.get(`/api/screenings/${legacy}/reports`)).body.reports).toEqual([]);
    expect((await pt.agent.get(patientUrls(legacy).sheet)).status).toBe(404);
    expect(reportRows(legacy)).toEqual([]);

    const audit = createAuditService(ctx.db);
    expect(await backfillPatientSheets(ctx.db, ctx.config, audit)).toEqual({ generated: 1, failed: 0 });
    expect(reportRows(legacy)).toMatchObject([{ report_type: 'patient_sheet', generated_by: hwId }]);
    expect(reportRows(pending)).toEqual([]);
    expect(generatedAudits(legacy, auditMark)).toMatchObject([{ actorId: hwId, trigger: 'release-backfill' }]);
    expect((await pt.agent.get(patientUrls(legacy).sheet)).status).toBe(200);

    // Idempotent: a second start generates nothing.
    expect(await backfillPatientSheets(ctx.db, ctx.config, audit)).toEqual({ generated: 0, failed: 0 });
    expect(generatedAudits(legacy, auditMark)).toHaveLength(1);
  });
});

describe('patient information sheet wording', () => {
  const sheetText = (id: number) => {
    const row = ctx.db.prepare(`SELECT pdf_path FROM reports WHERE screening_id = ? AND report_type = 'patient_sheet'`).get(id) as { pdf_path: string };
    // PDFKit kerning splits words in the extracted text: compare without whitespace.
    return extractPdfText(row.pdf_path).replace(/\s+/g, '');
  };
  const sq = (phrase: string) => phrase.replace(/\s+/g, '');

  it('a development result (simulated AI) shows no result, no confidence and the prototype notice', async () => {
    const pt = await registeredPatient('dev@test.local');
    const id = await releasedScreening(pt.recordId); // test units use INFERENCE_MODE=mock
    const text = sheetText(id);
    expect(text).toContain(sq('research prototype'));
    expect(text).toContain(sq('not been clinically validated'));
    expect(text).toContain(sq(PATIENT_DEVELOPMENT_RESULT.slice(0, 40)));
    expect(text).not.toMatch(/Confidence/i);
    expect(text).not.toMatch(/Noreferral|Referralsuggested|Normal/);
    // The simulation flag stays in the header.
    expect(text).toContain(sq('SIMULATED RESULT'));
  });

  it('a real-input result shows plain wording without a confidence percentage or a "normal" verdict', async () => {
    const pt = await registeredPatient('real@test.local');
    const id = await finishedScreening(pt.recordId);
    // Synthetic provenance: as if the IMX219 + ONNX model produced it.
    ctx.db.prepare(`UPDATE ai_results SET provider = 'onnx', classification = 'normal' WHERE screening_id = ?`).run(id);
    ctx.db.prepare(`UPDATE screenings SET classification = 'normal' WHERE id = ?`).run(id);
    ctx.db.prepare(`UPDATE screening_images SET capture_source = 'raspberrypi' WHERE screening_id = ?`).run(id);
    await hw.post(`/api/screenings/${id}/release`);
    const text = sheetText(id);
    expect(text).toContain(sq('No referral suggested'));
    expect(text).toContain(sq('does not rule out eye disease'));
    expect(text).toContain(sq('not been clinically validated'));
    expect(text).not.toMatch(/Confidence|%/);
    expect(text).not.toContain(sq('Development result'));
    expect(text).not.toMatch(/Normal|noapparentabnormality/i);
  });
});
