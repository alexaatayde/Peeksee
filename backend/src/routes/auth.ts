import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { findUserByEmail, toPublicUserResolved } from '../db/index.js';
import { hashPassword, verifyPassword } from '../lib/argon.js';
import { signToken } from '../lib/jwt.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { AUTH_COOKIE, createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import { auditAuth, type AuditService } from '../services/auditService.js';

const loginSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

const registerSchema = z.object({
  role: z.enum(['admin', 'healthworker', 'patient']),
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  fullName: z.string().min(2, 'Enter your full name').max(120),
  phone: z.string().max(40).optional(),
  facilityCode: z.string().max(40).optional(),
  // Patient demographics (kept in patient_registrations until verification).
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth').optional(),
  gender: z.enum(['male', 'female', 'other', 'unspecified']).optional(),
  address: z.string().max(300).optional(),
});

const PASSWORD_MAX = 128;

export function createAuthRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(db, config);

  router.post(
    '/login',
    validate(loginSchema),
    asyncHandler(async (req, res) => {
      const { email, password } = req.body as z.infer<typeof loginSchema>;
      const user = findUserByEmail(db, email);

      if (!user || !(await verifyPassword(user.password_hash, password))) {
        auditAuth.loginFailed(audit, email, 'invalid_credentials');
        throw Errors.invalidCredentials();
      }
      if (user.status === 'pending') {
        auditAuth.loginFailed(audit, email, 'pending_approval');
        throw Errors.pendingApproval();
      }
      if (user.status === 'disabled') {
        auditAuth.loginFailed(audit, email, 'account_disabled');
        throw Errors.disabledAccount();
      }

      const token = signToken({ sub: user.id, role: user.role }, config.JWT_SECRET, config.JWT_EXPIRES_MINUTES);
      db.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).run(user.id);
      auditAuth.loginSuccess(audit, user.id, user.role);

      res.cookie(AUTH_COOKIE, token, {
        httpOnly: true,
        sameSite: 'strict',
        secure: config.COOKIE_SECURE,
        maxAge: config.JWT_EXPIRES_MINUTES * 60 * 1000,
        path: '/',
      });
      res.json({ user: toPublicUserResolved(db, user) });
    }),
  );

  router.post('/logout', requireAuth, (req, res) => {
    auditAuth.logout(audit, req.user!.id);
    res.clearCookie(AUTH_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  router.get('/me', requireAuth, (req, res) => {
    res.json({ user: toPublicUserResolved(db, req.user!) });
  });

  router.post(
    '/register',
    rateLimit({
      windowMs: config.REGISTER_RATE_LIMIT_WINDOW_MS,
      max: config.REGISTER_RATE_LIMIT_MAX,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: { code: 'RATE_LIMITED', message: 'Too many registration attempts. Try again later.' } },
    }),
    validate(registerSchema),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof registerSchema>;

      if (body.password.length > PASSWORD_MAX) {
        throw new ApiError(400, 'VALIDATION', 'Password is too long');
      }
      const existing = findUserByEmail(db, body.email);
      if (existing) throw Errors.conflict('An account with this email already exists');

      let facilityId: number | null = null;
      if (body.facilityCode) {
        const facility = db.prepare('SELECT id FROM facilities WHERE code = ?').get(body.facilityCode) as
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
          // Demographics snapshot + the pending clinical record the Admin
          // will verify (Phase 2 verification issues the Patient ID).
          db.prepare(
            `INSERT INTO patient_registrations (user_id, dob, gender, address) VALUES (?, ?, ?, ?)`,
          ).run(userId, body.dob!, body.gender!, body.address ?? null);
          db.prepare(
            `INSERT INTO patients (full_name, dob, gender, phone, email, address, status, user_id)
             VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
          ).run(body.fullName, body.dob!, body.gender!, body.phone ?? null, body.email, body.address ?? null, userId);
        }
        return userId;
      });
      const userId = create();
      auditAuth.register(audit, userId, body.role);

      // SuperAdmin cannot self-register; it is seeded from the environment only.
      res.status(201).json({ userId, status: 'pending' });
    }),
  );

  return router;
}
