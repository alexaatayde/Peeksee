import type { NextFunction, Request, Response } from 'express';

/** What a user who must change their password may still call (paths under /api). */
const ALLOWED = [/^\/auth\//, /^\/settings\/password$/];
/** Read-only public endpoints the sign-in screens use (GET only). */
const ALLOWED_READS = [/^\/meta$/, /^\/health$/, /^\/facilities$/];

/**
 * After a SuperAdmin reset with "require change on next login", the session
 * can only sign out, read /auth/me and set a new password. Every other API
 * call answers 403 PASSWORD_CHANGE_REQUIRED, so skipping the client screen
 * gives no access. Mount on /api after attachUser.
 */
export function passwordChangeGate(req: Request, res: Response, next: NextFunction): void {
  const allowed =
    ALLOWED.some((pattern) => pattern.test(req.path)) ||
    (req.method === 'GET' && ALLOWED_READS.some((pattern) => pattern.test(req.path)));
  if (req.user?.must_change_password === 1 && !allowed) {
    res.status(403).json({
      error: { code: 'PASSWORD_CHANGE_REQUIRED', message: 'Set a new password before continuing' },
    });
    return;
  }
  next();
}
