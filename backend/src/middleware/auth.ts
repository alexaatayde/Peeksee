import type { NextFunction, Request, Response } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { findUserById, type UserRow } from '../db/index.js';
import { verifyToken, type Portal } from '../lib/jwt.js';
import { Errors } from '../lib/ApiError.js';
import { can, isUnassignedHealthWorker, type Capability } from '../lib/permissions.js';

export const AUTH_COOKIE = 'peeksee_token';

/** How often a session's last_seen_at is written (one UPDATE per minute at most). */
export const LAST_SEEN_THROTTLE_MS = 60_000;

/** The caller's address without the IPv4-mapped IPv6 prefix ("::ffff:"). */
export function clientIp(req: Request): string | null {
  const ip = req.ip ?? req.socket?.remoteAddress ?? null;
  return ip ? ip.replace(/^::ffff:/, '') : null;
}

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
    let session: { id: number; revoked_at: string | null; last_seen_at: string | null } | undefined;
    if (payload.jti) {
      session = db
        .prepare(`SELECT id, revoked_at, last_seen_at FROM sessions WHERE jti = ?`)
        .get(payload.jti) as typeof session;
      if (session?.revoked_at) return next();
    }
    // Active accounts attach. Patients whose email is verified attach too:
    // activation is email-driven now, so a verified patient may still be
    // 'pending' (the Patient ID is assigned automatically at registration;
    // a missing ID only gates screening results and reports, as a fallback).
    // A deactivated ('disabled') account never attaches, whatever its role.
    if (
      user &&
      user.status !== 'disabled' &&
      (user.status === 'active' || (user.role === 'patient' && user.email_verified === 1))
    ) {
      req.user = user;
      req.portal = payload.portal;
      req.sessionJti = payload.jti;
      // Sessions screen: "last seen", throttled to keep writes off every request.
      if (session && (!session.last_seen_at || Date.now() - Date.parse(session.last_seen_at) >= LAST_SEEN_THROTTLE_MS)) {
        db.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`).run(new Date().toISOString(), session.id);
      }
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
      // Defense in depth behind clinicRoleGate: 'healthworker' in a role list
      // never admits an account whose subrole is not assigned.
      if (isUnassignedHealthWorker(req.user)) throw Errors.roleNotAssigned();
      next();
    };
  }

  /** Capability guard (src/lib/permissions.ts). Reads the subrole from the
   *  database row loaded for this request, never from the token. */
  function requireCapability(capability: Capability) {
    return (req: Request, _res: Response, next: NextFunction): void => {
      if (!req.user) throw Errors.unauthorized();
      if (isUnassignedHealthWorker(req.user)) throw Errors.roleNotAssigned();
      if (!can(req.user, capability)) throw Errors.forbidden();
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

  /**
   * Routes shared by staff and the patient portal (one screening, its
   * reports, a patient's screening history): a patient passes through to the
   * handler's own-record checks (assertPatientMaySeeResults /
   * assertCanViewPatient); everyone else needs `capability`. Runs before any
   * lookup, so a refused caller gets the same 403 for a real id and an
   * unknown one (no existence oracle).
   */
  function requireCapabilityOrPatient(capability: Capability) {
    const staff = requireCapability(capability);
    return (req: Request, res: Response, next: NextFunction): void => {
      if (!req.user) throw Errors.unauthorized();
      if (req.user.role === 'patient' && req.portal === 'patient') {
        next();
        return;
      }
      staff(req, res, next);
    };
  }

  return { attachUser, requireAuth, requireRole, requireCapability, requireCapabilityOrPatient, requirePortal };
}
