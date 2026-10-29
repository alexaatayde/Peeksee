import type { NextFunction, Request, Response } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { findUserById, type UserRow } from '../db/index.js';
import { verifyToken, type Portal } from '../lib/jwt.js';
import { Errors } from '../lib/ApiError.js';

export const AUTH_COOKIE = 'peeksee_token';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: UserRow;
      /** Portal that issued the session token (JWT claim). */
      portal?: Portal;
      /** Session id (jti) of the current token — device list/revoke. */
      sessionJti?: string;
    }
  }
}

export function createAuthMiddleware(db: Database.Database, config: Pick<AppConfig, 'JWT_SECRET'>) {
  function attachUser(req: Request, _res: Response, next: NextFunction): void {
    const token = (req.cookies as Record<string, string> | undefined)?.[AUTH_COOKIE];
    if (!token) return next();
    const payload = verifyToken(token, config.JWT_SECRET);
    if (!payload) return next();
    const user = findUserById(db, payload.sub);
    // A revoked session (Settings → sign out other devices) fails auth even
    // though the token itself is still unexpired.
    if (payload.jti) {
      const revoked = db
        .prepare(`SELECT 1 FROM sessions WHERE jti = ? AND revoked_at IS NOT NULL`)
        .get(payload.jti);
      if (revoked) return next();
    }
    // Active accounts attach. Patients whose email is verified attach too:
    // activation is email-driven now, so a verified patient may still be
    // 'pending' (the Patient ID is assigned automatically at registration;
    // a missing ID only gates screening results and reports, as a fallback).
    if (user && (user.status === 'active' || (user.role === 'patient' && user.email_verified === 1))) {
      req.user = user;
      req.portal = payload.portal;
      req.sessionJti = payload.jti;
    }
    next();
  }

  function requireAuth(req: Request, _res: Response, next: NextFunction): void {
    if (!req.user) throw Errors.unauthorized();
    next();
  }

  function requireRole(...roles: string[]) {
    return (req: Request, _res: Response, next: NextFunction): void => {
      if (!req.user) throw Errors.unauthorized();
      if (!roles.includes(req.user.role)) throw Errors.forbidden();
      next();
    };
  }

  /**
   * Portal binding: the session's portal claim must be one of the portals
   * this route group belongs to. A patient-portal token is rejected on
   * operator route groups even if the URL is manipulated or the API is
   * called directly (role checks remain in place on top of this).
   */
  function requirePortal(...portals: Portal[]) {
    return (req: Request, _res: Response, next: NextFunction): void => {
      if (!req.user) throw Errors.unauthorized();
      if (!req.portal || !portals.includes(req.portal)) throw Errors.portalMismatch();
      next();
    };
  }

  return { attachUser, requireAuth, requireRole, requirePortal };
}
