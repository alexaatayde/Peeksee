import { Router } from 'express';
import type { RequestHandler } from 'express';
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
  ageOf,
  patientIdNotIssued,
  PATIENT_ID_PENDING_MESSAGE,
  type PatientRow,
} from '../services/patientService.js';
import { screeningsForViewer } from '../services/resultRelease.js';
import { emitPatientUpdated } from '../socket/patientEvents.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { findUserById } from '../db/index.js';
import { patientIdFromPublic, publicPatient, withPatientUuid } from '../lib/publicIds.js';
import { accountSummary, linkAccount, reassignAccountEmail } from '../services/accountLinking.js';
import type { EmailService } from '../services/emailService.js';
import { asyncHandler } from '../middleware/error.js';
import { sendVerificationEmail } from './auth.js';

const patientInputSchema = z.object({
  fullName: z.string().min(2, 'Enter the full name').max(120),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth (YYYY-MM-DD)'),
  gender: z.enum(['male', 'female', 'other', 'unspecified']),
  phone: z.string().max(40).optional(),
  email: z.string().email('Enter a valid email address').max(120).optional(),
  address: z.string().max(300).optional(),
});

/** Manual email-verification override (offline units): reason is required and
 *  audit-logged; Admin-only on the server. */
const verifyEmailSchema = z.object({
  reason: z.string().min(5, 'Enter a reason for the override').max(300),
});

/** Email verification state of the patient's linked login account
 *  (null = no linked account, e.g. walk-in records created by an operator). */
export function emailVerificationFor(
  db: Database.Database,
  patient: { user_id: number | null },
): { linked: boolean; verified: boolean; verifiedAt: string | null } | null {
  if (patient.user_id == null) return null;
  const user = db
    .prepare(`SELECT email_verified, email_verified_at FROM users WHERE id = ?`)
    .get(patient.user_id) as { email_verified: number; email_verified_at: string | null } | undefined;
  if (!user) return null;
  return { linked: true, verified: user.email_verified === 1, verifiedAt: user.email_verified_at };
}

const accountEmailSchema = z.object({ email: z.string().trim().email('Enter a valid email address').max(254) });

const listQuerySchema = z.object({
  q: z.string().max(120).optional(),
  status: z.enum(['pending', 'verified', 'active', 'archived']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
  sort: z.enum(['name', 'code', 'created']).default('created'),
});

const PATIENT_WRITE_ROLES = ['superadmin', 'admin', 'healthworker'];
const PATIENT_DELETE_ROLES = ['superadmin', 'admin'];
const EMAIL_OVERRIDE_ROLES = ['superadmin', 'admin'];

export function createPatientsRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
  emailService?: EmailService,
): Router {
  const router = Router();
  const { requireAuth, requireRole, requirePortal } = createAuthMiddleware(db, config);
  // Write/delete are an operator route group: role checks first
  // (unchanged), then the portal claim.
  const writeRoles: RequestHandler[] = [requireRole(...PATIENT_WRITE_ROLES), requirePortal('admin', 'healthworker')];
  const deleteRoles: RequestHandler[] = [requireRole(...PATIENT_DELETE_ROLES), requirePortal('admin', 'healthworker')];
  // Email override: Admins only (superadmin + admin), via the Admin portal.
  const emailVerifyRoles: RequestHandler[] = [requireRole(...EMAIL_OVERRIDE_ROLES), requirePortal('admin')];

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
        patients: result.rows.map((row) => publicPatient(row)),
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
    res.json({ patient: publicPatient(own as PatientRow) });
  });

  router.get('/:id', requireAuth, (req, res) => {
    const id = patientIdFromPublic(db, req.params.id);
    const patient = assertCanViewPatient(db, id, req.user!);
    audit.log({
      actorId: req.user!.id,
      action: 'patient.record_viewed',
      entityType: 'patient',
      entityId: id,
      details: { byRole: req.user!.role },
    });
    // Patient portal: screening history stays hidden until the Patient ID is
    // issued. The record itself remains readable so the portal can show the
    // pending-ID notice.
    // Patients see unreleased screenings listed without their results.
    const screenings = patientIdNotIssued(db, req.user!)
      ? []
      : screeningsForViewer(
          db,
          db.prepare(`SELECT * FROM screenings WHERE patient_id = ? ORDER BY created_at DESC`).all(id) as { status: string }[],
          req.user!,
        );
    res.json({
      patient: publicPatient(patient),
      screenings: (screenings as unknown as { patient_id: number }[]).map((s) => withPatientUuid(db, s)),
      emailVerification: emailVerificationFor(db, patient),
      // In-person account link (staff only): is the online account confirmed for this record?
      ...(req.user!.role === 'patient' ? {} : { account: accountSummary(db, patient) }),
    });
  });

  /** Screening history for a patient. */
  router.get('/:id/screenings', requireAuth, (req, res) => {
    const id = patientIdFromPublic(db, req.params.id);
    assertCanViewPatient(db, id, req.user!);
    // Server-side gate: no screenings until the Patient ID is issued.
    if (patientIdNotIssued(db, req.user!)) {
      throw new ApiError(403, 'PATIENT_ID_PENDING', PATIENT_ID_PENDING_MESSAGE);
    }
    // Unreleased screenings stay listed ("Pending Results") but carry no
    // results for patient viewers.
    const screenings = screeningsForViewer(
      db,
      db.prepare(`SELECT * FROM screenings WHERE patient_id = ? ORDER BY created_at DESC`).all(id) as { status: string }[],
      req.user!,
    );
    res.json({ screenings: (screenings as unknown as { patient_id: number }[]).map((s) => withPatientUuid(db, s)) });
  });

  router.post(
    '/',
    ...writeRoles,
    validate(patientInputSchema),
    (req, res) => {
      const body = req.body as z.infer<typeof patientInputSchema>;
      const patient = createPatient(db, audit, body, req.user!.id);
      res.status(201).json({ patient: publicPatient(patient) });
    },
  );

  router.patch(
    '/:id',
    ...writeRoles,
    validate(patientInputSchema.partial()),
    (req, res) => {
      const id = patientIdFromPublic(db, req.params.id);
      assertCanViewPatient(db, id, req.user!);
      const body = req.body as Partial<z.infer<typeof patientInputSchema>>;
      if (Object.keys(body).length === 0) {
        res.status(400).json({ error: { code: 'VALIDATION', message: 'Nothing to update' } });
        return;
      }
      const patient = updatePatient(db, audit, id, body, req.user!.id);
      // Live fan-out: the patient's phone and any open screening tabs update.
      emitPatientUpdated(db, id, { updatedAt: patient.updated_at });
      res.json({ patient: publicPatient(patient) });
    },
  );

  router.delete('/:id', ...deleteRoles, (req, res) => {
    softDeletePatient(db, audit, patientIdFromPublic(db, req.params.id), req.user!.id);
    res.json({ ok: true });
  });

  /** Admin override for offline units: mark the linked account's email as
   *  verified manually. The Patient ID itself is assigned automatically
   *  at registration (migration 008). Reason required; audit-logged. */
  router.post(
    '/:id/verify-email',
    ...emailVerifyRoles,
    validate(verifyEmailSchema),
    (req, res) => {
      const patient = assertCanViewPatient(db, patientIdFromPublic(db, req.params.id), req.user!);
      if (patient.user_id == null) {
        throw Errors.conflict('This patient record has no linked account');
      }
      const user = findUserById(db, patient.user_id);
      if (!user) throw Errors.notFound('Linked account');
      if (user.email_verified === 1) throw Errors.conflict('This email is already verified');

      // Per the activation rule, verifying the email (even manually) makes
      // the account active — no Admin approval is needed to sign in.
      db.prepare(
        `UPDATE users
         SET email_verified = 1, email_verified_at = COALESCE(email_verified_at, datetime('now')),
             status = 'active', updated_at = datetime('now')
         WHERE id = ?`,
      ).run(user.id);
      const body = req.body as z.infer<typeof verifyEmailSchema>;
      audit.log({
        actorId: req.user!.id,
        action: 'email.manually_verified',
        entityType: 'user',
        entityId: user.id,
        details: { patientId: patient.id, reason: body.reason },
      });
      res.json({ ok: true, emailVerification: emailVerificationFor(db, patient) });
    },
  );

  // Age helper surfaced for the profile view (computed server-side).
  router.get('/:id/age', requireAuth, (req, res) => {
    const patient = assertCanViewPatient(db, patientIdFromPublic(db, req.params.id), req.user!);
    res.json({ age: ageOf(patient.dob) });
  });

  /**
   * In-person account linking (staff, after checking the patient's ID at the
   * screening): ties the online account with this email to this record and
   * marks the identity confirmed. Only linked accounts see released results.
   */
  router.post('/:id/link-account', ...writeRoles, validate(accountEmailSchema), (req, res) => {
    const { email } = req.body as z.infer<typeof accountEmailSchema>;
    const patient = linkAccount(db, audit, patientIdFromPublic(db, req.params.id), email, req.user!.id);
    emitPatientUpdated(db, patient.id, { reason: 'account_linked' });
    res.json({ patient: publicPatient(patient), account: accountSummary(db, patient) });
  });

  /**
   * Reassign the linked account to a new email (staff, after an ID check):
   * logged in Activity Logs, signs the account out everywhere, and the new
   * address must be confirmed (a verification email is queued) before the
   * next sign-in.
   */
  router.post(
    '/:id/reassign-email',
    ...writeRoles,
    validate(accountEmailSchema),
    asyncHandler(async (req, res) => {
      const { email } = req.body as z.infer<typeof accountEmailSchema>;
      const result = reassignAccountEmail(db, audit, patientIdFromPublic(db, req.params.id), email, req.user!.id);
      let delivery: string | undefined;
      if (emailService) {
        const origin = `${req.protocol}://${req.get('host')}`;
        delivery = (await sendVerificationEmail(db, config, emailService, audit, { id: result.userId, email }, origin)).delivery;
      }
      res.json({ patient: publicPatient(result.patient), account: accountSummary(db, result.patient), email: { delivery } });
    }),
  );

  return router;
}
