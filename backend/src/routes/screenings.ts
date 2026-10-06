import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import type { CameraService } from '../services/camera/index.js';
import type { GpioProvider } from '../services/gpio/index.js';
import { Errors } from '../lib/ApiError.js';

const createSchema = z.object({
  patientId: z.number().int().positive(),
  laterality: z.enum(['od', 'os', 'unspecified']).default('unspecified'),
  /** Operator time spent on patient-ID entry before starting (ms). */
  patientIdEntryMs: z.number().int().min(0).max(600_000).optional(),
});

const captureSchema = z.object({ eye: z.enum(['od', 'os']) });

const SCREENING_WRITE_ROLES = ['superadmin', 'admin', 'healthworker'];

export interface ScreeningRow {
  id: number;
  screening_code: string;
  patient_id: number;
  operator_id: number;
  laterality: string;
  status: string;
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

export function createScreeningsRouter(
  db: Database.Database,
  config: AppConfig,
  camera: CameraService,
  gpio: GpioProvider,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireAuth, requireRole } = createAuthMiddleware(db, config);
  const write = requireRole(...SCREENING_WRITE_ROLES);

  /** Session start: select patient, confirm, choose eye → screenings row + timer. */
  router.post('/', write, validate(createSchema), (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    const patient = db.prepare(`SELECT * FROM patients WHERE id = ? AND deleted_at IS NULL`).get(body.patientId) as
      | { id: number; status: string; full_name: string }
      | undefined;
    if (!patient) throw Errors.notFound('Patient');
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
    res.status(201).json({ screening: getScreening(db, id), patient });
  });

  router.get('/:id', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    // Patient role: only their own screenings are readable.
    if (req.user!.role === 'patient') {
      const own = db.prepare(`SELECT 1 FROM patients WHERE id = ? AND user_id = ?`).get(screening.patient_id, req.user!.id);
      if (!own) throw Errors.forbidden('You can only view your own screenings');
    }
    const images = db.prepare(`SELECT * FROM screening_images WHERE screening_id = ? ORDER BY captured_at`).all(screening.id);
    const patient = db.prepare(`SELECT * FROM patients WHERE id = ?`).get(screening.patient_id);
    res.json({ screening, images, patient });
  });

  /** Per-eye capture through the LED sequence: IR (operator confirmed) →
   *  white → camera capture → IR restore. GPIO failure is a 503, never a crash. */
  router.post('/:id/capture', write, validate(captureSchema), asyncHandler(async (req, res) => {
    const { eye } = req.body as z.infer<typeof captureSchema>;
    const screening = getScreening(db, Number(req.params.id));
    if (screening.status === 'completed' || screening.status === 'cancelled') {
      throw Errors.conflict('Screening has already ended');
    }

    const started = Date.now();
    const capturesDir = path.join(config.DATA_DIR, 'captures');
    fs.mkdirSync(capturesDir, { recursive: true });

    const { steps, result } = await gpio.runCaptureSequence(async () => {
      const capture = await camera.captureStill();
      const filename = capture.path.split(/[\\/]/).pop() ?? `${capture.id}.bin`;
      const targetPath = path.join(capturesDir, filename);
      if (capture.data) fs.writeFileSync(targetPath, capture.data);
      else if (fs.existsSync(capture.path)) fs.renameSync(capture.path, targetPath);
      return { ...capture, path: targetPath };
    });
    const captureMs = Date.now() - started;

    const timings = JSON.parse(screening.timings || '{}') as Record<string, number>;
    timings[`capture_${eye}`] = (timings[`capture_${eye}`] ?? 0) + captureMs;

    const insert = db.transaction(() => {
      db.prepare(`INSERT INTO screening_images (screening_id, eye, image_path) VALUES (?, ?, ?)`).run(
        screening.id,
        eye,
        result.path,
      );
      db.prepare(
        `UPDATE screenings SET status = 'captured', timings = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(JSON.stringify(timings), req.user!.id, screening.id);
    });
    insert();
    audit.log({
      actorId: req.user!.id,
      action: 'screening.image_captured',
      entityType: 'screening',
      entityId: screening.id,
      details: { eye, provider: result.provider, captureMs },
    });

    res.status(201).json({ image: { ...result, eye }, steps, timings, captureMs });
  }));

  /** Finish: mark completed, stamp total time. */
  router.post('/:id/finish', write, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    const timings = JSON.parse(screening.timings || '{}') as Record<string, number>;
    timings.total = screening.started_at ? Date.now() - new Date(screening.started_at + 'Z').getTime() : 0;
    db.prepare(
      `UPDATE screenings SET status = 'completed', timings = ?, completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    ).run(JSON.stringify(timings), screening.id);
    audit.log({ actorId: req.user!.id, action: 'screening.completed', entityType: 'screening', entityId: screening.id });
    res.json({ screening: getScreening(db, screening.id) });
  });

  router.post('/:id/cancel', write, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    const timings = JSON.parse(screening.timings || '{}') as Record<string, number>;
    timings.total = screening.started_at ? Date.now() - new Date(screening.started_at + 'Z').getTime() : 0;
    db.prepare(
      `UPDATE screenings SET status = 'cancelled', timings = ?, completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    ).run(JSON.stringify(timings), screening.id);
    audit.log({ actorId: req.user!.id, action: 'screening.cancelled', entityType: 'screening', entityId: screening.id });
    res.json({ screening: getScreening(db, screening.id) });
  });

  router.get('/:id/timings', requireAuth, (req, res) => {
    const screening = getScreening(db, Number(req.params.id));
    const timings = JSON.parse(screening.timings || '{}') as Record<string, number>;
    const elapsed = screening.started_at ? Date.now() - new Date(screening.started_at + 'Z').getTime() : 0;
    res.json({ timings, elapsedMs: Math.max(0, elapsed), budgetMs: 150_000 });
  });

  return router;
}
