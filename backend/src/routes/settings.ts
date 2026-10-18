import { Router } from 'express';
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

const passwordSchema = z.object({
  oldPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(128),
});

export function createSettingsRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(db, config);

  router.patch('/profile', requireAuth, validate(profileSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof profileSchema>;
    const user = req.user!;

    const emailTaken = db
      .prepare(`SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id != ?`)
      .get(body.email, user.id);
    if (emailTaken) throw Errors.conflict('An account with this email already exists');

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

  router.patch('/password', requireAuth, validate(passwordSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof passwordSchema>;
    const user = req.user!;

    if (!(await verifyPassword(user.password_hash, body.oldPassword))) {
      throw new ApiError(400, 'VALIDATION', 'Current password is incorrect');
    }
    const passwordHash = await hashPassword(body.newPassword);
    db.prepare(`UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?`).run(
      passwordHash,
      user.id,
    );
    // A password change revokes every other device session.
    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND jti != ?`).run(
      user.id,
      req.sessionJti ?? '',
    );
    audit.log({ actorId: user.id, action: 'settings.password_changed', entityType: 'user', entityId: user.id });
    res.json({ ok: true });
  }));

  router.get('/sessions', requireAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT jti, created_at, expires_at FROM sessions
         WHERE user_id = ? AND revoked_at IS NULL
         ORDER BY created_at DESC LIMIT 50`,
      )
      .all(req.user!.id) as { jti: string; created_at: string; expires_at: string }[];
    res.json({
      sessions: rows.map((row) => ({
        id: row.jti,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        current: row.jti === req.sessionJti,
      })),
    });
  });

  router.post('/sessions/revoke', requireAuth, (req, res) => {
    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND jti != ?`).run(
      req.user!.id,
      req.sessionJti ?? '',
    );
    audit.log({
      actorId: req.user!.id,
      action: 'settings.sessions_revoked',
      entityType: 'user',
      entityId: req.user!.id,
    });
    res.json({ ok: true });
  });

  return router;
}
