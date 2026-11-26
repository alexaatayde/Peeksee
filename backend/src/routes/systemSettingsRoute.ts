import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { ApiError } from '../lib/ApiError.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import { getBranding, getPortalSettings, LOCKOUT_WINDOW_MS, saveBranding, savePortalSettings, type PortalSettings } from '../services/portalSettings.js';

/**
 * SuperAdmin System Settings (Phase 5).
 *  - GET /api/system/settings   editable settings, report branding, and the
 *                               environment-controlled values (read-only, no secrets)
 *  - PUT /api/system/settings   save (all editable fields at once)
 * Mail, AI, device and consent settings live on their own screens.
 */

const MAX_LOGO_BYTES = 300 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

const settingsSchema = z
  .object({
    sessionTimeoutMinutes: z.union([z.literal(30), z.literal(60), z.literal(480)]),
    minPasswordLength: z.union([z.literal(8), z.literal(10), z.literal(12)]),
    loginLockoutAttempts: z.union([z.literal(0), z.literal(5), z.literal(10)]),
    patientSignup: z.boolean(),
    captureTimerSeconds: z.union([z.literal(150), z.literal(180)]),
    captureShots: z.union([z.literal(1), z.literal(3)]),
    autoPrintAfterRelease: z.boolean(),
  })
  .strict();

const brandingSchema = z
  .object({
    name: z.string().trim().max(120),
    address: z.string().trim().max(200),
    /** Omit to keep the current logo; null removes it. */
    logo: z
      .object({ mime: z.enum(['image/png', 'image/jpeg']), b64: z.string().min(8).max(Math.ceil((MAX_LOGO_BYTES * 4) / 3) + 4) })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

const putSchema = z.object({ settings: settingsSchema, branding: brandingSchema }).strict();

function checkLogo(logo: { mime: string; b64: string }): void {
  const bytes = Buffer.from(logo.b64, 'base64');
  const ok = logo.mime === 'image/png' ? bytes.subarray(0, 8).equals(PNG) : bytes.subarray(0, 3).equals(JPEG);
  if (!ok) throw new ApiError(400, 'VALIDATION', 'The logo must be a PNG or JPEG image');
  if (bytes.length > MAX_LOGO_BYTES) throw new ApiError(400, 'VALIDATION', 'The logo is larger than 300 KB');
}

export function createSystemSettingsRouter(db: Database.Database, config: AppConfig, audit: AuditService): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  function overview() {
    return {
      settings: getPortalSettings(db, config),
      branding: getBranding(db),
      lockoutWindowMinutes: LOCKOUT_WINDOW_MS / 60_000,
      // Set in the environment file; shown read-only. Never secrets (keys, passwords).
      environment: {
        nodeEnv: config.NODE_ENV,
        unitCode: config.UNIT_CODE ?? null,
        hardwareMode: config.HARDWARE_MODE,
        gpioMode: config.GPIO_MODE,
        printerMode: config.PRINTER_MODE,
        consentRequired: config.CONSENT_REQUIRED,
        cookieSecure: config.COOKIE_SECURE,
        emailVerificationTtlMinutes: config.EMAIL_VERIFICATION_TTL_MINUTES,
      },
    };
  }

  router.get('/', ...superadminOnly, (_req, res) => {
    res.json(overview());
  });

  router.put('/', ...superadminOnly, validate(putSchema), (req, res) => {
    const body = req.body as z.infer<typeof putSchema>;
    if (body.branding.logo) checkLogo(body.branding.logo);
    const before = getPortalSettings(db, config);
    const beforeBranding = getBranding(db);
    savePortalSettings(db, config, body.settings as PortalSettings);
    saveBranding(db, { name: body.branding.name || null, address: body.branding.address || null, logo: body.branding.logo });

    const changed = (Object.keys(body.settings) as (keyof PortalSettings)[]).filter((k) => body.settings[k] !== before[k]);
    const brandingChanged = [
      ...((body.branding.name || null) !== beforeBranding.name ? ['name'] : []),
      ...((body.branding.address || null) !== beforeBranding.address ? ['address'] : []),
      ...(body.branding.logo !== undefined ? ['logo'] : []),
    ];
    audit.log({
      actorId: req.user!.id,
      action: 'settings.system_updated',
      entityType: 'system',
      details: {
        changed: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: body.settings[k] }])),
        branding: brandingChanged,
      },
    });
    res.json(overview());
  });

  return router;
}
