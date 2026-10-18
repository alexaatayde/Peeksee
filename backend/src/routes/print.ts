import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import type { PrinterProvider } from '../services/printerService.js';

const PRINT_ROLES = ['superadmin', 'admin', 'healthworker'];

/**
 * Printer queue status: provider health + recent jobs. The UI shows this so
 * operators can see queued/printed/failed jobs and printer unavailability.
 */
export function createPrintRouter(db: Database.Database, config: AppConfig, printer: PrinterProvider): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);

  router.get('/queue', requireRole(...PRINT_ROLES), requirePortal('admin', 'healthworker'), asyncHandler(async (_req, res) => {
    const health = await printer.health();
    const jobs = db
      .prepare(
        `SELECT pj.id, pj.status, pj.printer, pj.job_ref, pj.error, pj.created_at, pj.completed_at,
                r.reference, r.report_type, r.screening_id
         FROM print_jobs pj JOIN reports r ON r.id = pj.report_id
         ORDER BY pj.id DESC LIMIT 20`,
      )
      .all();
    res.json({ printer: health, jobs });
  }));

  return router;
}
