import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { Errors } from '../lib/ApiError.js';
import { roleToPortal } from '../lib/jwt.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { disconnectSessions } from '../socket/events.js';
import { describeDevice } from '../lib/device.js';

export { describeDevice };

/**
 * SuperAdmin Sessions screen (Phase 2): every signed-in session on the unit,
 * across all portals, with "End" and "End all except mine". Ending a session
 * revokes its token (the auth middleware and the socket handshake both
 * refuse revoked sessions) and drops its live socket connections.
 */

const idParamSchema = z.object({ id: z.coerce.number().int().positive() });
const emptyBodySchema = z.object({}).strict();

interface SessionRow {
  id: number;
  jti: string;
  user_id: number;
  created_at: string;
  expires_at: string;
  user_agent: string | null;
  ip: string | null;
  last_seen_at: string | null;
  full_name: string;
  email: string;
  role: string;
}

/** Patients sign in from their own networks: show only the first half of their address. */
function displayIp(ip: string | null, role: string): string | null {
  if (!ip || role !== 'patient') return ip;
  const v4 = ip.split('.');
  if (v4.length === 4) return `${v4[0]}.${v4[1]}.x.x`;
  const v6 = ip.split(':');
  return `${v6.slice(0, 2).join(':')}:…`;
}

export function createAdminSessionsRouter(db: Database.Database, config: AppConfig, audit: AuditService): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  const activeSessions = (): SessionRow[] =>
    db
      .prepare(
        `SELECT s.id, s.jti, s.user_id, s.created_at, s.expires_at, s.user_agent, s.ip, s.last_seen_at,
                u.full_name, u.email, u.role
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.revoked_at IS NULL AND s.expires_at > ?
         ORDER BY COALESCE(s.last_seen_at, s.created_at) DESC, s.id DESC`,
      )
      .all(new Date().toISOString()) as SessionRow[];

  router.get('/', ...superadminOnly, (req, res) => {
    res.json({
      sessions: activeSessions().map((s) => ({
        id: s.id,
        user: { id: s.user_id, fullName: s.full_name, role: s.role },
        portal: roleToPortal(s.role),
        device: describeDevice(s.user_agent),
        ip: displayIp(s.ip, s.role),
        signedInAt: s.created_at,
        lastSeenAt: s.last_seen_at,
        current: s.jti === req.sessionJti,
      })),
    });
  });

  /** End one session (not your own: that is "Log out"). */
  router.delete('/:id', ...superadminOnly, (req, res) => {
    const parsed = idParamSchema.safeParse(req.params);
    if (!parsed.success) throw Errors.notFound('Session');
    const session = activeSessions().find((s) => s.id === parsed.data.id);
    if (!session) throw Errors.notFound('Session');
    if (session.jti === req.sessionJti) throw Errors.conflict('Use Log out to end your own session');

    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL`).run(session.id);
    disconnectSessions([session.jti]);
    audit.log({
      actorId: req.user!.id,
      action: 'session.revoked',
      entityType: 'user',
      entityId: session.user_id,
      details: { sessionId: session.id, portal: roleToPortal(session.role) },
    });
    res.json({ ok: true });
  });

  /** End every active session except the caller's current one. */
  router.post('/revoke-others', ...superadminOnly, validate(emptyBodySchema), (req, res) => {
    const others = activeSessions().filter((s) => s.jti !== req.sessionJti);
    const revoke = db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL`);
    db.transaction(() => {
      for (const s of others) revoke.run(s.id);
    })();
    disconnectSessions(others.map((s) => s.jti));
    audit.log({
      actorId: req.user!.id,
      action: 'sessions.revoked_others',
      entityType: 'sessions',
      details: { count: others.length },
    });
    res.json({ ok: true, revoked: others.length });
  });

  return router;
}
