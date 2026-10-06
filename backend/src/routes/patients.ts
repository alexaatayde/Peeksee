import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import {
  assertCanViewPatient,
  createPatient,
  listPatients,
  softDeletePatient,
  updatePatient,
  verifyPatient,
  ageOf,
} from '../services/patientService.js';
import { Errors } from '../lib/ApiError.js';

const patientInputSchema = z.object({
  fullName: z.string().min(2, 'Enter the full name').max(120),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth (YYYY-MM-DD)'),
  gender: z.enum(['male', 'female', 'other', 'unspecified']),
  phone: z.string().max(40).optional(),
  email: z.string().email('Enter a valid email address').max(120).optional(),
  address: z.string().max(300).optional(),
});

const listQuerySchema = z.object({
  q: z.string().max(120).optional(),
  status: z.enum(['pending', 'verified', 'active', 'archived']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
  sort: z.enum(['name', 'code', 'created']).default('created'),
});

const PATIENT_WRITE_ROLES = ['superadmin', 'admin', 'healthworker'];
const PATIENT_DELETE_ROLES = ['superadmin', 'admin'];
const PATIENT_VERIFY_ROLES = ['superadmin', 'admin'];

export function createPatientsRouter(db: Database.Database, config: AppConfig, audit: AuditService): Router {
  const router = Router();
  const { requireAuth, requireRole } = createAuthMiddleware(db, config);

  router.get(
    '/',
    requireAuth,
    validate(listQuerySchema, 'query'),
    (req, res) => {
      const query = req.query as unknown as z.infer<typeof listQuerySchema>;
      const ownUserId = req.user!.role === 'patient' ? req.user!.id : undefined;
      const result = listPatients(db, {
        q: query.q,
        status: query.status,
        page: query.page,
        pageSize: query.pageSize,
        sort: query.sort,
        ownUserId,
      });
      res.json({
        patients: result.rows,
        total: result.total,
        page: result.page,
        pageSize: result.pageSize,
      });
    },
  );

  /** Patient's own record (patient role). */
  router.get('/me', requireAuth, (req, res) => {
    const own = req.user!.role === 'patient'
      ? (db.prepare(`SELECT * FROM patients WHERE user_id = ? AND deleted_at IS NULL`).get(req.user!.id) as unknown)
      : null;
    if (!own) throw Errors.notFound('Patient record');
    res.json({ patient: own });
  });

  router.get('/:id', requireAuth, (req, res) => {
    const id = Number(req.params.id);
    const patient = assertCanViewPatient(db, id, req.user!);
    audit.log({
      actorId: req.user!.id,
      action: 'patient.record_viewed',
      entityType: 'patient',
      entityId: id,
      details: { byRole: req.user!.role },
    });
    const screenings = db
      .prepare(`SELECT * FROM screenings WHERE patient_id = ? ORDER BY created_at DESC`)
      .all(id);
    res.json({ patient, screenings });
  });

  /** Screening history for a patient. */
  router.get('/:id/screenings', requireAuth, (req, res) => {
    const id = Number(req.params.id);
    assertCanViewPatient(db, id, req.user!);
    const screenings = db
      .prepare(`SELECT * FROM screenings WHERE patient_id = ? ORDER BY created_at DESC`)
      .all(id);
    res.json({ screenings });
  });

  router.post(
    '/',
    requireRole(...PATIENT_WRITE_ROLES),
    validate(patientInputSchema),
    (req, res) => {
      const body = req.body as z.infer<typeof patientInputSchema>;
      const patient = createPatient(db, audit, body, req.user!.id);
      res.status(201).json({ patient });
    },
  );

  router.patch(
    '/:id',
    requireRole(...PATIENT_WRITE_ROLES),
    validate(patientInputSchema.partial()),
    (req, res) => {
      const id = Number(req.params.id);
      assertCanViewPatient(db, id, req.user!);
      const body = req.body as Partial<z.infer<typeof patientInputSchema>>;
      if (Object.keys(body).length === 0) {
        res.status(400).json({ error: { code: 'VALIDATION', message: 'Nothing to update' } });
        return;
      }
      const patient = updatePatient(db, audit, id, body, req.user!.id);
      res.json({ patient });
    },
  );

  router.delete('/:id', requireRole(...PATIENT_DELETE_ROLES), (req, res) => {
    softDeletePatient(db, audit, Number(req.params.id), req.user!.id);
    res.json({ ok: true });
  });

  router.post('/:id/verify', requireRole(...PATIENT_VERIFY_ROLES), (req, res) => {
    const patient = verifyPatient(db, audit, Number(req.params.id), req.user!.id);
    res.json({ patient });
  });

  // Age helper surfaced for the profile view (computed server-side).
  router.get('/:id/age', requireAuth, (req, res) => {
    const patient = assertCanViewPatient(db, Number(req.params.id), req.user!);
    res.json({ age: ageOf(patient.dob) });
  });

  return router;
}
