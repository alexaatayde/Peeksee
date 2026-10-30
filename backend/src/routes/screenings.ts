import { Router } from 'express';
import type { RequestHandler } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import type { CameraService } from '../services/camera/index.js';
import type { GpioProvider } from '../services/gpio/index.js';
import type { ImageProcessingProvider } from '../services/imageProcessingService.js';
import type { Classification, InferenceProvider } from '../services/inferenceService.js';
import type { PrinterProvider } from '../services/printerService.js';
import {
  generateReport,
  getReport,
  listReports,
  REPORT_TYPE_TITLES,
  type ReportType,
} from '../services/reportService.js';
import { assertMayDistributeReport, assertPatientMaySeeResults, ENDED_STATUSES } from '../services/resultRelease.js';
import { emitScreeningEvent, emitUserEvent } from '../socket/events.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { createFileVault, type FileVault } from '../lib/fileVault.js';
import { patientIdFromPublic, publicPatient, withPatientUuid } from '../lib/publicIds.js';
import type { PatientRow } from '../services/patientService.js';
import { hasCareConsent } from '../services/consentService.js';

const createSchema = z.object({
  patientId: z.string().uuid('patientId must be the patient UUID'),
  laterality: z.enum(['od', 'os', 'unspecified']).default('unspecified'),
  /** Operator time spent on patient-ID entry before starting (ms). */
  patientIdEntryMs: z.number().int().min(0).max(600_000).optional(),
});

/** Patient Reports index: Released vs Pending (any non-cancelled screening
 *  whose results have not been released yet). 'completed' is accepted as an
 *  old name for 'released'. */
const listQuerySchema = z.object({
  q: z.string().max(120).optional(),
  status: z.enum(['released', 'completed', 'pending']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(8),
  sort: z.enum(['name', 'code', 'date']).default('date'),
});

const captureSchema = z.object({ eye: z.enum(['od', 'os']) });
const analyzeSchema = z.object({ eye: z.enum(['od', 'os']), seed: z.string().min(1).max(128).optional() });

/** :type path params are validated inline (the validate middleware covers body/query only). */
function parseReportType(value: string): ReportType {
  if (value === 'provider_chart' || value === 'patient_sheet') return value;
  throw new ApiError(400, 'VALIDATION', `Unknown report type: ${value}`);
}

const SCREENING_WRITE_ROLES = ['superadmin', 'admin', 'healthworker'];

export interface ScreeningRow {
  id: number;
  screening_code: string;
  patient_id: number;
  operator_id: number;
  laterality: string;
  status: string;
  classification: string | null;
  confidence: number | null;
  timings: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

function makeScreeningCode(db: Database.Database, patientId: number): string {
  const patient = db.prepare(`SELECT patient_code FROM patients WHERE id = ?`).get(patientId) as
    | { patient_code: string | null }
    | undefined;
  const prefix = patient?.patient_code ?? `P${patientId}`;
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  let code = `${prefix}_${stamp}`;
  let n = 1;
  while (db.prepare(`SELECT 1 FROM screenings WHERE screening_code = ?`).get(code)) {
    code = `${prefix}_${stamp}_${++n}`;
  }
  return code;
}

function getScreening(db: Database.Database, id: number): ScreeningRow {
  const row = db.prepare(`SELECT * FROM screenings WHERE id = ?`).get(id) as ScreeningRow | undefined;
  if (!row) throw Errors.notFound('Screening');
  return row;
}

function parseTimings(row: ScreeningRow): Record<string, number> {
  return JSON.parse(row.timings || '{}') as Record<string, number>;
}

/** Aggregate classification across eyes: referral > inconclusive > normal. */
const CLASS_SEVERITY: Record<Classification, number> = { normal: 0, inconclusive: 1, referral: 2 };

/** Saves a derived image under the captures dir. Filenames must match the
 *  capture-serving whitelist `^[a-f0-9-]{10,}\.(png|jpg|jpeg)$`, so the
 *  suffixes are hex-ish: -01 processed visual, -02 Grad-CAM overlay. */
function saveDerivedImage(vault: FileVault, dataDir: string, b64: string, suffix: '01' | '02'): string {
  const file = path.join(dataDir, 'captures', `${randomUUID()}-${suffix}.png`);
  vault.write(file, Buffer.from(b64, 'base64')); // encrypted at rest
  return file;
}

export function createScreeningsRouter(
  db: Database.Database,
  config: AppConfig,
  camera: CameraService,
  gpio: GpioProvider,
  imageProcessing: ImageProcessingProvider,
  inference: InferenceProvider,
  printer: PrinterProvider,
  audit: AuditService,
): Router {
  const router = Router();
  const vault = createFileVault(config);
  const { requireAuth, requireRole, requirePortal } = createAuthMiddleware(db, config);
  // Write routes are an operator route group: role checks first (unchanged),
  // then the portal claim (patient-portal sessions never reach them).
  const write: RequestHandler[] = [requireRole(...SCREENING_WRITE_ROLES), requirePortal('admin', 'healthworker')];

  /** Session start: select patient, confirm, choose eye → screenings row + timer. */
  router.post('/', ...write, validate(createSchema), (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const patient = db
      .prepare(`SELECT * FROM patients WHERE id = ? AND deleted_at IS NULL`)
      .get(patientIdFromPublic(db, body.patientId)) as
      | PatientRow
      | undefined;
    if (!patient) throw Errors.notFound('Patient');
    // RA 10173: no screening without recorded consent to screening and care.
    if (config.CONSENT_REQUIRED && !hasCareConsent(db, patient.id)) {
      throw new ApiError(409, 'CONSENT_REQUIRED', "Record the patient's consent to screening and care before starting.");
    }
    if (patient.status === 'archived') throw Errors.conflict('Archived patients cannot be screened');

    const code = makeScreeningCode(db, patient.id);
    const timings = { patient_id_entry: body.patientIdEntryMs ?? 0 };
    const result = db
      .prepare(
        `INSERT INTO screenings (screening_code, patient_id, operator_id, laterality, status, timings,
                                  created_by, updated_by, started_at)
         VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, datetime('now'))`,
      )
      .run(code, patient.id, req.user!.id, body.laterality, JSON.stringify(timings), req.user!.id, req.user!.id);
    const id = Number(result.lastInsertRowid);
    audit.log({
      actorId: req.user!.id,
      action: 'screening.started',
      entityType: 'screening',
      entityId: id,
      details: { patientId: patient.id, laterality: body.laterality },
    });
    emitScreeningEvent(id, 'screening:started', { laterality: body.laterality, patientId: patient.uuid });
    res.status(201).json({ screening: withPatientUuid(db, getScreening(db, id)), patient: publicPatient(patient) });
  });

  /** Patient Reports index: one row per screening (cancelled excluded), with
   *  search over patient name / ID / date and the per-status pill counts. */
  router.get('/', requirePortal('admin', 'healthworker'), validate(listQuerySchema, 'query'), (req, res) => {
    const query = req.query as unknown as z.infer<typeof listQuerySchema>;
    const where: string[] = [`s.status != 'cancelled'`, 'p.deleted_at IS NULL'];
    const args: unknown[] = [];
    if (query.q) {
      where.push(
        `(p.full_name LIKE ? COLLATE NOCASE OR p.patient_code LIKE ? COLLATE NOCASE OR s.screening_code LIKE ? COLLATE NOCASE
          OR date(s.created_at, 'localtime') LIKE ? OR strftime('%m/%d/%Y', s.created_at, 'localtime') LIKE ?)`,
      );
      const like = `%${query.q}%`;
      args.push(like, like, like, like, like);
    }
    const base = `FROM screenings s JOIN patients p ON p.id = s.patient_id WHERE ${where.join(' AND ')}`;
    const counts = db
      .prepare(
        `SELECT count(*) AS total,
                coalesce(sum(CASE WHEN s.status = 'released' THEN 1 ELSE 0 END), 0) AS released
         ${base}`,
      )
      .get(...args) as { total: number; released: number };
    const wantReleased = query.status === 'released' || query.status === 'completed';
    const statusClause = wantReleased
      ? ` AND s.status = 'released'`
      : query.status === 'pending'
        ? ` AND s.status != 'released'`
        : '';
    const orderBy =
      query.sort === 'name'
        ? 'p.full_name COLLATE NOCASE, s.created_at DESC'
        : query.sort === 'code'
          ? 'p.patient_code, s.created_at DESC'
          : 's.created_at DESC, s.id DESC';
    const rows = db
      .prepare(
        `SELECT s.id, s.status, s.laterality, s.classification, s.created_at AS createdAt,
                s.started_at AS startedAt, s.completed_at AS completedAt,
                p.uuid AS patientId, p.patient_code AS patientCode, p.full_name AS patientName
         ${base}${statusClause}
         ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      )
      .all(...args, query.pageSize, (query.page - 1) * query.pageSize);
    const pending = counts.total - counts.released;
    const total = wantReleased ? counts.released : query.status === 'pending' ? pending : counts.total;
    res.json({
      screenings: rows,
      total,
      page: query.page,
      pageSize: query.pageSize,
      // `completed` mirrors `released` for older clients.
      counts: { all: counts.total, released: counts.released, completed: counts.released, pending },
    });
  });

  /**
   * When the operator first pressed Capture in this session (ISO string), or
   * null before any capture. The live 150 s timer starts here. Read from the
   * append-only audit log because a retake deletes the earlier images; the
   * audit row is written when the capture finishes, so its captureMs is
   * subtracted to get the moment capture began.
   */
  function firstCaptureAt(screeningId: number): string | null {
    const row = db
      .prepare(
        `SELECT created_at, details FROM audit_logs
         WHERE entity_type = 'screening' AND entity_id = ? AND action = 'screening.image_captured'
         ORDER BY id LIMIT 1`,
      )
      .get(screeningId) as { created_at: string; details: string | null } | undefined;
    if (!row) return null;
    let captureMs = 0;
    try {
      captureMs = Number((JSON.parse(row.details ?? '{}') as { captureMs?: unknown }).captureMs) || 0;
    } catch {
      captureMs = 0;
    }
    const loggedAt = new Date(`${row.created_at.replace(' ', 'T')}Z`).getTime();
    return new Date(loggedAt - captureMs).toISOString();
  }

  router.get('/:id', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Patient role: own screening, Patient ID assigned, results released.
    assertPatientMaySeeResults(db, screening, req.user!);
    const images = db
      .prepare(`SELECT * FROM screening_images WHERE screening_id = ? ORDER BY captured_at, id`)
      .all(screening.id);
    const aiResults = db
      .prepare(`SELECT * FROM ai_results WHERE screening_id = ? ORDER BY created_at, id`)
      .all(screening.id);
    const patient = db.prepare(`SELECT * FROM patients WHERE id = ?`).get(screening.patient_id);
    const reports = listReports(db, screening.id);
    res.json({
      screening: withPatientUuid(db, screening),
      images,
      aiResults,
      reports,
      patient: patient ? publicPatient(patient as PatientRow) : null,
      firstCaptureAt: firstCaptureAt(screening.id),
    });
  });

  /**
   * Triple-shot capture through the LED sequence: operator confirms IR
   * alignment, then white light comes on for CAPTURE_SHOTS exposures
   * (temporal averaging input), then IR is restored. Progress is broadcast
   * per shot on the screening room. A new capture group for an eye replaces
   * the previous one (retake). GPIO/camera failure is a 503, never a crash.
   */
  router.post('/:id/capture', ...write, validate(captureSchema), asyncHandler(async (req, res) => {
    const { eye } = req.body as z.infer<typeof captureSchema>;
    const screening = getScreening(db, Number(req.params.id));
    if ((ENDED_STATUSES as readonly string[]).includes(screening.status)) {
      throw Errors.conflict('Screening has already ended');
    }

    const started = Date.now();
    const capturesDir = path.join(config.DATA_DIR, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });
    const group = randomUUID();

    const persist = (shot: { id: string; path: string; data?: Buffer; mime: string; width: number; height: number; provider: string; capturedAt: string }) => {
      const filename = shot.path.split(/[\\/]/).pop() ?? `${shot.id}.bin`;
      const targetPath = path.join(capturesDir, filename);
      // Encrypted at rest; a provider's temporary plaintext file is removed.
      if (shot.data) vault.write(targetPath, shot.data);
      else if (fs.existsSync(shot.path)) {
        vault.write(targetPath, fs.readFileSync(shot.path));
        fs.unlinkSync(shot.path);
      }
      return { ...shot, path: targetPath };
    };

    const shots: Awaited<ReturnType<CameraService['captureStill']>>[] = [];
    try {
      const { steps } = await gpio.runCaptureSequence(async () => {
        for (let i = 0; i < config.CAPTURE_SHOTS; i++) {
          const shot = await camera.captureStill();
          shots.push(shot);
          emitScreeningEvent(screening.id, 'screening:capture', {
            eye,
            shot: i + 1,
            of: config.CAPTURE_SHOTS,
          });
        }
        return shots[shots.length - 1];
      });
      const captureMs = Date.now() - started;

      // Replace any previous group for this eye (retake = capture again).
      const previous = db
        .prepare(`SELECT * FROM screening_images WHERE screening_id = ? AND eye = ? AND capture_group IS NOT NULL`)
        .all(screening.id, eye) as { image_path: string }[];
      const timings = parseTimings(screening);
      timings[`capture_${eye}`] = (timings[`capture_${eye}`] ?? 0) + captureMs;

      const savedShots = shots.map((shot) => persist(shot));
      const insert = db.transaction(() => {
        db.prepare(`DELETE FROM screening_images WHERE screening_id = ? AND eye = ? AND capture_group IS NOT NULL`).run(
          screening.id,
          eye,
        );
        const stmt = db.prepare(
          `INSERT INTO screening_images (screening_id, eye, image_path, shot_index, capture_group) VALUES (?, ?, ?, ?, ?)`,
        );
        savedShots.forEach((saved, i) => stmt.run(screening.id, eye, saved.path, i, group));
        db.prepare(
          `UPDATE screenings SET status = 'captured', timings = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(JSON.stringify(timings), req.user!.id, screening.id);
      });
      insert();
      for (const prev of previous) {
        if (fs.existsSync(prev.image_path)) fs.unlinkSync(prev.image_path);
      }
      audit.log({
        actorId: req.user!.id,
        action: 'screening.image_captured',
        entityType: 'screening',
        entityId: screening.id,
        details: { eye, shots: shots.length, provider: shots[0]?.provider, captureMs },
      });

      res.status(201).json({ image: { ...savedShots[0], eye }, shots: shots.length, group, steps, timings, captureMs });
    } catch (err) {
      // Remove any shots already written for this group before surfacing the error.
      for (const shot of shots) {
        const filename = shot.path.split(/[\\/]/).pop() ?? '';
        const targetPath = path.join(capturesDir, filename);
        if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      }
      const message = err instanceof Error ? err.message : 'Capture failed';
      emitScreeningEvent(screening.id, 'screening:failed', { eye, stage: 'capture', message });
      throw err;
    }
  }));

  /**
   * Analyze: run the preprocessing pipeline and inference over the eye's
   * latest capture group, persist to ai_results, update timings and the
   * screening aggregate, and broadcast progress/result/failure events.
   */
  router.post('/:id/analyze', ...write, validate(analyzeSchema), asyncHandler(async (req, res) => {
    const { eye, seed } = req.body as z.infer<typeof analyzeSchema>;
    const screening = getScreening(db, Number(req.params.id));
    if ((ENDED_STATUSES as readonly string[]).includes(screening.status)) {
      throw Errors.conflict('Screening has already ended');
    }

    const latestGroup = db
      .prepare(
        `SELECT capture_group FROM screening_images
         WHERE screening_id = ? AND eye = ? AND capture_group IS NOT NULL
         ORDER BY captured_at DESC, id DESC LIMIT 1`,
      )
      .get(screening.id, eye) as { capture_group: string } | undefined;
    if (!latestGroup) {
      throw Errors.conflict('Capture this eye before analyzing');
    }
    const shots = db
      .prepare(
        `SELECT image_path FROM screening_images WHERE screening_id = ? AND capture_group = ? ORDER BY shot_index`,
      )
      .all(screening.id, latestGroup.capture_group) as { image_path: string }[];
    const imagePaths = shots.map((s) => s.image_path);

    try {
      emitScreeningEvent(screening.id, 'screening:processing', { eye, stage: 'preprocessing' });
      const pre = await imageProcessing.preprocess(imagePaths, { seed });

      emitScreeningEvent(screening.id, 'screening:processing', { eye, stage: 'inference' });
      const result = await inference.infer({
        imagePaths,
        seed,
        gradCam: true,
        budgetMs: config.GRADCAM_BUDGET_MS,
      });

      const processedPath = saveDerivedImage(vault, config.DATA_DIR, result.processedImage.b64, '01');
      const gradCamPath = result.gradCam ? saveDerivedImage(vault, config.DATA_DIR, result.gradCam.b64, '02') : null;

      const timings = parseTimings(screening);
      timings[`preprocessing_${eye}`] = pre.elapsedMs;
      timings[`inference_${eye}`] = result.inferenceTimeMs;

      const insert = db.transaction(() => {
        const aiRes = db
          .prepare(
            `INSERT INTO ai_results (screening_id, eye, classification, confidence, inference_time_ms,
                                     model_version, provider, preprocess_time_ms, grad_cam_path,
                                     processed_image_path, seed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            screening.id,
            eye,
            result.classification,
            result.confidence,
            result.inferenceTimeMs,
            result.modelVersion,
            result.provider,
            pre.elapsedMs,
            gradCamPath,
            processedPath,
            result.seed,
          );
        // Aggregate across eyes: worst class wins.
        const rows = db
          .prepare(`SELECT classification FROM ai_results WHERE screening_id = ?`)
          .all(screening.id) as { classification: Classification }[];
        const worst = rows.reduce(
          (acc, r) => (CLASS_SEVERITY[r.classification] > CLASS_SEVERITY[acc] ? r.classification : acc),
          'normal' as Classification,
        );
        const latest = db
          .prepare(`SELECT confidence FROM ai_results WHERE screening_id = ? ORDER BY id DESC LIMIT 1`)
          .get(screening.id) as { confidence: number };
        db.prepare(
          `UPDATE screenings SET status = 'analyzed', classification = ?, confidence = ?, timings = ?,
                                  updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(worst, latest.confidence, JSON.stringify(timings), req.user!.id, screening.id);
        return Number(aiRes.lastInsertRowid);
      });
      const aiResultId = insert();

      audit.log({
        actorId: req.user!.id,
        action: 'ai.inference_completed',
        entityType: 'screening',
        entityId: screening.id,
        details: {
          aiResultId,
          eye,
          classification: result.classification,
          provider: result.provider,
          inferenceTimeMs: result.inferenceTimeMs,
        },
      });
      emitScreeningEvent(screening.id, 'screening:result', {
        eye,
        classification: result.classification,
        confidence: result.confidence,
        hasHeatmap: gradCamPath !== null,
        modelVersion: result.modelVersion,
        provider: result.provider,
      });

      res.status(201).json({
        result: {
          id: aiResultId,
          eye,
          classification: result.classification,
          confidence: result.confidence,
          inferenceTimeMs: result.inferenceTimeMs,
          modelVersion: result.modelVersion,
          provider: result.provider,
          preprocessTimeMs: pre.elapsedMs,
          hasHeatmap: gradCamPath !== null,
          seed: result.seed,
        },
        screening: getScreening(db, screening.id),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Analysis failed';
      emitScreeningEvent(screening.id, 'screening:failed', {
        eye,
        stage: 'analysis',
        code: (err as { code?: string }).code ?? 'ANALYSIS_FAILED',
        message,
      });
      throw err;
    }
  }));

  /** Finish: the session ends and its results wait for review
   *  (pending_review); patients see nothing until they are released. */
  router.post('/:id/finish', ...write, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    if ((ENDED_STATUSES as readonly string[]).includes(screening.status)) {
      throw Errors.conflict('Screening has already ended');
    }
    const timings = parseTimings(screening);
    timings.total = screening.started_at ? Date.now() - new Date(screening.started_at + 'Z').getTime() : 0;
    db.prepare(
      `UPDATE screenings SET status = 'pending_review', timings = ?, completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    ).run(JSON.stringify(timings), screening.id);
    audit.log({ actorId: req.user!.id, action: 'screening.completed', entityType: 'screening', entityId: screening.id });
    emitScreeningEvent(screening.id, 'screening:completed', { status: 'pending_review' });
    res.json({ screening: withPatientUuid(db, getScreening(db, screening.id)) });
  });

  router.post('/:id/cancel', ...write, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    if ((ENDED_STATUSES as readonly string[]).includes(screening.status)) {
      throw Errors.conflict('Screening has already ended');
    }
    const timings = parseTimings(screening);
    timings.total = screening.started_at ? Date.now() - new Date(screening.started_at + 'Z').getTime() : 0;
    db.prepare(
      `UPDATE screenings SET status = 'cancelled', timings = ?, completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    ).run(JSON.stringify(timings), screening.id);
    audit.log({ actorId: req.user!.id, action: 'screening.cancelled', entityType: 'screening', entityId: screening.id });
    // Stale open tabs learn the session ended.
    emitScreeningEvent(screening.id, 'screening:stale', { reason: 'cancelled' });
    res.json({ screening: withPatientUuid(db, getScreening(db, screening.id)) });
  });

  /**
   * Release results: a reviewer confirms a pending_review screening and its
   * results (and PDFs) become visible to the patient. Audit-logged with the
   * actor and time; reviewed_by / reviewed_at record the same.
   *
   * Post-release corrections (_v1 → _v2) are NOT decided yet. They would plug
   * in here (e.g. an "unrelease"/"amend" transition) and in the report
   * regenerate route below, which today re-renders a released report in place
   * (reports.version + 1) without any patient-facing change history.
   */
  router.post('/:id/release', ...write, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    if (screening.status !== 'pending_review') {
      throw Errors.conflict(
        screening.status === 'released' ? 'Results have already been released' : 'Only finished screenings awaiting review can be released',
      );
    }
    db.prepare(
      `UPDATE screenings
       SET status = 'released', reviewed_by = ?, reviewed_at = datetime('now'), updated_by = ?, updated_at = datetime('now')
       WHERE id = ? AND status = 'pending_review'`,
    ).run(req.user!.id, req.user!.id, screening.id);
    audit.log({
      actorId: req.user!.id,
      action: 'screening.released',
      entityType: 'screening',
      entityId: screening.id,
      details: { patientId: screening.patient_id, screeningCode: screening.screening_code },
    });
    const released = getScreening(db, screening.id);
    emitScreeningEvent(screening.id, 'screening:released', { status: 'released' });
    // The patient portal refreshes on this (patient's personal room).
    const owner = db.prepare(`SELECT user_id FROM patients WHERE id = ?`).get(screening.patient_id) as
      | { user_id: number | null }
      | undefined;
    if (owner?.user_id) emitUserEvent(owner.user_id, 'screening:released', { screeningId: screening.id });
    res.json({ screening: withPatientUuid(db, released) });
  });

  router.get('/:id/timings', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Timing data is part of the results: same patient gate (this also adds
    // the own-screening check this route was missing).
    assertPatientMaySeeResults(db, screening, req.user!);
    const timings = parseTimings(screening);
    const elapsed = screening.started_at ? Date.now() - new Date(screening.started_at + 'Z').getTime() : 0;
    res.json({ timings, elapsedMs: Math.max(0, elapsed), budgetMs: 150_000, totalMs: timings.total ?? null });
  });

  /* ------------------------------------------------------------ reports --- */

  router.get('/:id/reports', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Patients see reports only once the results are released.
    assertPatientMaySeeResults(db, screening, req.user!);
    const reports = listReports(db, screening.id).map((r) => {
      const lastJob = db
        .prepare(`SELECT status, job_ref, created_at FROM print_jobs WHERE report_id = ? ORDER BY id DESC LIMIT 1`)
        .get(r.id);
      return { ...r, title: REPORT_TYPE_TITLES[r.report_type], lastPrint: lastJob ?? null };
    });
    res.json({ reports });
  });

  router.post('/:id/reports/:type/generate', ...write, asyncHandler(async (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    const type = parseReportType(req.params.type);
    // Idempotent: an existing report is returned unchanged (regenerate is the
    // explicit re-render path).
    const existing = getReport(db, screening.id, type);
    if (existing && fs.existsSync(existing.pdf_path)) {
      res.status(200).json({ report: existing, regenerated: false });
      return;
    }
    const { report } = await generateReport(db, config, screening.id, type, req.user!.id);
    audit.log({
      actorId: req.user!.id,
      action: 'report.generated',
      entityType: 'screening',
      entityId: screening.id,
      details: { reportId: report.id, reportType: type, reference: report.reference, version: report.version },
    });
    res.status(201).json({ report, regenerated: false });
  }));

  // Post-release corrections plug-in point (undecided): regenerating a
  // released screening's report currently replaces the PDF the patient sees.
  router.post('/:id/reports/:type/regenerate', ...write, asyncHandler(async (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    const type = parseReportType(req.params.type);
    const { report } = await generateReport(db, config, screening.id, type, req.user!.id);
    audit.log({
      actorId: req.user!.id,
      action: 'report.regenerated',
      entityType: 'screening',
      entityId: screening.id,
      details: { reportId: report.id, reportType: type, reference: report.reference, version: report.version },
    });
    res.status(201).json({ report, regenerated: true });
  }));

  router.get('/:id/reports/:type/pdf', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Patients get PDFs only once the results are released.
    assertPatientMaySeeResults(db, screening, req.user!);
    const type = parseReportType(req.params.type);
    const report = getReport(db, screening.id, type);
    if (!report || !fs.existsSync(report.pdf_path)) throw Errors.notFound('Report');
    const download = req.query.download === '1';
    if (download) {
      // Downloading is exporting: blocked until release when it shows a result.
      assertMayDistributeReport(db, screening);
      audit.log({
        actorId: req.user!.id,
        action: 'report.exported',
        entityType: 'screening',
        entityId: screening.id,
        details: { reportId: report.id, reportType: type, reference: report.reference },
      });
      // Decrypted in memory only.
      res.attachment(path.basename(report.pdf_path)).type('application/pdf').send(vault.read(report.pdf_path));
    } else {
      res.type('application/pdf').send(vault.read(report.pdf_path));
    }
  });

  router.post('/:id/reports/:type/print', ...write, asyncHandler(async (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    assertMayDistributeReport(db, screening);
    const type = parseReportType(req.params.type);
    let report = getReport(db, screening.id, type);
    if (!report) {
      const generated = await generateReport(db, config, screening.id, type, req.user!.id);
      report = generated.report;
      audit.log({
        actorId: req.user!.id,
        action: 'report.generated',
        entityType: 'screening',
        entityId: screening.id,
        details: { reportId: report.id, reportType: type, reference: report.reference, version: report.version },
      });
    }
    const job = db
      .prepare(`INSERT INTO print_jobs (report_id, status, printer, requested_by) VALUES (?, 'queued', ?, ?)`)
      .run(report.id, config.PRINTER_NAME || 'default', req.user!.id);
    const jobId = Number(job.lastInsertRowid);
    try {
      // The PDF is decrypted in memory and streamed to the printer (no plaintext file).
      const printed = await printer.print({ pdfData: vault.read(report.pdf_path), jobName: report.reference });
      db.prepare(`UPDATE print_jobs SET status = 'printed', job_ref = ?, completed_at = datetime('now') WHERE id = ?`).run(
        printed.jobId,
        jobId,
      );
      audit.log({
        actorId: req.user!.id,
        action: 'report.printed',
        entityType: 'screening',
        entityId: screening.id,
        details: { reportId: report.id, reportType: type, printJobId: jobId, jobRef: printed.jobId },
      });
      res.status(201).json({ printJob: { id: jobId, status: 'printed', jobRef: printed.jobId } });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Print failed';
      db.prepare(`UPDATE print_jobs SET status = 'failed', error = ?, completed_at = datetime('now') WHERE id = ?`).run(
        message,
        jobId,
      );
      audit.log({
        actorId: req.user!.id,
        action: 'report.print_failed',
        entityType: 'screening',
        entityId: screening.id,
        details: { reportId: report.id, reportType: type, printJobId: jobId },
      });
      throw err;
    }
  }));

  return router;
}
