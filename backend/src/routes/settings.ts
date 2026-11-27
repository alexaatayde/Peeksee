import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { verifyPassword, hashPassword } from '../lib/argon.js';
import { findUserById, toPublicUserResolved } from '../db/index.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { assertPasswordPolicy } from '../services/portalSettings.js';
import type { EmailService } from '../services/emailService.js';
import { cancelEmailChange, requestEmailChange, resendEmailChange } from '../services/emailChange.js';
import { parseUserAgent } from '../lib/device.js';
import { disconnectSessions } from '../socket/events.js';

/**
 * Settings endpoints (Increment 4): the current user's own profile, password,
 * and device sessions. Matches the Stitch Settings page (Account & Profile /
 * Session & Device).
 */

const profileSchema = z.object({
  fullName: z.string().min(2, 'Enter your full name').max(120),
  email: z.string().email('Enter a valid email address'),
  phone: z.string().max(40).optional(),
});

const emailChangeSchema = z.object({ email: z.string().trim().email('Enter a valid email address').max(254) });

const sessionIdSchema = z.object({ id: z.coerce.number().int().positive() });

interface OwnSessionRow {
  id: number;
  jti: string;
  created_at: string;
  expires_at: string;
  user_agent: string | null;
  last_seen_at: string | null;
}

/** SQLite datetime('now') values are UTC without a zone ("2026-11-16 09:00:00"). */
function dbTimeToIso(value: string): string {
  return value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
}

const passwordSchema = z.object({
  oldPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(128),
});

export function createSettingsRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
  emailService?: EmailService,
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(db, config);
  const patientOnly = (req: { user?: { role: string } }) => {
    if (req.user?.role !== 'patient') throw Errors.forbidden('Only patient accounts change their email here.');
  };
  // Verification emails per account: 5 per hour (requests and resends together).
  const emailChangeLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `email-change:${(req as { user?: { id: number } }).user?.id ?? req.ip}`,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many email change requests. Try again later.' } },
  });

  router.patch('/profile', requireAuth, validate(profileSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof profileSchema>;
    const user = req.user!;

    const emailTaken = db
      .prepare(`SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id != ?`)
      .get(body.email, user.id);
    if (emailTaken) throw Errors.conflict('An account with this email already exists');
    // Patients: the sign-in email changes only after the new address is confirmed (audit M1).
    if (user.role === 'patient' && body.email.trim().toLowerCase() !== user.email.toLowerCase()) {
      throw new ApiError(
        409,
        'EMAIL_CHANGE_NEEDS_VERIFICATION',
        'To change your email, use "Change email" — we send a confirmation link to the new address first.',
      );
    }

    db.prepare(
      `UPDATE users SET full_name = ?, email = ?, phone = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(body.fullName, body.email, body.phone ?? null, user.id);
    audit.log({
      actorId: user.id,
      action: 'settings.profile_updated',
      entityType: 'user',
      entityId: user.id,
    });
    const fresh = findUserById(db, user.id)!;
    res.json({ user: toPublicUserResolved(db, fresh) });
  }));

  /** Patient: request an email change — the new address must be confirmed by link. */
  router.post(
    '/email-change',
    requireAuth,
    emailChangeLimiter,
    validate(emailChangeSchema),
    asyncHandler(async (req, res) => {
      patientOnly(req);
      if (!emailService) throw new ApiError(503, 'EMAIL_UNAVAILABLE', 'Email is not available on this unit.');
      const origin = `${req.protocol}://${req.get('host')}`;
      const result = await requestEmailChange(db, config, emailService, audit, req.user!, (req.body as { email: string }).email, origin);
      res.status(202).json({ ...result, user: toPublicUserResolved(db, findUserById(db, req.user!.id)!) });
    }),
  );

  /** Patient: send a new confirmation link for the pending address. */
  router.post(
    '/email-change/resend',
    requireAuth,
    emailChangeLimiter,
    asyncHandler(async (req, res) => {
      patientOnly(req);
      if (!emailService) throw new ApiError(503, 'EMAIL_UNAVAILABLE', 'Email is not available on this unit.');
      const origin = `${req.protocol}://${req.get('host')}`;
      res.json(await resendEmailChange(db, config, emailService, req.user!, origin));
    }),
  );

  /** Patient: cancel the pending change. */
  router.delete('/email-change', requireAuth, (req, res) => {
    patientOnly(req);
    cancelEmailChange(db, audit, req.user!);
    res.json({ user: toPublicUserResolved(db, findUserById(db, req.user!.id)!) });
  });

  router.patch('/password', requireAuth, validate(passwordSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof passwordSchema>;
    const user = req.user!;

    if (!(await verifyPassword(user.password_hash, body.oldPassword))) {
      throw new ApiError(400, 'VALIDATION', 'Current password is incorrect');
    }
    // After a reset, the new password must differ from the temporary one.
    if (user.must_change_password === 1 && body.newPassword === body.oldPassword) {
      throw new ApiError(400, 'VALIDATION', 'Choose a new password, not the temporary one');
    }
    assertPasswordPolicy(db, body.newPassword);
    const passwordHash = await hashPassword(body.newPassword);
    // A self-chosen password ends any forced change / temporary password (migration 015).
    db.prepare(
      `UPDATE users SET password_hash = ?, must_change_password = 0, temp_password_expires_at = NULL,
         updated_at = datetime('now') WHERE id = ?`,
    ).run(passwordHash, user.id);
    // A password change revokes every other device session, live sockets included.
    const otherJtis = (
      db.prepare(`SELECT jti FROM sessions WHERE user_id = ? AND jti != ? AND revoked_at IS NULL`).all(
        user.id,
        req.sessionJti ?? '',
      ) as { jti: string }[]
    ).map((r) => r.jti);
    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND jti != ?`).run(
      user.id,
      req.sessionJti ?? '',
    );
    disconnectSessions(otherJtis);
    audit.log({ actorId: user.id, action: 'settings.password_changed', entityType: 'user', entityId: user.id });
    res.json({ ok: true });
  }));

  /**
   * Audit M2: the caller's own sessions that can still be used: not revoked
   * and not past expires_at (the same instant as the token's exp claim).
   * Rows are addressed by their numeric id; the jti never leaves the server,
   * and neither does the IP address. Device fields come from the stored
   * User-Agent and are null when it is missing or unrecognised.
   */
  const ownActiveSessions = (userId: number): OwnSessionRow[] =>
    db
      .prepare(
        `SELECT id, jti, created_at, expires_at, user_agent, last_seen_at FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY COALESCE(last_seen_at, created_at) DESC, id DESC LIMIT 50`,
      )
      .all(userId, new Date().toISOString()) as OwnSessionRow[];

  router.get('/sessions', requireAuth, (req, res) => {
    const rows = ownActiveSessions(req.user!.id);
    const sessions = rows.map((row) => {
      const { browser, os } = parseUserAgent(row.user_agent);
      return {
        id: row.id,
        browser,
        os,
        signedInAt: dbTimeToIso(row.created_at),
        // last_seen_at is refreshed by the auth middleware at most once a minute.
        lastActiveAt: row.last_seen_at ?? dbTimeToIso(row.created_at),
        expiresAt: row.expires_at,
        current: row.jti === req.sessionJti,
      };
    });
    // This device first, then the most recently used.
    sessions.sort((a, b) => Number(b.current) - Number(a.current));
    res.json({ sessions });
  });

  /** Sign out one of the caller's other sessions (not the current one: that is "Log out"). */
  router.delete('/sessions/:id', requireAuth, (req, res) => {
    const parsed = sessionIdSchema.safeParse(req.params);
    if (!parsed.success) throw Errors.notFound('Session');
    // Ownership: only the caller's own live sessions are found; anything else is a 404.
    const session = ownActiveSessions(req.user!.id).find((s) => s.id === parsed.data.id);
    if (!session) throw Errors.notFound('Session');
    if (session.jti === req.sessionJti) throw Errors.conflict('Use Log out to end this session');
    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND user_id = ? AND revoked_at IS NULL`).run(
      session.id,
      req.user!.id,
    );
    disconnectSessions([session.jti]);
    audit.log({
      actorId: req.user!.id,
      action: 'settings.session_revoked',
      entityType: 'user',
      entityId: req.user!.id,
      details: { sessionId: session.id },
    });
    res.json({ ok: true });
  });

  router.post('/sessions/revoke', requireAuth, (req, res) => {
    const userId = req.user!.id;
    const current = req.sessionJti ?? '';
    const others = (
      db.prepare(`SELECT jti FROM sessions WHERE user_id = ? AND jti != ? AND revoked_at IS NULL`).all(userId, current) as {
        jti: string;
      }[]
    ).map((r) => r.jti);
    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND jti != ? AND revoked_at IS NULL`).run(
      userId,
      current,
    );
    // Revoked sessions also lose their live (socket) connection.
    disconnectSessions(others);
    audit.log({
      actorId: userId,
      action: 'settings.sessions_revoked',
      entityType: 'user',
      entityId: userId,
    });
    res.json({ ok: true });
  });

  return router;
}
