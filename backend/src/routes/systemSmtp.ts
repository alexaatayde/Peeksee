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
import { EXPIRED_ERROR, OFFLINE_PREFIX, SUPERSEDED_ERROR, resolveSmtpSettings, type EmailService } from '../services/emailService.js';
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

const VERIFY_SUBJECT = 'Verify your PeekSee account';
const TEST_SUBJECT = 'PeekSee test email';

function emailType(subject: string): string {
  if (subject === VERIFY_SUBJECT) return 'Email verification';
  if (subject === TEST_SUBJECT) return 'Test email';
  return subject.slice(0, 60);
}

interface OutboxDbRow {
  id: number;
  user_id: number | null;
  to: string;
  subject: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  last_error: string | null;
  sent_at: string | null;
  created_at: string;
  email_verified: number | null;
}

/** Plain reason for a row that hasn't gone out (no raw server replies). */
function reasonFor(row: OutboxDbRow): string | null {
  const err = row.last_error ?? '';
  if (row.status === 'sent') return null;
  if (err === SUPERSEDED_ERROR) return 'Replaced by a newer verification email';
  if (err === EXPIRED_ERROR) return 'Link expired before it could be sent';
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
        `SELECT o.id, o.user_id, o."to", o.subject, o.status, o.attempts, o.last_error, o.sent_at, o.created_at, u.email_verified
         FROM email_outbox o LEFT JOIN users u ON u.id = o.user_id
         ORDER BY o.id DESC LIMIT 100`,
      )
      .all() as OutboxDbRow[];

  /** A failed email is worth retrying only while its link (if any) still works. */
  function retryBlocker(row: OutboxDbRow): string | null {
    if (row.status !== 'failed') return 'Only failed emails can be retried';
    if (row.last_error === SUPERSEDED_ERROR) return 'A newer verification email replaced this one';
    if (row.user_id !== null) {
      if (row.email_verified === 1) return 'This account is already verified';
      const ageMs = Date.now() - new Date(`${row.created_at.replace(' ', 'T')}Z`).getTime();
      if (row.last_error === EXPIRED_ERROR || ageMs > config.EMAIL_VERIFICATION_TTL_MINUTES * 60_000) {
        return 'The verification link has expired — the patient must request a new email';
      }
    }
    return null;
  }

  router.get('/email-outbox', ...superadminOnly, (_req, res) => {
    const rows = outboxRows();
    res.json({
      emails: rows.map((row) => ({
        id: row.id,
        to: maskEmail(row.to),
        type: emailType(row.subject),
        // 'queued' covers pending rows: nothing is called sent until the server accepted it.
        status: row.status === 'sent' ? 'sent' : row.status === 'failed' ? 'failed' : 'queued',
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
