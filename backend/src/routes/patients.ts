import { Router } from 'express';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { can, type Capability } from '../lib/permissions.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import {
  assertCanViewPatient,
  createPatient,
  getPatientById,
  listPatients,
  softDeletePatient,
  updatePatient,
  ageOf,
  patientIdNotIssued,
  PATIENT_ID_PENDING_MESSAGE,
  type PatientRow,
} from '../services/patientService.js';
import { screeningsForViewer } from '../services/resultRelease.js';
import { withCurrentResult } from '../services/currentResults.js';
import { emitPatientUpdated } from '../socket/patientEvents.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { findUserById } from '../db/index.js';
import { patientIdFromPublic, publicPatient, withPatientUuid } from '../lib/publicIds.js';
import { consentSummary, parseSignaturePng, recordConsent, type ConsentState } from '../services/consentService.js';

/** Consent state for API output (no internal ids). */
function publicConsents(s: Record<'care' | 'research', ConsentState>) {
  return s;
}
import { accountSummary, linkAccount, reassignAccountEmail } from '../services/accountLinking.js';
import { issueLinkCode, LINK_CODE_TTL_MINUTES, redeemLinkCode } from '../services/linkCodes.js';
import type { EmailService } from '../services/emailService.js';
import { asyncHandler } from '../middleware/error.js';
import { sendVerificationEmail } from './auth.js';
import rateLimit from 'express-rate-limit';
import { findUserByEmail } from '../db/index.js';
import {
  createInvitedAccount,
  findPossibleDuplicates,
  invitationStatus,
  isAwaitingActivation,
  revokeInvitation,
  revokeInvitationsForReaddress,
  sendInvitation,
} from '../services/patientInvitations.js';

const patientInputSchema = z.object({
  fullName: z.string().min(2, 'Enter the full name').max(120),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth (YYYY-MM-DD)'),
  gender: z.enum(['male', 'female', 'other', 'unspecified']),
  phone: z.string().max(40).optional(),
  email: z.string().email('Enter a valid email address').max(120).optional(),
  address: z.string().max(300).optional(),
});

/** Walk-in registration (P6): the record, plus two staff decisions. */
const createPatientSchema = patientInputSchema.extend({
  /** Email an account invitation (needs an email address and patients.invite). */
  invite: z.boolean().optional(),
  /** Staff reviewed the possible duplicates shown and confirmed this is a different person. */
  duplicatesReviewed: z.boolean().optional(),
});

/** A Patient List row: what the list shows, nothing more. `id` is the UUID. */
function patientListItem(row: PatientRow) {
  return {
    id: row.uuid,
    patient_code: row.patient_code,
    full_name: row.full_name,
    dob: row.dob,
    gender: row.gender,
    status: row.status,
    account: row.user_id == null ? 'none' : row.verified_at ? 'linked' : 'not_linked',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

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

const staffConsentSchema = z.object({
  consentType: z.enum(['care', 'research']),
  decision: z.enum(['granted', 'declined', 'withdrawn']),
  noticeVersion: z.string().min(1).max(40),
  // PNG of the signature captured on the tablet (data URL or base64).
  signaturePng: z.string().min(16).max(400_000),
  signedBy: z.string().max(120).optional(), // when a guardian signs
  signerRelationship: z.string().max(40).optional(),
});
/**
 * Staff-assisted consent session (audit H2): the decisions the patient made
 * on one form, under one signature, recorded together or not at all.
 * Research is never assumed: it is recorded only when a decision is sent.
 */
const assistedConsentSchema = z
  .object({
    requestId: z.string().uuid('requestId must be a UUID'),
    noticeVersion: z.string().min(1).max(40),
    care: z.enum(['granted', 'declined']).optional(),
    research: z.enum(['granted', 'declined', 'withdrawn']).optional(),
    signaturePng: z.string().min(16).max(400_000),
    signedBy: z.string().trim().max(120).optional(),
    signerRelationship: z.string().trim().max(40).optional(),
  })
  .refine((b) => b.care !== undefined || b.research !== undefined, { message: 'Record at least one decision' })
  .refine((b) => !b.signedBy || !!b.signerRelationship, {
    message: 'Enter how the signer is related to the patient',
    path: ['signerRelationship'],
  });

const researchChoiceSchema = z.object({
  decision: z.enum(['granted', 'withdrawn']),
  noticeVersion: z.string().min(1).max(40),
  /** One per confirmation (audit H7): a resent request records nothing twice. */
  requestId: z.string().uuid().optional(),
});

const linkCodeSchema = z.object({ code: z.string().trim().min(1, 'Enter the code').max(32) });
const accountEmailSchema = z.object({ email: z.string().trim().email('Enter a valid email address').max(254) });

const listQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(['pending', 'verified', 'active', 'archived']).optional(),
  /** Online account: linked after an ID check / registered online but not linked / none (audit H3). */
  account: z.enum(['linked', 'not_linked', 'none']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
  sort: z.enum(['name', 'code', 'created']).default('created'),
});

const PATIENT_DELETE_ROLES = ['superadmin', 'admin'];
const EMAIL_OVERRIDE_ROLES = ['superadmin', 'admin'];

/** A patient's screenings, newest first, with the time of the appointment each
 *  one was started from (null = walk-in; migration 023). */
const SCREENING_HISTORY_SQL = `
  SELECT s.*, a.scheduled_at AS appointment_scheduled_at
  FROM screenings s LEFT JOIN appointments a ON a.id = s.appointment_id
  WHERE s.patient_id = ? ORDER BY s.created_at DESC, s.id DESC`;

export function createPatientsRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
  emailService?: EmailService,
): Router {
  const router = Router();
  const { requireAuth, requireRole, requireCapability, requireCapabilityOrPatient, requirePortal } = createAuthMiddleware(db, config);
  // Staff route groups by capability (lib/permissions.ts, P3), portal-bound.
  const staff = (capability: Capability): RequestHandler[] => [requireCapability(capability), requirePortal('admin', 'healthworker')];
  /** Patient directory (list): every clinic role. */
  const directory = staff('patients.directory');
  /** Walk-in registration: front desk (Secretary, Admin, SuperAdmin). */
  const register = staff('patients.register');
  /** Demographics, contact details and the linked online account: front desk. */
  const edit = staff('patients.edit');
  /** Consent (and its stored signature): Secretary and Doctor / Specialist alike (D4). */
  const consent = staff('consent.record');
  const deleteRoles: RequestHandler[] = [requireRole(...PATIENT_DELETE_ROLES), requirePortal('admin', 'healthworker')];
  // Email override: Admins only (superadmin + admin), via the Admin portal.
  const emailVerifyRoles: RequestHandler[] = [requireRole(...EMAIL_OVERRIDE_ROLES), requirePortal('admin')];

  /**
   * Clinic Patient List (audit H3): staff only — patient accounts use
   * /patients/me. Rows carry list fields only (no contact details, address
   * or internal ids); the full record is GET /:id, which is audit-logged.
   */
  router.get(
    '/',
    ...directory,
    validate(listQuerySchema, 'query'),
    (req, res) => {
      const query = req.query as unknown as z.infer<typeof listQuerySchema>;
      const result = listPatients(db, {
        q: query.q || undefined,
        status: query.status,
        account: query.account,
        page: query.page,
        pageSize: query.pageSize,
        sort: query.sort,
      });
      res.json({
        patients: result.rows.map((row) => patientListItem(row)),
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

  /**
   * Patient (online): get a short single-use code to show staff at the
   * screening so they can link this account to the patient record. A new
   * request replaces any earlier code.
   */
  router.post('/me/link-code', requireAuth, (req, res) => {
    if (req.user!.role !== 'patient') throw Errors.forbidden();
    res.status(201).json({ ...issueLinkCode(db, audit, req.user!.id), ttlMinutes: LINK_CODE_TTL_MINUTES });
  });

  /** Patient (online): give or withdraw the OPTIONAL research consent. */
  router.post('/me/consents/research', requireAuth, validate(researchChoiceSchema), (req, res) => {
    if (req.user!.role !== 'patient') throw Errors.forbidden();
    const own = db.prepare(`SELECT id FROM patients WHERE user_id = ? AND deleted_at IS NULL`).get(req.user!.id) as
      | { id: number }
      | undefined;
    if (!own) throw Errors.notFound('Patient record');
    const body = req.body as z.infer<typeof researchChoiceSchema>;
    const replayed = db.transaction(() => {
      if (body.requestId) {
        const earlier = db.prepare(`SELECT user_id AS userId FROM consents WHERE request_id = ?`).all(body.requestId) as {
          userId: number | null;
        }[];
        if (earlier.length > 0) {
          if (earlier.some((r) => r.userId !== req.user!.id)) throw Errors.conflict('This request was already used.');
          return true; // the same confirmation sent again: nothing new
        }
      }
      // Withdrawing needs a current agreement (no empty "withdrawn" rows, no double withdrawals).
      if (body.decision === 'withdrawn' && consentSummary(db, own.id).research.decision !== 'granted') {
        throw new ApiError(409, 'RESEARCH_NOT_GRANTED', 'There is no research consent to withdraw.');
      }
      recordConsent(db, audit, {
        patientId: own.id,
        userId: req.user!.id,
        type: 'research',
        decision: body.decision,
        noticeVersion: body.noticeVersion,
        method: 'online',
        actorId: req.user!.id,
        requestId: body.requestId ?? null,
      });
      return false;
    })();
    res.json({ consents: publicConsents(consentSummary(db, own.id)), replayed });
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
    // Staff without screening.view (Secretary) get the record without its
    // screening history; `screeningsHidden` describes the viewer, not the patient.
    const screeningsHidden = req.user!.role !== 'patient' && !can(req.user!, 'screening.view');
    const screenings = patientIdNotIssued(db, req.user!) || screeningsHidden
      ? []
      : screeningsForViewer(
          db,
          (db.prepare(SCREENING_HISTORY_SQL).all(id) as { id: number; status: string }[]).map(
            (row) => withCurrentResult(db, row),
          ),
          req.user!,
        );
    res.json({
      patient: publicPatient(patient),
      screenings: (screenings as unknown as { patient_id: number }[]).map((s) => withPatientUuid(db, s)),
      ...(screeningsHidden ? { screeningsHidden: true } : {}),
      emailVerification: emailVerificationFor(db, patient),
      consents: publicConsents(consentSummary(db, id)),
      // In-person account link (staff only): is the online account confirmed for this record?
      ...(req.user!.role === 'patient' ? {} : { account: accountSummary(db, patient) }),
    });
  });

  /** Screening history for a patient. */
  router.get('/:id/screenings', requireCapabilityOrPatient('screening.view'), (req, res) => {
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
      (db.prepare(SCREENING_HISTORY_SQL).all(id) as { id: number; status: string }[]).map(
            (row) => withCurrentResult(db, row),
          ),
      req.user!,
    );
    res.json({ screenings: (screenings as unknown as { patient_id: number }[]).map((s) => withPatientUuid(db, s)) });
  });

  /** Invitations sent per staff account (create + resend), per 15 minutes. */
  const inviteLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: config.PATIENT_INVITE_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.method === 'POST' && req.path === '/' && (req.body as { invite?: unknown } | undefined)?.invite !== true,
    keyGenerator: (req) => `invite:${req.user?.id ?? req.ip}`,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many invitations sent. Try again in a few minutes.' } },
  });
  const getPatient = (id: number): PatientRow => getPatientById(db, id)!;
  const origin = (req: { protocol: string; get(name: string): string | undefined }) => `${req.protocol}://${req.get('host')}`;

  router.post(
    '/',
    ...register,
    validate(createPatientSchema),
    inviteLimiter,
    asyncHandler(async (req, res) => {
      const { invite, duplicatesReviewed, ...body } = req.body as z.infer<typeof createPatientSchema>;
      const actorId = req.user!.id;
      if (invite) {
        if (!can(req.user!, 'patients.invite')) throw Errors.forbidden();
        if (!body.email) throw new ApiError(400, 'VALIDATION', 'Enter the email address to send the invitation to', { email: 'Required for an invitation' });
      }
      // Possible duplicates are shown to staff for review; never merged.
      if (!duplicatesReviewed) {
        const matches = findPossibleDuplicates(db, body);
        if (matches.length > 0) {
          throw new ApiError(409, 'POSSIBLE_DUPLICATE', 'This patient may already be registered. Review the matching records first.', {
            matches,
          });
        }
      }
      if (invite && findUserByEmail(db, body.email!)) {
        throw new ApiError(
          409,
          'ACCOUNT_EXISTS',
          'A PeekSee account already uses this email address, so no invitation is needed. Register the patient without an invitation; they can link their account at the screening with their link code.',
        );
      }
      // Record and account in one transaction: the UNIQUE email indexes stop
      // a concurrent registration with the same address.
      let created: { patient: PatientRow; userId: number | null };
      try {
        created = db.transaction(() => {
          const patient = createPatient(db, audit, body, actorId);
          const userId = invite ? createInvitedAccount(db, patient, body.email!) : null;
          return { patient, userId };
        })();
      } catch (err) {
        if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw Errors.conflict('An account or patient with this email already exists');
        }
        throw err;
      }
      if (created.userId != null) {
        audit.log({
          actorId,
          action: 'patient.account_created',
          entityType: 'patient',
          entityId: created.patient.id,
          details: { patientId: created.patient.id, userId: created.userId, method: 'walk_in_invitation' },
        });
      }
      if (duplicatesReviewed) {
        audit.log({
          actorId,
          action: 'patient.duplicate_review_confirmed',
          entityType: 'patient',
          entityId: created.patient.id,
          details: { patientId: created.patient.id },
        });
      }
      // The registration stands even when the email cannot be sent now.
      let invitation: ReturnType<typeof invitationStatus> | undefined;
      if (created.userId != null && emailService) {
        await sendInvitation(db, config, emailService, audit, { patientId: created.patient.id, actorId, origin: origin(req) });
      }
      if (created.userId != null) invitation = invitationStatus(db, getPatient(created.patient.id));
      res.status(201).json({ patient: publicPatient(getPatient(created.patient.id)), invitation });
    }),
  );

  /** Possible duplicates before registering (POST: names and birth dates stay out of URLs and logs). */
  router.post('/possible-duplicates', ...register, validate(patientInputSchema.pick({ fullName: true, dob: true, phone: true })), (req, res) => {
    res.json({ matches: findPossibleDuplicates(db, req.body as { fullName: string; dob: string; phone?: string }) });
  });

  const invite = staff('patients.invite');

  /** Secretary view of the account invitation: account, link and email state. Never the token. */
  router.get('/:id/invitation', ...invite, (req, res) => {
    const patient = assertCanViewPatient(db, patientIdFromPublic(db, req.params.id), req.user!);
    res.json(invitationStatus(db, patient));
  });

  /** Send a new invitation (first send or resend): earlier links stop working. */
  router.post(
    '/:id/invitation',
    ...invite,
    inviteLimiter,
    asyncHandler(async (req, res) => {
      const patient = assertCanViewPatient(db, patientIdFromPublic(db, req.params.id), req.user!);
      if (!emailService) throw new ApiError(503, 'EMAIL_UNAVAILABLE', 'Email is not available on this unit');
      await sendInvitation(db, config, emailService, audit, { patientId: patient.id, actorId: req.user!.id, origin: origin(req) });
      res.json(invitationStatus(db, getPatient(patient.id)));
    }),
  );

  /** Withdraw the outstanding invitation link. */
  router.post('/:id/invitation/revoke', ...invite, (req, res) => {
    const patient = assertCanViewPatient(db, patientIdFromPublic(db, req.params.id), req.user!);
    revokeInvitation(db, audit, patient.id, req.user!.id);
    res.json(invitationStatus(db, getPatient(patient.id)));
  });

  router.patch(
    '/:id',
    ...edit,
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
      if (isAwaitingActivation(user)) {
        throw new ApiError(409, 'NOT_ACTIVATED', 'The patient has not chosen a password yet. Send them an account invitation instead.');
      }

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
   * screening): the patient shows a short code from the portal; it identifies
   * their account, which is tied to this record and marked identity-confirmed.
   * Only linked accounts see released results. A code is used up only when
   * the link succeeds.
   */
  router.post('/:id/link-account', ...edit, validate(linkCodeSchema), (req, res) => {
    const { code } = req.body as z.infer<typeof linkCodeSchema>;
    const patientId = patientIdFromPublic(db, req.params.id);
    const patient = db.transaction(() => {
      const userId = redeemLinkCode(db, code, req.user!.id);
      return linkAccount(db, audit, patientId, userId, req.user!.id);
    })();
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
    ...edit,
    validate(accountEmailSchema),
    asyncHandler(async (req, res) => {
      const { email } = req.body as z.infer<typeof accountEmailSchema>;
      const patientId = patientIdFromPublic(db, req.params.id);
      const before = getPatient(patientId);
      const invited = before.user_id != null && isAwaitingActivation(findUserById(db, before.user_id));
      if (invited && !can(req.user!, 'patients.invite')) throw Errors.forbidden();
      const result = reassignAccountEmail(db, audit, patientId, email, req.user!.id);
      let delivery: string | undefined;
      if (invited) {
        // The old address's links die; a new invitation goes to the new one.
        revokeInvitationsForReaddress(db, result.userId);
        if (emailService) {
          delivery = (await sendInvitation(db, config, emailService, audit, { patientId, actorId: req.user!.id, origin: origin(req) })).delivery;
        }
      } else if (emailService) {
        const origin = `${req.protocol}://${req.get('host')}`;
        delivery = (await sendVerificationEmail(db, config, emailService, audit, { id: result.userId, email }, origin)).delivery;
      }
      res.json({ patient: publicPatient(result.patient), account: accountSummary(db, result.patient), email: { delivery } });
    }),
  );

  /** Staff-assisted consent at the Pi (walk-ins): signature captured and stored with the record. */
  router.post('/:id/consents', ...consent, validate(staffConsentSchema), (req, res) => {
    const id = patientIdFromPublic(db, req.params.id);
    assertCanViewPatient(db, id, req.user!);
    const body = req.body as z.infer<typeof staffConsentSchema>;
    const uuid = recordConsent(db, audit, {
      patientId: id,
      userId: null,
      type: body.consentType,
      decision: body.decision,
      noticeVersion: body.noticeVersion,
      method: 'staff_assisted',
      signaturePng: parseSignaturePng(body.signaturePng),
      signedBy: body.signedBy ?? null,
      signerRelationship: body.signerRelationship ?? null,
      recordedBy: req.user!.id,
      actorId: req.user!.id,
    });
    res.status(201).json({ consentId: uuid, consents: publicConsents(consentSummary(db, id)) });
  });

  /**
   * Staff-assisted consent (walk-ins, at the unit): care and/or research
   * decisions under one signature, in ONE transaction — a failure writes
   * nothing. A resent request (same requestId) writes nothing new and
   * returns the recorded state (duplicate-submission protection).
   */
  router.post('/:id/consents/assisted', ...consent, validate(assistedConsentSchema), (req, res) => {
    const id = patientIdFromPublic(db, req.params.id);
    assertCanViewPatient(db, id, req.user!);
    const body = req.body as z.infer<typeof assistedConsentSchema>;
    const signature = parseSignaturePng(body.signaturePng);

    const result = db.transaction(() => {
      const earlier = db
        .prepare(`SELECT uuid, consent_type AS type, patient_id AS patientId FROM consents WHERE request_id = ?`)
        .all(body.requestId) as { uuid: string; type: 'care' | 'research'; patientId: number | null }[];
      if (earlier.length > 0) {
        if (earlier.some((r) => r.patientId !== id)) throw Errors.conflict('This consent form was already used for another patient.');
        return { replayed: true, ids: Object.fromEntries(earlier.map((r) => [r.type, r.uuid])) };
      }
      const ids: Record<string, string> = {};
      for (const type of ['care', 'research'] as const) {
        const decision = body[type];
        if (!decision) continue;
        ids[type] = recordConsent(db, audit, {
          patientId: id,
          userId: null,
          type,
          decision,
          noticeVersion: body.noticeVersion,
          method: 'staff_assisted',
          signaturePng: signature,
          signedBy: body.signedBy || null,
          signerRelationship: body.signedBy ? body.signerRelationship || null : null,
          recordedBy: req.user!.id,
          actorId: req.user!.id,
          requestId: body.requestId,
        });
      }
      return { replayed: false, ids };
    })();
    res.status(result.replayed ? 200 : 201).json({
      consentIds: result.ids,
      replayed: result.replayed,
      consents: publicConsents(consentSummary(db, id)),
    });
  });

  /** Consent history (staff, or the patient for their own record). Signatures are not inlined. */
  router.get('/:id/consents', requireAuth, (req, res) => {
    const id = patientIdFromPublic(db, req.params.id);
    const patient = assertCanViewPatient(db, id, req.user!);
    const history = db
      .prepare(
        `SELECT c.uuid AS id, c.consent_type AS type, c.decision, c.notice_version AS noticeVersion, c.method,
                c.signed_by AS signedBy, c.signer_relationship AS signerRelationship,
                c.signature_png IS NOT NULL AS hasSignature, u.full_name AS recordedBy, c.created_at AS at
         FROM consents c LEFT JOIN users u ON u.id = c.recorded_by
         WHERE c.patient_id = ? OR (? IS NOT NULL AND c.user_id = ?)
         ORDER BY c.id DESC`,
      )
      .all(id, patient.user_id, patient.user_id) as { recordedBy?: string | null }[];
    // Patients see their own decisions, not which staff member typed them in.
    const visible = req.user!.role === 'patient' ? history.map(({ recordedBy: _staff, ...row }) => row) : history;
    res.json({ current: publicConsents(consentSummary(db, id)), history: visible });
  });

  /** A stored signature (staff only), served from the encrypted database. */
  router.get('/:id/consents/:consentId/signature', ...consent, (req, res) => {
    const id = patientIdFromPublic(db, req.params.id);
    const row = db
      .prepare(`SELECT signature_png FROM consents WHERE uuid = ? AND patient_id = ?`)
      .get(req.params.consentId, id) as { signature_png: Buffer | null } | undefined;
    if (!row?.signature_png) throw Errors.notFound('Signature');
    res.type('image/png').send(row.signature_png);
  });

  return router;
}
