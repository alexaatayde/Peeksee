import type { NextFunction, Request, Response } from 'express';

/**
 * Maintenance mode: while a restore is staged and the backend is about to
 * restart, every API call except /api/health answers 503, so nothing is
 * written to a database that is about to be replaced (no screenings, no
 * sign-ins). Mount on /api before the routers.
 */

let reason: string | null = null;

export function setMaintenance(message: string | null): void {
  reason = message;
}

export const maintenanceReason = () => reason;

export function maintenanceGate(req: Request, res: Response, next: NextFunction): void {
  if (reason && req.path !== '/health') {
    res.status(503).json({ error: { code: 'MAINTENANCE', message: reason } });
    return;
  }
  next();
}
