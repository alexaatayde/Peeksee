import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { clinicTodayRange, inRangeSql } from '../lib/clinicTime.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import {
  ALREADY_VERIFIED_ERROR,
  CHANGE_GONE_ERROR,
  EXPIRED_ERROR,
  OFFLINE_PREFIX,
  PERMANENT_PREFIX,
  REVOKED_ERROR,
  outboxBlocker,
  resolveSmtpSettings,
  type EmailService,
  type OutboxRow,
} from '../services/emailService.js';
import { maskEmail, saveSmtpSettings, storedSmtp } from '../services/smtpSettings.js';
import { getJsonSetting, setJsonSetting } from '../services/systemSettings.js';

/**
 * SuperAdmin Email / SMTP screen (Phase 4).
 *  - GET  /api/system/smtp             settings (the password is NEVER returned — only whether one is set)
 *  - PUT  /api/system/smtp             save; the new settings must pass a login test first unless saveWithoutTest
 *  - POST /api/system/smtp/test        { mode: 'connection' } = connect + log in, sends nothing;
 *                                      { mode: 'email', to? } = a real email through the outbox
 *  - GET  /api/email-outbox            queue with masked recipients (bodies hold live links: never returned)
 *  - POST /api/email-outbox/:id/retry  re-queue a failed email, when its link is still valid
 */

const EMAIL_IN_FROM = /^(?:[^<>]*<\s*)?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+\s*>?$/;

const settingsSchema = z
  .object({
    host: z.string().trim().min(1, 'Enter the SMTP host').max(253).regex(/^[A-Za-z0-9.-]+$/, 'Enter a host name such as smtp.gmail.com'),
    port: z.number().int().min(1).max(65535),
    user: z.string().trim().min(1, 'Enter the SMTP username').max(254),
    /** Empty or missing = keep the saved password. */
    password: z.string().max(256).optional(),
    from: z.string().trim().min(3).max(254).regex(EMAIL_IN_FROM, 'Use an address, e.g. PeekSee <no-reply@example.org>'),
    appBaseUrl: z
      .string()
      .trim()
      .max(300)
      .refine((v) => v === '' || /^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(v), 'Use a full URL such as http://192.168.1.50:3000')
      .optional(),
    /** Save even though the login test fails (e.g. the unit is offline right now). */
    saveWithoutTest: z.boolean().optional(),
  })
  .strict();

const testSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('connection') }).strict(),
  z.object({ mode: z.literal('email'), to: z.string().trim().email('Enter a valid email address').optional() }).strict(),
]);

interface LastCheck {
  ok: boolean;
  at: string;
  stage: string | null;
  hint: string | null;
}

const TEST_SUBJECT = 'PeekSee test email';

/** Outbox list label per purpose (migration 027), never the subject or body. */
const PURPOSE_LABEL: Record<string, string> = {
  email_verification: 'Email verification',
  email_change: 'Email change confirmation',
  email_change_notice: 'Email change notice',
  password_reset: 'Password reset',
  patient_invitation: 'Patient invitation',
  smtp_test: 'Test email',
  unclassified: 'Unclassified (pre-upgrade)',
};

type OutboxDbRow = OutboxRow & { sent_at: string | null };

/** Plain reason for a row that hasn't gone out (no raw server replies). */
function reasonFor(row: OutboxDbRow): string | null {
  const err = row.last_error ?? '';
  if (row.status === 'sent') return null;
  if (err.startsWith('superseded:')) return 'Replaced by a newer email of the same kind';
  if (err === EXPIRED_ERROR || row.status === 'expired') return 'Link expired before it could be sent';
  if (err === REVOKED_ERROR) return 'Its link is no longer valid';
  if (err === ALREADY_VERIFIED_ERROR) return 'The account is already verified';
  if (err === CHANGE_GONE_ERROR) return 'The email change was confirmed, cancelled or replaced';
  if (err.startsWith('unclassified:')) return 'Not sent: unknown purpose';
  // Other cancellations (patient invitations, P6) carry their own reason.
  if (row.status === 'cancelled' && err.startsWith('cancelled: ')) return `Not sent: ${err.slice('cancelled: '.length)}`;
  if (err.startsWith(PERMANENT_PREFIX)) return 'Refused by the mail server';
  if (err.startsWith(OFFLINE_PREFIX)) return 'Waiting for the network';
  if (err.startsWith('SMTP not configured')) return 'SMTP not configured';
  const stage = /stage=(\w+)/.exec(err)?.[1];
  if (stage) return `SMTP ${stage} error`;
  return row.status === 'failed' ? 'Failed' : null;
}

export function createSystemSmtpRouter(db: Database.Database, config: AppConfig, email: EmailService, audit: AuditService): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  const recordCheck = (ok: boolean, failure?: { stage: string; hint: string }) =>
    setJsonSetting(db, 'smtp_last_check', { ok, at: new Date().toISOString(), stage: failure?.stage ?? null, hint: failure?.hint ?? null } satisfies LastCheck);

  function overview() {
    const saved = storedSmtp(db);
    // Clinic calendar day (audit M4).
    const today = clinicTodayRange(config.CLINIC_TIMEZONE);
    const queue = db
      .prepare(
        `SELECT coalesce(sum(status = 'pending'), 0) AS queued, coalesce(sum(status = 'failed'), 0) AS failed,
                coalesce(sum(status = 'sent' AND ${inRangeSql('sent_at')}), 0) AS sentToday
         FROM email_outbox`,
      )
      .get(today.start, today.end) as { queued: number; failed: number; sentToday: number };
    return {
      source: saved ? 'settings' : config.SMTP_HOST ? 'env' : 'none',
      configured: email.configured,
      host: config.SMTP_HOST ?? null,
      port: config.SMTP_PORT ?? null,
      secure: config.SMTP_PORT === 465,
      user: config.SMTP_USER ?? null,
      from: config.SMTP_FROM ?? null,
      passwordSet: Boolean(config.SMTP_PASS),
      appBaseUrl: config.APP_BASE_URL ?? null,
      savedAt: saved?.savedAt ?? null,
      savedBy: saved?.savedBy ?? null,
      lastCheck: getJsonSetting<LastCheck>(db, 'smtp_last_check'),
      queue,
    };
  }

  router.get('/system/smtp', ...superadminOnly, (_req, res) => {
    res.json(overview());
  });

  router.put('/system/smtp', ...superadminOnly, validate(settingsSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof settingsSchema>;
    const pass = body.password ? body.password : config.SMTP_PASS;
    if (!pass) throw new ApiError(400, 'VALIDATION', 'Enter the app password');
    const candidate = { host: body.host, port: body.port, secure: body.port === 465, user: body.user, pass, from: body.from };

    // Safeguard: verification and login emails depend on these settings, so
    // new settings must log in successfully before they replace working ones.
    let verified = false;
    if (!body.saveWithoutTest) {
      const check = await email.verifySettings(candidate);
      recordCheck(check.ok, check.failure);
      if (!check.ok) {
        audit.log({
          actorId: req.user!.id,
          action: 'smtp.settings_rejected',
          entityType: 'system',
          details: { host: body.host, port: body.port, user: body.user, stage: check.failure?.stage ?? 'unknown' },
        });
        throw new ApiError(422, 'SMTP_TEST_FAILED', `The new settings were not saved: ${check.failure?.hint ?? check.reason}`, {
          stage: check.failure?.stage ?? 'unknown',
        });
      }
      verified = true;
    }

    saveSmtpSettings(db, config, { host: body.host, port: body.port, user: body.user, pass, from: body.from, appBaseUrl: body.appBaseUrl || null }, req.user!.full_name);
    email.reconfigure();
    audit.log({
      actorId: req.user!.id,
      action: 'smtp.settings_updated',
      entityType: 'system',
      // Never the password — only whether it changed.
      details: { host: body.host, port: body.port, user: body.user, from: body.from, appBaseUrl: body.appBaseUrl || null, passwordChanged: Boolean(body.password), verified },
    });
    res.json(overview());
  }));

  router.post('/system/smtp/test', ...superadminOnly, validate(testSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof testSchema>;
    if (body.mode === 'connection') {
      const resolved = resolveSmtpSettings(config);
      if (!resolved.settings) {
        throw new ApiError(409, 'SMTP_NOT_CONFIGURED', `SMTP is not configured (missing: ${resolved.missing.join(', ')})`);
      }
      const check = await email.verifySettings(resolved.settings);
      recordCheck(check.ok, check.failure);
      audit.log({ actorId: req.user!.id, action: 'smtp.connection_tested', entityType: 'system', details: { ok: check.ok, stage: check.failure?.stage ?? null } });
      res.json({ mode: 'connection', ok: check.ok, stage: check.failure?.stage ?? null, hint: check.failure?.hint ?? null });
      return;
    }
    const to = body.to ?? req.user!.email;
    const result = await email.send({
      to,
      subject: TEST_SUBJECT,
      text: `This is a test email from PeekSee, sent by ${req.user!.full_name} from the SuperAdmin Email screen.\n\nIf it reached you, the mail server accepts PeekSee's messages.`,
      purpose: 'smtp_test',
    });
    audit.log({
      actorId: req.user!.id,
      action: 'smtp.test_email',
      entityType: 'system',
      details: { to: maskEmail(to), delivery: result.delivery, outboxId: result.outboxId, stage: result.failure?.stage ?? null },
    });
    res.json({ mode: 'email', to: maskEmail(to), delivery: result.delivery, outboxId: result.outboxId, stage: result.failure?.stage ?? null, hint: result.failure?.hint ?? null });
  }));

  /* ---------------------------------------------------------- outbox --- */

  const outboxRows = () =>
    db
      .prepare(
        `SELECT * FROM email_outbox ORDER BY id DESC LIMIT 100`,
      )
      .all() as OutboxDbRow[];

  /** A failed email is worth retrying only while its link (if any) still
   *  works: the same per-purpose check the worker makes before every send. */
  function retryBlocker(row: OutboxDbRow): string | null {
    if (row.status !== 'failed') return 'Only failed emails can be retried';
    const blocked = outboxBlocker(db, row);
    if (!blocked) return null;
    if (blocked.status === 'expired') return 'The link has expired — the patient must request a new email';
    if (blocked.reason === ALREADY_VERIFIED_ERROR) return 'This account is already verified';
    return 'The link in this email is no longer valid — a new email must be requested';
  }

  router.get('/email-outbox', ...superadminOnly, (_req, res) => {
    const rows = outboxRows();
    res.json({
      emails: rows.map((row) => ({
        id: row.id,
        to: maskEmail(row.to),
        type: PURPOSE_LABEL[row.purpose] ?? 'Email',
        // 'queued' covers pending rows: nothing is called sent until the server accepted it.
        status: row.status === 'pending' ? 'queued' : row.status,
        tries: row.attempts,
        queuedAt: row.created_at,
        sentAt: row.sent_at,
        reason: reasonFor(row),
        canRetry: retryBlocker(row) === null,
      })),
      failed: rows.filter((r) => r.status === 'failed').length,
    });
  });

  router.post('/email-outbox/:id/retry', ...superadminOnly, asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const row = Number.isInteger(id) && id > 0 ? outboxRows().find((r) => r.id === id) : undefined;
    if (!row) throw Errors.notFound('Email');
    const blocker = retryBlocker(row);
    if (blocker) throw Errors.conflict(blocker);
    const result = await email.retry(id);
    audit.log({ actorId: req.user!.id, action: 'email.retry_requested', entityType: 'email', entityId: id, details: { to: maskEmail(row.to), delivery: result.delivery } });
    res.json({ id, delivery: result.delivery, stage: result.failure?.stage ?? null, hint: result.failure?.hint ?? null });
  }));

  return router;
}
