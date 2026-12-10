import { Router } from 'express';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type Database from 'better-sqlite3-multiple-ciphers';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import type { GpioProvider, LedMode } from '../services/gpio/index.js';
import { illuminationAllowed } from '../services/gpio/illuminationPolicy.js';

const GPIO_ROLES = ['superadmin', 'admin', 'healthworker'];

const modeSchema = z.object({ mode: z.enum(['off', 'ir', 'white'] as const satisfies readonly LedMode[]) });
const intensitySchema = z.object({ percent: z.number().min(0).max(100) });

export function createGpioRouter(
  db: Database.Database,
  config: AppConfig,
  gpio: GpioProvider,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  // Operator route group (portal-bound; role checks run first, unchanged).
  const operator: RequestHandler[] = [requireRole(...GPIO_ROLES), requirePortal('admin', 'healthworker')];

  router.get('/status', ...operator, asyncHandler(async (_req, res) => {
    res.json(await gpio.getStatus());
  }));

  router.post('/mode', ...operator, illuminationAllowed(config), validate(modeSchema), asyncHandler(async (req, res) => {
    const { mode } = req.body as z.infer<typeof modeSchema>;
    await gpio.setMode(mode);
    audit.log({ actorId: req.user!.id, action: 'gpio.mode_changed', entityType: 'gpio', details: { mode } });
    res.json({ mode });
  }));

  router.post('/intensity', ...operator, illuminationAllowed(config), validate(intensitySchema), asyncHandler(async (req, res) => {
    const { percent } = req.body as z.infer<typeof intensitySchema>;
    await gpio.setIntensity(percent);
    audit.log({ actorId: req.user!.id, action: 'gpio.intensity_changed', entityType: 'gpio', details: { percent } });
    res.json({ percent });
  }));

  return router;
}
