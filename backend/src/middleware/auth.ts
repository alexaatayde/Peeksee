import type { NextFunction, Request, Response } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { findUserById, type UserRow } from '../db/index.js';
import { verifyToken } from '../lib/jwt.js';
import { Errors } from '../lib/ApiError.js';

export const AUTH_COOKIE = 'peeksee_token';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: UserRow;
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
    if (user && user.status === 'active') {
      req.user = user;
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

  return { attachUser, requireAuth, requireRole };
}
