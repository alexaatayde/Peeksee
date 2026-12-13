import { Router, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { findUserByEmail, findUserById, toPublicUserResolved } from '../db/index.js';
import { activateInvitedAccount, invitationOwner, isAwaitingActivation } from '../services/patientInvitations.js';
import { hashPassword, verifyPassword } from '../lib/argon.js';
import { PORTALS, PORTAL_ROLES, roleToPortal, signToken, type Portal } from '../lib/jwt.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { assertCurrentNotice, recordConsent } from '../services/consentService.js';
import { assertPasswordPolicy, assertPatientSignupOpen, getPortalSettings, LOCKOUT_WINDOW_MS } from '../services/portalSettings.js';
import { AUTH_COOKIE, clientIp, createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import { auditAuth, type AuditService } from '../services/auditService.js';
import { disconnectSessions } from '../socket/events.js';
import { confirmEmailChange } from '../services/emailChange.js';
import {
  supersedePendingEmails,
  type EmailDelivery,
  type EmailService,
  type SmtpFailureSummary,
} from '../services/emailService.js';

/** Longest accepted password (argon2 input bound). */
const PASSWORD_MAX_LENGTH = 128;

const loginSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

/**
 * Portal sign-up body: the role is assigned by the PORTAL ROUTE. Any role,
 * portal, or status fields a client sends are ignored (zod strips unknown
 * keys), never trusted.
 */
/** Online sign-up consent: care is required (must be true); research is a free choice. */
const signupConsentSchema = z.object({
  noticeVersion: z.string().min(1).max(40),
  care: z.literal(true, { message: 'Consent to screening and care is required' }),
  research: z.boolean(),
});

/** Before creating a patient account: consent present (when required) and to the current notice. */
function checkSignupConsent(
  db: Database.Database,
  config: AppConfig,
  consent: z.infer<typeof signupConsentSchema> | undefined,
): void {
  if (!consent) {
    if (config.CONSENT_REQUIRED) {
      throw new ApiError(400, 'CONSENT_REQUIRED', 'Please read the privacy notice and consent to screening and care.');
    }
    return;
  }
  assertCurrentNotice(db, consent.noticeVersion);
}

/** After creating it: store both choices against the account and its record. */
function storeSignupConsent(
  db: Database.Database,
  audit: AuditService,
  userId: number,
  consent: z.infer<typeof signupConsentSchema> | undefined,
): void {
  if (!consent) return;
  const record = db.prepare(`SELECT id FROM patients WHERE user_id = ?`).get(userId) as { id: number } | undefined;
  const base = { patientId: record?.id ?? null, userId, noticeVersion: consent.noticeVersion, method: 'online' as const, actorId: userId };
  recordConsent(db, audit, { ...base, type: 'care', decision: 'granted' });
  recordConsent(db, audit, { ...base, type: 'research', decision: consent.research ? 'granted' : 'declined' });
}

const portalSignupSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  fullName: z.string().min(2, 'Enter your full name').max(120),
  phone: z.string().max(40).optional(),
  facilityCode: z.string().max(40).optional(),
  // Patient demographics (kept in patient_registrations until verification).
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth').optional(),
  gender: z.enum(['male', 'female', 'other', 'unspecified']).optional(),
  address: z.string().max(300).optional(),
  // Online consent (patients): privacy notice version + the two choices.
  consent: signupConsentSchema.optional(),
});

/** Legacy compatibility register body (role in body — deprecated for the
 *  frontend, kept so existing tests and seed flows keep working). */
const registerSchema = z.object({
  role: z.enum(['admin', 'healthworker', 'patient']),
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  fullName: z.string().min(2, 'Enter your full name').max(120),
  phone: z.string().max(40).optional(),
  facilityCode: z.string().max(40).optional(),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth').optional(),
  gender: z.enum(['male', 'female', 'other', 'unspecified']).optional(),
  address: z.string().max(300).optional(),
  consent: signupConsentSchema.optional(),
});

const PASSWORD_MAX = PASSWORD_MAX_LENGTH;

function parsePortal(value: string): Portal | null {
  return PORTALS.includes(value as Portal) ? (value as Portal) : null;
}

/** Signs a session token, records the session (device list/revoke), and
 *  returns the token + jti. */
function issueSession(
  db: Database.Database,
  config: AppConfig,
  user: { id: number; role: string },
  portal: Portal,
  req: Request,
): string {
  const jti = randomUUID();
  const token = signToken(
    { sub: user.id, role: user.role, portal, jti },
    config.JWT_SECRET,
    config.JWT_EXPIRES_MINUTES,
  );
  // Device + address for the SuperAdmin Sessions screen (migration 016).
  db.prepare(
    `INSERT INTO sessions (jti, user_id, expires_at, user_agent, ip, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    jti,
    user.id,
    new Date(Date.now() + config.JWT_EXPIRES_MINUTES * 60_000).toISOString(),
    req.get('user-agent')?.slice(0, 300) ?? null,
    clientIp(req),
    new Date().toISOString(),
  );
  return token;
}

export const TEMP_PASSWORD_EXPIRED_MESSAGE =
  'This temporary password has expired. Ask your SuperAdmin to reset your password again.';

/** A temporary password from a SuperAdmin reset works for 24 h (cleared on
 *  its first successful sign-in). Checked only after the password verifies. */
function rejectExpiredTempPassword(
  audit: AuditService,
  user: { temp_password_expires_at: string | null },
  email: string,
): void {
  if (user.temp_password_expires_at && Date.parse(user.temp_password_expires_at) <= Date.now()) {
    auditAuth.loginFailed(audit, email, 'temp_password_expired');
    throw new ApiError(401, 'TEMP_PASSWORD_EXPIRED', TEMP_PASSWORD_EXPIRED_MESSAGE);
  }
}

export const VERIFICATION_SENT_MESSAGE =
  'Verification email sent. Please check your email to verify your PeekSee account.';

export const VERIFICATION_QUEUED_MESSAGE =
  "We couldn't reach the email server right now. Your verification email is queued and will be sent automatically — you can also try resending here in a moment.";

export const VERIFICATION_UNAVAILABLE_MESSAGE =
  'No email server is available right now, so your verification email is queued and will be sent automatically. Sign in after confirming your email — staff at the health center can also confirm it in person.';

export const VERIFICATION_REQUIRED_MESSAGE = 'Please verify your email first';

/** Generic resend answer — identical whether or not the address exists
 *  (no account enumeration). */
export const RESEND_GENERIC_MESSAGE =
  'If this email address is registered and still unverified, a new verification email is on its way.';

const VERIFY_EMAIL_SCHEMA = z.object({ token: z.string().min(16).max(256) });

/* ------------------------------------------- patient password recovery --- */

/** Same answer for every request (no account enumeration), whatever happened. */
export const PASSWORD_RESET_REQUESTED_MESSAGE =
  'If this email belongs to a verified PeekSee patient account, a link to reset the password is on its way. ' +
  'It works once and expires soon. No email after a few minutes? Check spam, or ask staff at the health center.';
const RESET_INVALID = 'This password reset link is not valid. Request a new one.';
const RESET_USED = 'This password reset link has already been used. Request a new one if you still need it.';
const RESET_EXPIRED = 'This password reset link has expired. Request a new one.';

const FORGOT_SCHEMA = z.object({ email: z.string().trim().email('Enter a valid email address').max(254) });
const RESET_CHECK_SCHEMA = z.object({ token: z.string().min(16).max(256) });
const RESET_SCHEMA = z.object({
  token: z.string().min(16).max(256),
  password: z.string().min(1, 'Enter a new password').max(PASSWORD_MAX_LENGTH),
});

/** Who may recover a password by email: a patient whose email is verified and whose account is not deactivated. */
function mayRecoverPassword(user: { role: string; email_verified: number; status: string } | undefined): boolean {
  return !!user && user.role === 'patient' && user.email_verified === 1 && user.status !== 'disabled';
}
const RESEND_SCHEMA = z.object({ email: z.string().email('Enter a valid email address') });

/** Issues a one-time verification token: 32 random bytes, stored SHA-256
 *  hashed, expiring, replacing any previous token for the user (a resend
 *  invalidates earlier links). */
export function issueVerificationToken(
  db: Database.Database,
  config: AppConfig,
  userId: number,
): { raw: string; hash: string; expiresAt: string } {
  const raw = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(raw).digest('hex');
  const expiresAt = new Date(Date.now() + config.EMAIL_VERIFICATION_TTL_MINUTES * 60_000).toISOString();
  const replace = db.transaction(() => {
    db.prepare(`DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'email_verification'`).run(userId);
    db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES (?, 'email_verification', ?, ?)`).run(
      userId,
      tokenHash,
      expiresAt,
    );
  });
  replace();
  return { raw, hash: tokenHash, expiresAt };
}

/** Base for links inside emails. APP_BASE_URL is authoritative (it must be
 *  an address the patient's phone can reach — not localhost); it falls back
 *  to the request origin only when unset (local development). */
function verificationBaseUrl(config: AppConfig, origin: string): string {
  return config.APP_BASE_URL ? config.APP_BASE_URL.replace(/\/+$/, '') : origin;
}

/** UI-facing message per delivery outcome — the UI must never claim "sent"
 *  unless the SMTP send succeeded. */
export function deliveryMessage(delivery: EmailDelivery): string {
  if (delivery === 'sent') return VERIFICATION_SENT_MESSAGE;
  if (delivery === 'queued') return VERIFICATION_QUEUED_MESSAGE;
  return VERIFICATION_UNAVAILABLE_MESSAGE;
}

/** Builds the verification link, enqueues the mail through the outbox and
 *  attempts immediate delivery. The raw token only ever appears inside the
 *  email body/outbox row — it is never logged or returned to the client. */
export async function sendVerificationEmail(
  db: Database.Database,
  config: AppConfig,
  emailService: EmailService,
  audit: AuditService,
  user: { id: number; email: string },
  origin: string,
): Promise<{ delivery: EmailDelivery; failure?: SmtpFailureSummary }> {
  const token = issueVerificationToken(db, config, user.id);
  // The new token killed every earlier verification link for this user: stop
  // retrying their older unsent verification emails (only those) so they
  // never get duplicates with dead links.
  supersedePendingEmails(db, user.id, 'email_verification');
  const link = `${verificationBaseUrl(config, origin)}/verify-email?token=${token.raw}`;
  const { delivery, failure } = await emailService.send(
    {
      to: user.email,
      subject: 'Verify your PeekSee account',
      text: `Welcome to PeekSee.\n\nPlease verify your email address to activate your account:\n${link}\n\nThis link expires after ${Math.round(config.EMAIL_VERIFICATION_TTL_MINUTES / 60)} hours and can be used once.`,
      purpose: 'email_verification',
      token: { hash: token.hash, expiresAt: token.expiresAt },
    },
    user.id,
  );
  // The token issuance itself is audit-logged; the send outcome is logged
  // inside the email service (email.sent / email.send_failed / …).
  audit.log({
    actorId: user.id,
    action: 'email.verification_sent',
    entityType: 'user',
    entityId: user.id,
    details: { delivery },
  });
  return { delivery, failure };
}

/** Development only: the failure stage + SMTP codes (never credentials) on
 *  the signup response, so the cause is visible in the browser. Production
 *  responses never carry it. */
function signupEmailDiagnostic(config: AppConfig, failure?: SmtpFailureSummary): { diagnostic?: SmtpFailureSummary } {
  return config.NODE_ENV !== 'production' && failure ? { diagnostic: failure } : {};
}

export function createAuthRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
  emailService: EmailService,
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(db, config);

  const resendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    // Anti-spam per ADDRESS (not per IP): one kiosk serves many patients.
    keyGenerator: (req) => String((req.body as { email?: string } | undefined)?.email ?? req.ip),
    message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } },
  });

  const registerLimiter = rateLimit({
    windowMs: config.REGISTER_RATE_LIMIT_WINDOW_MS,
    max: config.REGISTER_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many registration attempts. Try again later.' } },
  });
  const loginLimiter = rateLimit({
    windowMs: config.LOGIN_RATE_LIMIT_WINDOW_MS,
    max: config.LOGIN_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many sign-in attempts. Try again later.' } },
  });

  // Per-ACCOUNT lockout after repeated failed sign-ins (System Settings →
  // "Lock after failed logins"; off until a SuperAdmin sets it). Keyed by the
  // email, not the IP, so one person's mistakes at the shared kiosk don't lock
  // out everyone else. Successful sign-ins don't count.
  const failedLoginLockout = rateLimit({
    windowMs: LOCKOUT_WINDOW_MS,
    limit: () => getPortalSettings(db).loginLockoutAttempts || 1,
    skip: () => getPortalSettings(db).loginLockoutAttempts === 0,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `account:${String((req.body as { email?: unknown } | undefined)?.email ?? '').trim().toLowerCase()}`,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      const email = String((req.body as { email?: unknown } | undefined)?.email ?? '');
      auditAuth.loginFailed(audit, email, 'account_locked');
      res.status(429).json({
        error: { code: 'ACCOUNT_LOCKED', message: `Too many failed sign-in attempts for this account. Try again in ${LOCKOUT_WINDOW_MS / 60_000} minutes.` },
      });
    },
  });

  /** The portal comes from the ROUTE, never from the request body. */
  router.post(
    '/:portal/login',
    loginLimiter,
    failedLoginLockout,
    validate(loginSchema),
    asyncHandler(async (req, res) => {
      const portal = parsePortal(req.params.portal);
      if (!portal) throw new ApiError(400, 'VALIDATION', 'Unknown portal');
      const { email, password } = req.body as z.infer<typeof loginSchema>;
      const user = findUserByEmail(db, email);

      // Password first: wrong credentials always get the generic message,
      // regardless of portal (no account enumeration across portals).
      if (!user || !(await verifyPassword(user.password_hash, password))) {
        auditAuth.loginFailed(audit, email, 'invalid_credentials');
        throw Errors.invalidCredentials();
      }
      // Patient accounts must complete email verification before they can
      // reach any protected feature (checked before the approval status —
      // the message tells them exactly what to do, and the client offers a
      // resend option on this code).
      if (user.role === 'patient' && !user.email_verified) {
        audit.log({ actorId: null, action: 'auth.unverified_email', details: { email } });
        throw new ApiError(403, 'EMAIL_UNVERIFIED', VERIFICATION_REQUIRED_MESSAGE);
      }
      // Patients no longer wait for Admin approval: email verification
      // activates the account (the Admin only issues the Patient ID, which
      // never blocks sign-in). Admin/HealthWorker pending rules unchanged.
      if (user.status === 'pending' && user.role !== 'patient') {
        auditAuth.loginFailed(audit, email, 'pending_approval');
        throw Errors.pendingApproval();
      }
      if (user.status === 'disabled') {
        auditAuth.loginFailed(audit, email, 'account_disabled');
        throw Errors.disabledAccount();
      }
      rejectExpiredTempPassword(audit, user, email);

      // Only after the password verifies: is the account for THIS portal?
      if (!PORTAL_ROLES[portal].includes(user.role)) {
        audit.log({
          actorId: null,
          action: 'auth.portal_denied',
          details: { attemptedPortal: portal, actualRole: user.role, email },
        });
        // No session cookie on a denied attempt.
        throw Errors.portalMismatch();
      }

      const token = issueSession(db, config, user, portal, req);
      // First use ends a temporary password's 24 h window (migration 015).
      db.prepare(
        `UPDATE users SET last_login_at = datetime('now'), temp_password_expires_at = NULL WHERE id = ?`,
      ).run(user.id);
      auditAuth.loginSuccess(audit, user.id, user.role);

      res.cookie(AUTH_COOKIE, token, {
        httpOnly: true,
        sameSite: 'strict',
        secure: config.COOKIE_SECURE,
        maxAge: config.JWT_EXPIRES_MINUTES * 60 * 1000,
        path: '/',
      });
      const patientId =
        user.role === 'patient'
          ? ((db.prepare(`SELECT uuid FROM patients WHERE user_id = ? AND deleted_at IS NULL`).get(user.id) as
              | { uuid: string }
              | undefined)?.uuid ?? null)
          : null;
      res.json({ user: toPublicUserResolved(db, user), portal, patientId });
    }),
  );

  /**
   * Portal sign-up: the role is assigned by the route. Existing approval
   * behavior per portal is unchanged (pending states, SuperAdmin approval,
   * patient verification by an Admin).
   */
  router.post(
    '/:portal/signup',
    registerLimiter,
    validate(portalSignupSchema),
    asyncHandler(async (req, res) => {
      const portal = parsePortal(req.params.portal);
      if (!portal) throw new ApiError(400, 'VALIDATION', 'Unknown portal');
      const body = req.body as z.infer<typeof portalSignupSchema>;
      if (portal === 'patient') assertPatientSignupOpen(db);
      if (body.password.length > PASSWORD_MAX) {
        throw new ApiError(400, 'VALIDATION', 'Password is too long');
      }
      assertPasswordPolicy(db, body.password);

      const existing = findUserByEmail(db, body.email);
      if (existing) {
        const existingPortal = roleToPortal(existing.role);
        if (!existingPortal || existingPortal !== portal) {
          // The email belongs to an account of a different portal.
          audit.log({
            actorId: null,
            action: 'auth.portal_denied',
            details: { attemptedPortal: portal, actualRole: existing.role, email: body.email, context: 'signup_duplicate_email' },
          });
          throw Errors.portalMismatch();
        }
        throw Errors.conflict('An account with this email already exists');
      }

      // The registerable role per portal is the portal key itself
      // (admin → 'admin', healthworker → 'healthworker', patient → 'patient').
      // superadmin is never self-registerable — seeded from env only.
      const role = portal;
      if (role === 'patient') checkSignupConsent(db, config, body.consent);
      const { userId } = await createPendingAccount(db, audit, {
        ...body,
        role,
        facilityCode: body.facilityCode,
      });
      if (role === 'patient') storeSignupConsent(db, audit, userId, body.consent);
      // Patient accounts require email verification (the Email Address field
      // is the verification channel, not just contact information). The
      // response carries the honest delivery outcome — the UI must never say
      // "email sent" unless delivery === 'sent'.
      let email: { delivery: EmailDelivery; message: string; diagnostic?: SmtpFailureSummary } | undefined;
      if (role === 'patient') {
        const origin = `${req.protocol}://${req.get('host')}`;
        const result = await sendVerificationEmail(db, config, emailService, audit, { id: userId, email: body.email }, origin);
        email = {
          delivery: result.delivery,
          message: deliveryMessage(result.delivery),
          ...signupEmailDiagnostic(config, result.failure),
        };
      }
      res.status(201).json({ userId, status: 'pending', portal, email });
    }),
  );

  /** One-time email verification (public — the user may not be signed in).
   *  The token is validated server-side: hashed, expiring, single-use. The
   *  token may arrive in the body (form submit) or the query (the emailed
   *  link carries ?token=…). Distinct codes let the landing page show
   *  success / expired / used / invalid states. */
  router.post('/patient/verify-email', (req, res) => {
    const candidate =
      (req.body as { token?: unknown } | undefined)?.token ??
      (typeof req.query.token === 'string' ? req.query.token : undefined);
    const parsed = VERIFY_EMAIL_SCHEMA.safeParse({ token: candidate });
    if (!parsed.success) {
      audit.log({ actorId: null, action: 'email.verification_failed', details: { reason: 'malformed' } });
      throw new ApiError(
        400,
        'INVALID_TOKEN',
        'This verification link is invalid. Request a new one below.',
      );
    }

    const tokenHash = createHash('sha256').update(parsed.data.token).digest('hex');
    const row = db
      .prepare(`SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = 'email_verification'`)
      .get(tokenHash) as
      | { id: number; user_id: number; expires_at: string; used_at: string | null }
      | undefined;

    const fail = (code: string, message: string, reason: string) => {
      audit.log({ actorId: null, action: 'email.verification_failed', details: { reason } });
      throw new ApiError(400, code, message);
    };
    if (!row) return fail('INVALID_TOKEN', 'This verification link is invalid. Request a new one below.', 'invalid');
    if (row.used_at) {
      return fail(
        'TOKEN_USED',
        'This verification link has already been used. Your email may already be verified — sign in to continue.',
        'used',
      );
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      return fail('TOKEN_EXPIRED', 'This verification link has expired. Request a new one below.', 'expired');
    }
    // An invited account activates only through its invitation (P6).
    if (isAwaitingActivation(findUserById(db, row.user_id))) {
      return fail('INVALID_TOKEN', 'This verification link is invalid. Request a new one below.', 'awaiting_invitation');
    }

    // Email verification ACTIVATES the patient account — no Admin approval is
    // needed to sign in (Admin verification only issues the Patient ID). The
    // activation is recorded in the audit log.
    db.prepare(
      `UPDATE users
       SET email_verified = 1, email_verified_at = COALESCE(email_verified_at, datetime('now')),
           status = 'active', updated_at = datetime('now')
       WHERE id = ?`,
    ).run(row.user_id);
    db.prepare(`UPDATE email_tokens SET used_at = datetime('now') WHERE id = ?`).run(row.id);
    audit.log({
      actorId: row.user_id,
      action: 'email.verification_completed',
      entityType: 'user',
      entityId: row.user_id,
      details: { activatedAccount: true },
    });
    res.json({ ok: true, message: 'Your email address is verified.' });
  });

  /** Resend the verification email (rate-limited per address). The response
   *  is identical whether or not the address exists — never reveal whether
   *  the email is registered or already verified. */
  router.post(
    '/patient/resend-verification',
    resendLimiter,
    validate(RESEND_SCHEMA),
    asyncHandler(async (req, res) => {
      const { email } = req.body as z.infer<typeof RESEND_SCHEMA>;
      const user = findUserByEmail(db, email);
      if (user && user.role === 'patient' && !user.email_verified && !isAwaitingActivation(user)) {
        const origin = `${req.protocol}://${req.get('host')}`;
        const result = await sendVerificationEmail(db, config, emailService, audit, user, origin);
        audit.log({ actorId: user.id, action: 'email.verification_resend', entityType: 'user', entityId: user.id, details: { delivery: result.delivery } });
        // Same generic wording for a real send — the delivery outcome is
        // shared with queued/unavailable below so the UI can stay honest.
        res.json({
          ok: true,
          delivery: result.delivery,
          message:
            result.delivery === 'sent' ? RESEND_GENERIC_MESSAGE : deliveryMessage(result.delivery),
        });
        return;
      }
      // No such account / already verified / non-patient: the generic answer.
      // delivery mirrors what a real send attempt would produce right now
      // (expectedDelivery) so the response never reveals existence.
      const delivery = emailService.expectedDelivery;
      res.json({
        ok: true,
        delivery,
        message: delivery === 'sent' ? RESEND_GENERIC_MESSAGE : deliveryMessage(delivery),
      });
    }),
  );

  /* ------------------------------------- patient password recovery (H4) ---
   * Self-service reset for PATIENT accounts by email. Staff passwords are
   * reset by a SuperAdmin (users.ts), unchanged. Tokens: 32 random bytes,
   * stored SHA-256 hashed in email_tokens (purpose 'password_reset'),
   * PASSWORD_RESET_TTL_MINUTES, single use, one live token per account.
   * The link carries the token in the URL FRAGMENT (#token=…), which
   * browsers never send to the server or in a Referer header.
   */
  const recoveryIpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: config.PASSWORD_RESET_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } },
  });
  const forgotAddressLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 3,
    standardHeaders: true,
    legacyHeaders: false,
    // Per ADDRESS (one kiosk serves many patients): limits mail-bombing one inbox.
    keyGenerator: (req) => `reset:${String((req.body as { email?: unknown } | undefined)?.email ?? '').trim().toLowerCase()}`,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many reset requests for this address. Try again later.' } },
  });

  router.post(
    '/patient/forgot-password',
    recoveryIpLimiter,
    forgotAddressLimiter,
    validate(FORGOT_SCHEMA),
    asyncHandler(async (req, res) => {
      const { email } = req.body as z.infer<typeof FORGOT_SCHEMA>;
      const user = findUserByEmail(db, email);
      if (user && mayRecoverPassword(user)) {
        const raw = randomBytes(32).toString('base64url');
        const tokenHash = createHash('sha256').update(raw).digest('hex');
        const expiresAt = new Date(Date.now() + config.PASSWORD_RESET_TTL_MINUTES * 60_000).toISOString();
        db.transaction(() => {
          // One live link per account: a new request kills the earlier ones.
          db.prepare(`DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'password_reset' AND used_at IS NULL`).run(user.id);
          db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES (?, 'password_reset', ?, ?)`).run(
            user.id,
            tokenHash,
            expiresAt,
          );
        })();
        // Earlier unsent reset emails carry dead links: stop retrying them.
        supersedePendingEmails(db, user.id, 'password_reset');
        const origin = `${req.protocol}://${req.get('host')}`;
        const link = `${verificationBaseUrl(config, origin)}/reset-password#token=${raw}`;
        // Queued in the outbox when SMTP is down; the answer never says which.
        const { delivery } = await emailService.send(
          {
            to: user.email,
            subject: 'Reset your PeekSee password',
            text:
              `We received a request to reset the password for your PeekSee patient account.\n\n` +
              `Choose a new password here:\n${link}\n\n` +
              `This link works once and expires in ${config.PASSWORD_RESET_TTL_MINUTES} minutes. ` +
              `If you did not ask for this, ignore this email — your password stays the same.`,
            purpose: 'password_reset',
            token: { hash: tokenHash, expiresAt },
          },
          user.id,
        );
        audit.log({
          actorId: user.id,
          action: 'auth.password_reset_requested',
          entityType: 'user',
          entityId: user.id,
          details: { delivery },
        });
      }
      res.json({ ok: true, message: PASSWORD_RESET_REQUESTED_MESSAGE });
    }),
  );

  /** A reset token's row and account, or a 400 with a distinct code (invalid / used / expired). */
  function resetTokenOwner(token: string) {
    const row = db
      .prepare(`SELECT id, user_id, expires_at, used_at FROM email_tokens WHERE token_hash = ? AND purpose = 'password_reset'`)
      .get(createHash('sha256').update(token).digest('hex')) as
      | { id: number; user_id: number; expires_at: string; used_at: string | null }
      | undefined;
    if (!row) throw new ApiError(400, 'INVALID_TOKEN', RESET_INVALID);
    if (row.used_at) throw new ApiError(400, 'TOKEN_USED', RESET_USED);
    if (new Date(row.expires_at).getTime() < Date.now()) throw new ApiError(400, 'TOKEN_EXPIRED', RESET_EXPIRED);
    const user = db.prepare(`SELECT id, role, email_verified, status FROM users WHERE id = ?`).get(row.user_id) as
      | { id: number; role: string; email_verified: number; status: string }
      | undefined;
    // Deactivated (or re-addressed, unverified) since the link was sent.
    if (!mayRecoverPassword(user)) throw new ApiError(400, 'INVALID_TOKEN', RESET_INVALID);
    return { row, user: user! };
  }

  /** Lets the reset screen show "expired / used / invalid" before the patient types. Consumes nothing. */
  router.post('/patient/reset-password/check', recoveryIpLimiter, validate(RESET_CHECK_SCHEMA), (req, res) => {
    resetTokenOwner((req.body as z.infer<typeof RESET_CHECK_SCHEMA>).token);
    res.json({ ok: true });
  });

  router.post(
    '/patient/reset-password',
    recoveryIpLimiter,
    validate(RESET_SCHEMA),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof RESET_SCHEMA>;
      resetTokenOwner(body.token); // early answer before the (slow) hash
      assertPasswordPolicy(db, body.password);
      const passwordHash = await hashPassword(body.password);
      const jtis = db.transaction(() => {
        // Re-checked inside the transaction: two tabs racing with one link → one wins.
        const { row, user } = resetTokenOwner(body.token);
        db.prepare(
          `UPDATE users SET password_hash = ?, must_change_password = 0, temp_password_expires_at = NULL,
             updated_at = datetime('now') WHERE id = ?`,
        ).run(passwordHash, user.id);
        db.prepare(`UPDATE email_tokens SET used_at = datetime('now') WHERE id = ?`).run(row.id);
        db.prepare(`DELETE FROM email_tokens WHERE user_id = ? AND purpose = 'password_reset' AND used_at IS NULL`).run(user.id);
        // Every signed-in device must sign in again with the new password.
        const active = (
          db.prepare(`SELECT jti FROM sessions WHERE user_id = ? AND revoked_at IS NULL`).all(user.id) as { jti: string }[]
        ).map((r) => r.jti);
        db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL`).run(user.id);
        audit.log({
          actorId: user.id,
          action: 'auth.password_reset_completed',
          entityType: 'user',
          entityId: user.id,
          details: { sessionsRevoked: active.length },
        });
        return active;
      })();
      disconnectSessions(jtis);
      res.json({ ok: true, message: 'Your password has been changed. Sign in with your new password.' });
    }),
  );

  /* --------------------------------------- patient invitations (P6) ---
   * Public: the invited patient has no password yet, so no session. The
   * token alone (sent as #token=… and posted in the body, never in a URL the
   * server sees) names the account. Rate-limited per IP like password
   * recovery. Answers never reveal an email or patient for a bad token.
   */
  router.post('/patient/invitation/check', recoveryIpLimiter, validate(RESET_CHECK_SCHEMA), (req, res) => {
    const { user } = invitationOwner(db, (req.body as z.infer<typeof RESET_CHECK_SCHEMA>).token);
    // The token holder received it at this address; they need it to sign in.
    res.json({ ok: true, email: user.email });
  });

  router.post(
    '/patient/invitation/accept',
    recoveryIpLimiter,
    validate(RESET_SCHEMA),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof RESET_SCHEMA>;
      invitationOwner(db, body.token); // early answer before the (slow) hash
      assertPasswordPolicy(db, body.password);
      const passwordHash = await hashPassword(body.password);
      // Re-checked and consumed in one transaction: of two racing tabs, one wins.
      const { email } = activateInvitedAccount(db, audit, body.token, passwordHash);
      res.json({ ok: true, email, message: 'Your account is active. Sign in with your email address and new password.' });
    }),
  );

  /** Patient email change (audit M1): the link sent to the NEW address.
   *  Public (it may be opened on another device); the token alone decides
   *  which account changes. */
  router.post(
    '/patient/confirm-email-change',
    recoveryIpLimiter,
    validate(RESET_CHECK_SCHEMA),
    asyncHandler(async (req, res) => {
      await confirmEmailChange(db, emailService, audit, (req.body as { token: string }).token);
      res.json({ ok: true, message: 'Your new email address is confirmed. Use it to sign in from now on.' });
    }),
  );

  /* --------------------------------------------------- legacy endpoints ---
   * POST /api/auth/login (role-agnostic sign-in) was RETIRED (audit H6): no
   * supported client used it, and it carried no IP rate limit. Every sign-in
   * goes through POST /api/auth/:portal/login above (rate limit, account
   * lockout, portal-role check). The path now answers 404 like any unknown
   * API route — no credential is read there.
   * /register keeps the old role-in-body contract (compatibility shim for
   * existing tests/seed flows) and only ever creates pending accounts.
   */
  router.post(
    '/register',
    registerLimiter,
    validate(registerSchema),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof registerSchema>;
      if (body.role === 'patient') assertPatientSignupOpen(db);
      if (body.password.length > PASSWORD_MAX) {
        throw new ApiError(400, 'VALIDATION', 'Password is too long');
      }
      assertPasswordPolicy(db, body.password);
      const existing = findUserByEmail(db, body.email);
      if (existing) throw Errors.conflict('An account with this email already exists');
      if (body.role === 'patient') checkSignupConsent(db, config, body.consent);
      const { userId } = await createPendingAccount(db, audit, body);
      if (body.role === 'patient') storeSignupConsent(db, audit, userId, body.consent);
      let email: { delivery: EmailDelivery; message: string; diagnostic?: SmtpFailureSummary } | undefined;
      if (body.role === 'patient') {
        const origin = `${req.protocol}://${req.get('host')}`;
        const result = await sendVerificationEmail(db, config, emailService, audit, { id: userId, email: body.email }, origin);
        email = {
          delivery: result.delivery,
          message: deliveryMessage(result.delivery),
          ...signupEmailDiagnostic(config, result.failure),
        };
      }
      // SuperAdmin cannot self-register; it is seeded from the environment only.
      res.status(201).json({ userId, status: 'pending', email });
    }),
  );

  router.post('/logout', requireAuth, (req, res) => {
    if (req.sessionJti) {
      db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE jti = ?`).run(req.sessionJti);
      // P8: a signed-out session's open live connection ends too (no stale socket).
      disconnectSessions([req.sessionJti]);
    }
    auditAuth.logout(audit, req.user!.id);
    res.clearCookie(AUTH_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  router.get('/me', requireAuth, (req, res) => {
    const user = req.user!;
    const patientId =
      user.role === 'patient'
        ? ((db.prepare(`SELECT uuid FROM patients WHERE user_id = ? AND deleted_at IS NULL`).get(user.id) as
            | { uuid: string }
            | undefined)?.uuid ?? null)
        : null;
    res.json({ user: toPublicUserResolved(db, user), portal: req.portal ?? null, patientId });
  });

  return router;
}

/** Shared pending-account creation for the portal + legacy sign-up flows. */
async function createPendingAccount(
  db: Database.Database,
  audit: AuditService,
  body: {
    role: string;
    email: string;
    password: string;
    fullName: string;
    phone?: string;
    facilityCode?: string;
    dob?: string;
    gender?: 'male' | 'female' | 'other' | 'unspecified';
    address?: string;
  },
): Promise<{ userId: number }> {
  let facilityId: number | null = null;
  if (body.facilityCode) {
    const facility = db.prepare(`SELECT id FROM facilities WHERE code = ? AND status = 'active'`).get(body.facilityCode) as
      | { id: number }
      | undefined;
    if (!facility) {
      throw new ApiError(400, 'VALIDATION', 'Unknown facility code', { facilityCode: body.facilityCode });
    }
    facilityId = facility.id;
  }

  if (body.role === 'patient' && (!body.dob || !body.gender)) {
    throw new ApiError(400, 'VALIDATION', 'Date of birth and gender are required for patient registration');
  }

  const passwordHash = await hashPassword(body.password);
  const create = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO users (email, password_hash, full_name, phone, role, status, facility_id)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(body.email, passwordHash, body.fullName, body.phone ?? null, body.role, facilityId);
    const userId = Number(result.lastInsertRowid);
    if (body.role === 'patient') {
      // Demographics snapshot + the clinical record. The Patient ID is
      // assigned automatically on insert (migration 008); no Admin step.
      db.prepare(
        `INSERT INTO patient_registrations (user_id, dob, gender, address) VALUES (?, ?, ?, ?)`,
      ).run(userId, body.dob!, body.gender!, body.address ?? null);
      db.prepare(
        `INSERT INTO patients (full_name, dob, gender, phone, email, address, status, user_id, registration_source)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, 'online')`,
      ).run(body.fullName, body.dob!, body.gender!, body.phone ?? null, body.email, body.address ?? null, userId);
    }
    return userId;
  });
  const userId = create();
  auditAuth.register(audit, userId, body.role);
  return { userId };
}
