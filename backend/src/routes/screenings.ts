import express, { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { getPortalSettings } from '../services/portalSettings.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import type { CameraService, CaptureResult, StillSource } from '../services/camera/index.js';
import { createUploadedFrameSource, type BrowserCameraSource } from '../services/camera/uploaded.js';
import type { GpioProvider } from '../services/gpio/index.js';
import type { ImageProcessingProvider } from '../services/imageProcessingService.js';
import type { InferenceProvider } from '../services/inferenceService.js';
import type { PrinterProvider } from '../services/printerService.js';
import {
  ensureReleasedPatientSheet,
  ensureReport,
  generateReport,
  getReport,
  listReports,
  REPORT_TYPE_TITLES,
  type ReportType,
} from '../services/reportService.js';
import {
  assertPatientMayOpenReportType,
  patientReports,
  patientScreeningView,
} from '../services/patientReportAccess.js';
import {
  assertMayDistributeReport,
  assertPatientMaySeeResults,
  assertReleasable,
  ENDED_STATUSES,
  CAMERA_ONLY_RELEASE_MESSAGE,
  hasCameraOnlyCapture,
  nonClinicalReasons,
} from '../services/resultRelease.js';
import { emitScreeningEvent, emitUserEvent } from '../socket/events.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { createFileVault, type FileVault } from '../lib/fileVault.js';
import { patientIdFromPublic, publicPatient, withPatientUuid } from '../lib/publicIds.js';
import type { PatientRow } from '../services/patientService.js';
import { hasCareConsent } from '../services/consentService.js';
import { appointmentHasScreening, assertScreenableAppointment } from '../services/appointmentService.js';
import { emitAppointmentScreening } from '../socket/appointmentEvents.js';
import {
  aiResultsWithCurrent,
  releaseEligibility,
  screeningResultSummary,
  storeCurrentAggregate,
  withCurrentResult,
} from '../services/currentResults.js';

const createSchema = z.object({
  patientId: z.string().uuid('patientId must be the patient UUID'),
  laterality: z.enum(['od', 'os', 'unspecified']).default('unspecified'),
  /** Operator time spent on patient-ID entry before starting (ms). */
  patientIdEntryMs: z.number().int().min(0).max(600_000).optional(),
  /** Started from this appointment (Appointments → Start Screening). Omitted = walk-in. */
  appointmentId: z.number().int().positive().optional(),
  /** Idempotency key for this one intended start (audit B3), stored in
   *  screenings.client_uuid. A resent request with the same key returns the
   *  session it created instead of creating another. Optional for older clients. */
  requestId: z.string().uuid('requestId must be a UUID').optional(),
});

/** Unfinished sessions (still being worked on). ENDED_STATUSES are the rest. */
const ACTIVE_STATUSES = ['in_progress', 'captured', 'analyzed'] as const;
const ACTIVE_SQL = `status IN (${ACTIVE_STATUSES.map((st) => `'${st}'`).join(', ')})`;

const activeScreeningExists = (existing: { id: number; status: string; appointment_id: number | null } | null) =>
  new ApiError(
    409,
    'ACTIVE_SCREENING_EXISTS',
    'This patient already has an unfinished screening session, so a second one was not started. Open it to continue, or finish or cancel it first.',
    existing ? { screeningId: existing.id, status: existing.status, fromAppointment: existing.appointment_id !== null } : { screeningId: null },
  );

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
/** Browser frames (dev): base64 JPEG/PNG, one per exposure. */
const captureUploadSchema = z.object({
  eye: z.enum(['od', 'os']),
  source: z.enum(['webcam', 'test-image']),
  frames: z
    .array(z.object({ mime: z.enum(['image/jpeg', 'image/png']), data: z.string().min(1).max(12_000_000) }))
    .min(1)
    .max(5),
});
/** 5 frames × 8 MB decoded, as base64, plus slack. */
export const CAPTURE_UPLOAD_LIMIT = '56mb';
/** Path of the browser-upload capture route (the app-wide JSON parser skips it). */
export const CAPTURE_UPLOAD_PATH = /^\/api\/screenings\/\d+\/capture-upload\/?$/;
const analyzeSchema = z.object({ eye: z.enum(['od', 'os']), seed: z.string().min(1).max(128).optional() });

/** :type path params are validated inline (the validate middleware covers body/query only). */
function parseReportType(value: string): ReportType {
  if (value === 'provider_chart' || value === 'patient_sheet') return value;
  throw new ApiError(400, 'VALIDATION', `Unknown report type: ${value}`);
}

const SCREENING_WRITE_ROLES = ['superadmin', 'admin', 'healthworker'];

/** screening_images.capture_source (migrations 013, 025). Only 'raspberrypi' is a clinical fundus
 *  capture; 'pi-camera-only' is the real IMX219 without illumination (Development / Not for clinical use). */
type CaptureSource = 'raspberrypi' | 'pi-camera-only' | 'mock' | BrowserCameraSource;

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
  /** Migration 023: the appointment this screening was started from; null = walk-in. */
  appointment_id: number | null;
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
  /** Re-checked inside write transactions (concurrent finish/release). */
  const assertNotEnded = (screeningId: number) => {
    const { status } = db.prepare(`SELECT status FROM screenings WHERE id = ?`).get(screeningId) as { status: string };
    if ((ENDED_STATUSES as readonly string[]).includes(status)) throw Errors.conflict('Screening has already ended');
  };
  /** Staff: the appointment this screening was started from (null = walk-in).
   *  Shown whatever the appointment's status is now — the link is permanent. */
  const appointmentOf = (screening: ScreeningRow) =>
    screening.appointment_id == null
      ? null
      : ((db
          .prepare(`SELECT id, scheduled_at AS scheduledAt, ends_at AS endsAt, status FROM appointments WHERE id = ?`)
          .get(screening.appointment_id) as { id: number; scheduledAt: string; endsAt: string | null; status: string } | undefined) ??
        null);
  /** Outbound screening row: patient UUID + the current (not stored) result (services/currentResults.ts). */
  const publicScreening = (row: ScreeningRow) => withPatientUuid(db, withCurrentResult(db, row));

  /** Session start: select patient, confirm, choose eye → screenings row + timer.
   *  With `appointmentId` the screening belongs to that appointment: same
   *  patient, Confirmed, no live screening yet (appointmentService
   *  assertScreenableAppointment). The appointment's status is not touched.
   *
   *  Duplicate protection (audit B3), all in one transaction:
   *   - `requestId` replay: the same key returns the session it already
   *     created (200, `replayed: true`; no new row, audit entry or event).
   *     The key used with a different patient, appointment, eye or operator
   *     is refused (409 REQUEST_ID_REUSED).
   *   - one active session per patient: while a session is in_progress /
   *     captured / analyzed, any new start — walk-in or from an appointment —
   *     is refused with 409 ACTIVE_SCREENING_EXISTS and the session to resume.
   *  Database guards behind both: client_uuid UNIQUE, migration 023's
   *  per-appointment index and migration 024's one-active triggers. */
  router.post('/', ...write, validate(createSchema), (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const patientId = patientIdFromPublic(db, body.patientId);
    const appointmentId = body.appointmentId ?? null;
    /** The session this requestId already created, or null. Throws when the key was used for something else. */
    const replayOf = (): ScreeningRow | null => {
      if (!body.requestId) return null;
      const earlier = db.prepare(`SELECT * FROM screenings WHERE client_uuid = ?`).get(body.requestId) as
        | (ScreeningRow & { created_by: number | null })
        | undefined;
      if (!earlier) return null;
      if (
        earlier.patient_id !== patientId ||
        earlier.appointment_id !== appointmentId ||
        earlier.laterality !== body.laterality ||
        earlier.created_by !== req.user!.id
      ) {
        throw new ApiError(409, 'REQUEST_ID_REUSED', 'This start request was already used for a different screening. Reload the page and try again.');
      }
      return earlier;
    };
    const outcome = db.transaction(() => {
      const patient = db.prepare(`SELECT * FROM patients WHERE id = ? AND deleted_at IS NULL`).get(patientId) as
        | PatientRow
        | undefined;
      if (!patient) throw Errors.notFound('Patient');
      // A retry of a start that already succeeded (lost response, double click):
      // the original answer, whatever has happened to the session since.
      const replayed = replayOf();
      if (replayed) return { id: replayed.id, patient, replayed: true };
      // RA 10173: no screening without recorded consent to screening and care.
      if (config.CONSENT_REQUIRED && !hasCareConsent(db, patient.id)) {
        throw new ApiError(409, 'CONSENT_REQUIRED', "Record the patient's consent to screening and care before starting.");
      }
      if (patient.status === 'archived') throw Errors.conflict('Archived patients cannot be screened');
      if (body.appointmentId !== undefined) assertScreenableAppointment(db, body.appointmentId, patient.id);
      // One unfinished session per patient, whichever entry point (newest first if older data holds several).
      const active = db
        .prepare(`SELECT id, status, appointment_id FROM screenings WHERE patient_id = ? AND ${ACTIVE_SQL} ORDER BY id DESC LIMIT 1`)
        .get(patient.id) as { id: number; status: string; appointment_id: number | null } | undefined;
      if (active) throw activeScreeningExists(active);

      const code = makeScreeningCode(db, patient.id);
      const timings = { patient_id_entry: body.patientIdEntryMs ?? 0 };
      let result: Database.RunResult;
      try {
        result = db
          .prepare(
            `INSERT INTO screenings (screening_code, patient_id, operator_id, laterality, status, timings,
                                      created_by, updated_by, started_at, appointment_id, client_uuid)
             VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?, datetime('now'), ?, ?)`,
          )
          .run(
            code,
            patient.id,
            req.user!.id,
            body.laterality,
            JSON.stringify(timings),
            req.user!.id,
            req.user!.id,
            appointmentId,
            body.requestId ?? null,
          );
      } catch (err) {
        if (err instanceof Error && /UNIQUE constraint failed: screenings\.appointment_id/.test(err.message)) {
          throw appointmentHasScreening(null);
        }
        if (err instanceof Error && /ACTIVE_SCREENING_EXISTS/.test(err.message)) throw activeScreeningExists(null);
        if (err instanceof Error && /UNIQUE constraint failed: screenings\.client_uuid/.test(err.message)) {
          throw new ApiError(409, 'REQUEST_ID_REUSED', 'This start request was already used. Reload the page and try again.');
        }
        throw err;
      }
      const id = Number(result.lastInsertRowid);
      audit.log({
        actorId: req.user!.id,
        action: 'screening.started',
        entityType: 'screening',
        entityId: id,
        details: {
          patientId: patient.id,
          laterality: body.laterality,
          ...(body.appointmentId !== undefined ? { appointmentId: body.appointmentId } : {}),
        },
      });
      return { id, patient, replayed: false };
    })();
    const { id, patient } = outcome;
    if (outcome.replayed) {
      res.json({ screening: publicScreening(getScreening(db, id)), patient: publicPatient(patient), replayed: true });
      return;
    }
    emitScreeningEvent(id, 'screening:started', { laterality: body.laterality, patientId: patient.uuid });
    emitAppointmentScreening(db, id);
    res.status(201).json({ screening: publicScreening(getScreening(db, id)), patient: publicPatient(patient) });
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
      .all(...args, query.pageSize, (query.page - 1) * query.pageSize)
      .map((row) => {
        const r = row as { id: number; classification: string | null };
        return { ...r, classification: screeningResultSummary(db, r.id).classification };
      });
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

  /** CR2 eligibility, plus the camera-only rule POST /release also applies
   *  (camera-only captures are never releasable), so the UI disables Release
   *  and says why up front. Other provenance checks stay at POST /release. */
  function releaseCheck(screeningId: number) {
    const eligibility = releaseEligibility(db, screeningId);
    if (!eligibility.eligible || !hasCameraOnlyCapture(db, screeningId)) return eligibility;
    return { ...eligibility, eligible: false, code: 'NOT_CLINICAL_RESULT' as const, message: CAMERA_ONLY_RELEASE_MESSAGE };
  }

  router.get('/:id', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Patient role: own screening, Patient ID assigned, results released.
    assertPatientMaySeeResults(db, screening, req.user!);
    if (req.user!.role === 'patient') {
      // Patients: whitelisted screening fields and the patient information
      // sheet only. No images, AI runs, file paths, token hashes or provider
      // chart (services/patientReportAccess.ts).
      const owner = db.prepare(`SELECT * FROM patients WHERE id = ?`).get(screening.patient_id);
      res.json({
        screening: patientScreeningView(publicScreening(screening)),
        reports: patientReports(listReports(db, screening.id)),
        patient: owner ? publicPatient(owner as PatientRow) : null,
        // Empty = real IMX219 captures analyzed by the real model.
        nonClinical: nonClinicalReasons(db, screening.id),
      });
      return;
    }
    const images = db
      .prepare(`SELECT * FROM screening_images WHERE screening_id = ? ORDER BY captured_at, id`)
      .all(screening.id);
    // Full history (audit); `current` marks the result each display must use.
    const aiResults = aiResultsWithCurrent(db, screening.id);
    const patient = db.prepare(`SELECT * FROM patients WHERE id = ?`).get(screening.patient_id);
    const reports = listReports(db, screening.id);
    res.json({
      screening: publicScreening(screening),
      images,
      aiResults,
      reports,
      patient: patient ? publicPatient(patient as PatientRow) : null,
      firstCaptureAt: firstCaptureAt(screening.id),
      // Empty = real IMX219 captures analyzed by the real model.
      nonClinical: nonClinicalReasons(db, screening.id),
      // Staff only (patients returned above): whether Release is available and, if not, why (same check as POST /release).
      releaseEligibility: releaseCheck(screening.id),
      appointment: appointmentOf(screening),
    });
  });

  /**
   * Triple-shot capture through the LED sequence: operator confirms IR
   * alignment, then white light comes on for CAPTURE_SHOTS exposures
   * (temporal averaging input), then IR is restored. Progress is broadcast
   * per shot on the screening room. A new capture group for an eye replaces
   * the previous one (retake). GPIO/camera failure is a 503, never a crash.
   *
   * Shared by both capture routes: `source` is the unit camera (mock or
   * Raspberry Pi provider) or browser-uploaded frames (development only).
   */
  async function captureEye(
    req: Request,
    res: Response,
    eye: 'od' | 'os',
    source: StillSource,
    captureSource: CaptureSource,
  ): Promise<void> {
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

    const shots: CaptureResult[] = [];
    // Camera-only development captures run NO illumination sequence: GPIO is
    // never touched and no LED step is simulated. Same triple shot, grouping
    // and encrypted storage as every other source.
    const illuminated = captureSource !== 'pi-camera-only';
    try {
      const takeShots = async () => {
        for (let i = 0; i < config.CAPTURE_SHOTS; i++) {
          const shot = await source.captureStill();
          shots.push(shot);
          emitScreeningEvent(screening.id, 'screening:capture', {
            eye,
            shot: i + 1,
            of: config.CAPTURE_SHOTS,
          });
        }
        return shots[shots.length - 1];
      };
      let steps: string[] = [];
      if (illuminated) ({ steps } = await gpio.runCaptureSequence(takeShots));
      else await takeShots();
      const captureMs = Date.now() - started;

      // Replace any previous group for this eye (retake = capture again).
      const previous = db
        .prepare(`SELECT * FROM screening_images WHERE screening_id = ? AND eye = ? AND capture_group IS NOT NULL`)
        .all(screening.id, eye) as { image_path: string }[];
      const timings = parseTimings(screening);
      timings[`capture_${eye}`] = (timings[`capture_${eye}`] ?? 0) + captureMs;

      const savedShots = shots.map((shot) => persist(shot));
      const insert = db.transaction(() => {
        // The capture took time: the session may have been finished or released meanwhile.
        assertNotEnded(screening.id);
        db.prepare(`DELETE FROM screening_images WHERE screening_id = ? AND eye = ? AND capture_group IS NOT NULL`).run(
          screening.id,
          eye,
        );
        const stmt = db.prepare(
          `INSERT INTO screening_images (screening_id, eye, image_path, shot_index, capture_group, capture_source)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        savedShots.forEach((saved, i) => stmt.run(screening.id, eye, saved.path, i, group, captureSource));
        db.prepare(
          `UPDATE screenings SET status = 'captured', timings = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(JSON.stringify(timings), req.user!.id, screening.id);
        // A retake supersedes this eye's earlier results (kept for audit).
        storeCurrentAggregate(db, screening.id);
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
        details: {
          eye,
          shots: shots.length,
          provider: shots[0]?.provider,
          source: captureSource,
          captureMs,
          illumination: illuminated ? 'led-sequence' : 'none',
        },
      });

      res.status(201).json({
        image: { ...savedShots[0], eye, captureSource },
        shots: shots.length,
        group,
        steps,
        timings,
        captureMs,
        captureSource,
        illumination: illuminated ? 'led-sequence' : 'none',
        // Only the IMX219 with its LED illumination is a clinical capture.
        clinical: captureSource === 'raspberrypi',
      });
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
  }

  /**
   * Where a unit-camera capture is recorded as coming from. A real Pi camera
   * counts as the clinical 'raspberrypi' source only together with real LED
   * illumination; camera-only mode — or a Pi camera whose LEDs are not driven
   * by real GPIO — is stored as 'pi-camera-only' (never silently clinical).
   */
  function unitCaptureSource(): CaptureSource {
    if (camera.mode === 'pi-camera-only') return 'pi-camera-only';
    if (camera.mode === 'raspberrypi' && gpio.mode !== 'raspberrypi') return 'pi-camera-only';
    return camera.mode;
  }

  /** Capture with the unit camera (HARDWARE_MODE provider: mock, Raspberry Pi IMX219, or camera-only). */
  router.post('/:id/capture', ...write, validate(captureSchema), asyncHandler(async (req, res) => {
    const { eye } = req.body as z.infer<typeof captureSchema>;
    await captureEye(req, res, eye, camera, unitCaptureSource());
  }));

  /**
   * Capture with frames taken in the operator's browser (Mac webcam or a
   * test image). Development only: refused unless HARDWARE_MODE=mock, so a
   * production unit only ever stores images from its own IMX219 camera.
   * The body is parsed here (after the auth checks) with a larger limit than
   * the app-wide 1 MB JSON parser, which skips this path.
   */
  router.post(
    '/:id/capture-upload',
    ...write,
    (_req, _res, next) => {
      if (config.HARDWARE_MODE !== 'mock') {
        next(new ApiError(403, 'BROWSER_CAMERA_DISABLED', 'Browser camera capture is only available in development (HARDWARE_MODE=mock)'));
        return;
      }
      next();
    },
    express.json({ limit: CAPTURE_UPLOAD_LIMIT }),
    validate(captureUploadSchema),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof captureUploadSchema>;
      if (body.frames.length !== config.CAPTURE_SHOTS) {
        throw new ApiError(400, 'INVALID_FRAME', `Expected ${config.CAPTURE_SHOTS} frames, got ${body.frames.length}`);
      }
      // Validates every frame before any LED or database change.
      const source = createUploadedFrameSource(body.frames);
      await captureEye(req, res, body.eye, source, body.source);
    }),
  );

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
        // Inference took time: never add a result to a session finished or released meanwhile.
        assertNotEnded(screening.id);
        const aiRes = db
          .prepare(
            `INSERT INTO ai_results (screening_id, eye, classification, confidence, inference_time_ms,
                                     model_version, provider, preprocess_time_ms, grad_cam_path,
                                     processed_image_path, seed, capture_group)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            latestGroup.capture_group,
          );
        db.prepare(
          `UPDATE screenings SET status = 'analyzed', timings = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
        ).run(JSON.stringify(timings), req.user!.id, screening.id);
        // Aggregate over the CURRENT result per eye only (services/currentResults.ts).
        storeCurrentAggregate(db, screening.id);
        return Number(aiRes.lastInsertRowid);
      });
      let aiResultId: number;
      try {
        aiResultId = insert();
      } catch (err) {
        // Not saved (e.g. the session ended meanwhile): drop the derived images too.
        for (const file of [processedPath, gradCamPath]) if (file && fs.existsSync(file)) fs.unlinkSync(file);
        throw err;
      }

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
        screening: publicScreening(getScreening(db, screening.id)),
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
    emitAppointmentScreening(db, screening.id);
    res.json({ screening: publicScreening(getScreening(db, screening.id)) });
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
    emitAppointmentScreening(db, screening.id);
    res.json({ screening: publicScreening(getScreening(db, screening.id)) });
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
  router.post('/:id/release', ...write, asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    // Every check and the status change run in ONE transaction against the
    // current database state, so a retake or analysis that lands in between
    // can't slip an ineligible screening through (audit CR2). A rejected
    // release changes nothing: no status, no audit row, no events, no print.
    const screening = db.transaction(() => {
      const current = getScreening(db, id);
      if (current.status !== 'pending_review') {
        throw Errors.conflict(
          current.status === 'released' ? 'Results have already been released' : 'Only finished screenings awaiting review can be released',
        );
      }
      // A current AI result for every screened eye (services/currentResults.ts).
      const eligibility = releaseEligibility(db, current.id);
      if (!eligibility.eligible) {
        throw new ApiError(409, 'RELEASE_NOT_ELIGIBLE', eligibility.message!, { eyes: eligibility.eyes });
      }
      // Simulated AI or development captures never reach a patient on a production unit.
      assertReleasable(db, current.id, config.NODE_ENV);
      const changed = db
        .prepare(
          `UPDATE screenings
           SET status = 'released', reviewed_by = ?, reviewed_at = datetime('now'), updated_by = ?, updated_at = datetime('now')
           WHERE id = ? AND status = 'pending_review'`,
        )
        .run(req.user!.id, req.user!.id, current.id).changes;
      if (changed !== 1) throw Errors.conflict('This screening changed while it was being released. Reload and try again.');
      audit.log({
        actorId: req.user!.id,
        action: 'screening.released',
        entityType: 'screening',
        entityId: current.id,
        details: { patientId: current.patient_id, screeningCode: current.screening_code },
      });
      return current;
    })();
    const released = getScreening(db, screening.id);
    emitScreeningEvent(screening.id, 'screening:released', { status: 'released' });
    emitAppointmentScreening(db, screening.id);
    // The patient portal refreshes on this (patient's personal room).
    const owner = db.prepare(`SELECT user_id FROM patients WHERE id = ?`).get(screening.patient_id) as
      | { user_id: number | null }
      | undefined;
    // The patient information sheet is part of the authorized release: it is
    // generated here, after the release committed, so the patient has a
    // report to open (the provider chart is staff-only). Idempotent and
    // serialized with any other generation of the same report. A failure
    // never undoes the release; it is audited and staff can generate the
    // sheet from the results page.
    let patientSheet: 'ready' | 'failed' = 'ready';
    try {
      const sheet = await ensureReleasedPatientSheet(db, config, screening.id);
      if (sheet?.generated) auditPatientSheet(sheet.report, req.user!.id, 'release');
    } catch {
      patientSheet = 'failed';
      audit.log({
        actorId: req.user!.id,
        action: 'report.generation_failed',
        entityType: 'screening',
        entityId: screening.id,
        details: { reportType: 'patient_sheet', trigger: 'release' },
      });
    }
    if (owner?.user_id) emitUserEvent(owner.user_id, 'screening:released', { screeningId: screening.id });
    res.json({ screening: publicScreening(released), patientSheet });
    // System Settings → "Auto-print after release": after the answer, never blocking or
    // failing the release. Outcomes are real print jobs (printed / failed) in the queue.
    if (getPortalSettings(db).autoPrintAfterRelease) {
      void printReport(screening.id, 'patient_sheet', req.user!.id, 'auto').catch(() => undefined);
    }
  }));

  function auditPatientSheet(
    report: { id: number; screening_id: number; reference: string; version: number },
    actorId: number | null,
    trigger: 'release',
  ) {
    audit.log({
      actorId,
      action: 'report.generated',
      entityType: 'screening',
      entityId: report.screening_id,
      details: { reportId: report.id, reportType: 'patient_sheet', reference: report.reference, version: report.version, trigger },
    });
  }

  router.get('/:id/timings', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Timing data is part of the results: same patient gate (this also adds
    // the own-screening check this route was missing).
    assertPatientMaySeeResults(db, screening, req.user!);
    const timings = parseTimings(screening);
    const elapsed = screening.started_at ? Date.now() - new Date(screening.started_at + 'Z').getTime() : 0;
    res.json({ timings, elapsedMs: Math.max(0, elapsed), budgetMs: getPortalSettings(db).captureTimerSeconds * 1000, totalMs: timings.total ?? null });
  });

  /* ------------------------------------------------------------ reports --- */

  router.get('/:id/reports', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Patients see reports only once the results are released.
    assertPatientMaySeeResults(db, screening, req.user!);
    if (req.user!.role === 'patient') {
      // Patient information sheet only; no paths, hashes or print jobs.
      res.json({ reports: patientReports(listReports(db, screening.id)) });
      return;
    }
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
    // explicit re-render path). Serialized, so a double click or a release
    // generating the same report at the same time never inserts twice.
    const { report, generated } = await ensureReport(db, config, screening.id, type, req.user!.id);
    if (!generated) {
      res.status(200).json({ report, regenerated: false });
      return;
    }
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
    // Patients get PDFs only once the results are released, and only the
    // patient information sheet: the provider chart is refused for view and
    // download alike, whether or not it exists.
    assertPatientMaySeeResults(db, screening, req.user!);
    const type = parseReportType(req.params.type);
    assertPatientMayOpenReportType(req.user!, type);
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

  /**
   * Prints a report (generating it first if needed) and records the print job.
   * Shared by the Print button and "Auto-print after release" (System Settings).
   */
  async function printReport(screeningId: number, type: ReportType, actorId: number, trigger: 'manual' | 'auto') {
    const ensured = await ensureReport(db, config, screeningId, type, actorId);
    const report = ensured.report;
    if (ensured.generated) {
      audit.log({
        actorId,
        action: 'report.generated',
        entityType: 'screening',
        entityId: screeningId,
        details: { reportId: report.id, reportType: type, reference: report.reference, version: report.version },
      });
    }
    const job = db
      .prepare(`INSERT INTO print_jobs (report_id, status, printer, requested_by) VALUES (?, 'queued', ?, ?)`)
      .run(report.id, config.PRINTER_NAME || 'default', actorId);
    const jobId = Number(job.lastInsertRowid);
    try {
      // The PDF is decrypted in memory and streamed to the printer (no plaintext file).
      const printed = await printer.print({ pdfData: vault.read(report.pdf_path), jobName: report.reference });
      db.prepare(`UPDATE print_jobs SET status = 'printed', job_ref = ?, completed_at = datetime('now') WHERE id = ?`).run(
        printed.jobId,
        jobId,
      );
      audit.log({
        actorId,
        action: 'report.printed',
        entityType: 'screening',
        entityId: screeningId,
        details: { reportId: report.id, reportType: type, printJobId: jobId, jobRef: printed.jobId, ...(trigger === 'auto' ? { trigger } : {}) },
      });
      return { id: jobId, status: 'printed' as const, jobRef: printed.jobId };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Print failed';
      db.prepare(`UPDATE print_jobs SET status = 'failed', error = ?, completed_at = datetime('now') WHERE id = ?`).run(
        message,
        jobId,
      );
      audit.log({
        actorId,
        action: 'report.print_failed',
        entityType: 'screening',
        entityId: screeningId,
        details: { reportId: report.id, reportType: type, printJobId: jobId, ...(trigger === 'auto' ? { trigger } : {}) },
      });
      throw err;
    }
  }

  router.post('/:id/reports/:type/print', ...write, asyncHandler(async (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    assertMayDistributeReport(db, screening);
    const type = parseReportType(req.params.type);
    const printJob = await printReport(screening.id, type, req.user!.id, 'manual');
    res.status(201).json({ printJob });
  }));

  return router;
}
