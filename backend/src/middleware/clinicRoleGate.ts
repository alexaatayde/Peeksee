import type { NextFunction, Request, Response } from 'express';
import { isUnassignedHealthWorker } from '../lib/permissions.js';

/** What a Health Worker with no assigned subrole may still call (paths under /api):
 *  sign in/out, read /auth/me, and manage their own account (profile, password, devices). */
const ALLOWED = [/^\/auth\//, /^\/settings\//];
/** Read-only public endpoints the sign-in and settings screens use (GET only). */
const ALLOWED_READS = [/^\/meta$/, /^\/health$/, /^\/facilities$/];

/**
 * Fail-closed gate for Health Workers whose clinic role (subrole) a SuperAdmin
 * has not assigned yet. Every other API call answers 403 ROLE_NOT_ASSIGNED,
 * whatever role list a route uses, so an unassigned account never keeps the
 * pre-subrole operator access. Mount on /api after attachUser.
 */
export function clinicRoleGate(req: Request, res: Response, next: NextFunction): void {
  if (!isUnassignedHealthWorker(req.user)) return next();
  const allowed =
    ALLOWED.some((pattern) => pattern.test(req.path)) ||
    (req.method === 'GET' && ALLOWED_READS.some((pattern) => pattern.test(req.path)));
  if (allowed) return next();
  res.status(403).json({
    error: {
      code: 'ROLE_NOT_ASSIGNED',
      message: 'Your clinic role has not been assigned yet. Ask a SuperAdmin to assign it before using the clinic portal.',
    },
  });
}
