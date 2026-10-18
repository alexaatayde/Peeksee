import { createTransport, type Transporter } from 'nodemailer';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import type { AuditService } from './auditService.js';

/**
 * Real-SMTP-only email delivery through the outbox (no mock mode):
 *  - every message is INSERTed into email_outbox as 'pending' first;
 *  - send() then attempts the SMTP send immediately so the API can answer
 *    honestly (sent / queued / unavailable);
 *  - a background worker retries pending rows with exponential backoff
 *    (offline units catch up when the connection returns);
 *  - no verification link is ever console-logged or exposed through an
 *    endpoint — it only exists inside the outbox row and the email itself.
 *
 * The UI must never claim "email sent" unless delivery === 'sent'.
 */

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
}

/** Honest per-request delivery status (sent = SMTP accepted it). */
export type EmailDelivery = 'sent' | 'queued' | 'unavailable';

export interface EmailSendResult {
  delivery: EmailDelivery;
  outboxId: number;
}

export interface OutboxRow {
  id: number;
  user_id: number | null;
  to: string;
  subject: string;
  body: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface EmailService {
  /** SMTP settings complete enough to actually send. */
  readonly configured: boolean;
  /** Enqueue + immediate delivery attempt. Never throws — failures become
   *  queued/failed rows for the worker. */
  send(email: OutgoingEmail, userId?: number): Promise<EmailSendResult>;
  /** Startup check for the boot log: is the relay reachable? */
  check(): Promise<{ ok: boolean; reason: string }>;
  /** Worker tick: retry pending rows whose backoff has elapsed. */
  flushDue(): Promise<number>;
  /** Delivery outcome a brand-new send attempt would get right now. Used by
   *  the resend endpoint for its anti-enumeration answer when there is no
   *  account to send to (the response must not reveal existence). */
  readonly expectedDelivery: EmailDelivery;
}

/** Retry backoff per row: 1 min, 2, 4, 8, 16, 32, then 60 min cap. */
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** Give up after this many failed attempts (row becomes 'failed'). */
const MAX_ATTEMPTS = 10;
/** Longest error text kept in last_error (never secrets, truncated anyway). */
const MAX_ERROR_LEN = 500;

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string | undefined;
  pass: string | undefined;
  from: string;
}

/** Resolves SMTP settings from config — shared by the mail service and the
 *  mail:test script so they can never disagree:
 *  - sender: MAIL_FROM wins, SMTP_FROM is the legacy alias;
 *  - secure: SMTP_SECURE when set, otherwise derived from the port
 *    (465 = SSL, anything else = STARTTLS on 587-style ports);
 *  - password: whitespace stripped (Google app passwords are shown with
 *    spaces).
 *  When incomplete it returns only the missing variable NAMES (never values,
 *  never the password). */
export function resolveSmtpSettings(
  config: AppConfig,
): { settings: SmtpSettings; missing: [] } | { settings: null; missing: string[] } {
  const missing: string[] = [];
  if (!config.SMTP_HOST) missing.push('SMTP_HOST');
  const from = config.MAIL_FROM || config.SMTP_FROM || '';
  if (!from) missing.push('MAIL_FROM');
  if (missing.length > 0) return { settings: null, missing };
  return {
    settings: {
      host: config.SMTP_HOST as string,
      port: config.SMTP_PORT,
      secure: config.SMTP_SECURE ?? config.SMTP_PORT === 465,
      user: config.SMTP_USER || undefined,
      pass: (config.SMTP_PASS ?? '').replace(/\s+/g, '') || undefined,
      from,
    },
    missing: [],
  };
}

export function createEmailService(db: Database.Database, config: AppConfig, audit: AuditService): EmailService {
  const resolved = resolveSmtpSettings(config);
  const configured = resolved.settings !== null;
  const smtp = resolved.settings;
  // Outcome of the most recent SMTP attempt; null = nothing attempted yet.
  let lastAttemptOk: boolean | null = null;

  // The transporter is only created when configured — nodemailer throws at
  // build time otherwise, and an unconfigured unit must keep running.
  const transporter: Transporter | null = smtp
    ? createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
      })
    : null;
  const mailFrom = smtp?.from;

  const updateSent = db.prepare(
    `UPDATE email_outbox SET status = 'sent', sent_at = datetime('now'), last_error = NULL, updated_at = datetime('now') WHERE id = ?`,
  );
  const updateFailed = db.prepare(
    `UPDATE email_outbox SET status = ?, attempts = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`,
  );

  /** One delivery attempt for one outbox row; updates the row + audit. */
  async function deliverRow(row: OutboxRow): Promise<boolean> {
    if (!transporter || !mailFrom) return false;
    try {
      await transporter.sendMail({
        from: mailFrom,
        to: row.to,
        subject: row.subject,
        text: row.body,
      });
      lastAttemptOk = true;
      updateSent.run(row.id);
      audit.log({
        actorId: row.user_id,
        action: 'email.sent',
        entityType: 'user',
        entityId: row.user_id ?? undefined,
        details: { outboxId: row.id, to: row.to },
      });
      return true;
    } catch (err) {
      lastAttemptOk = false;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_LEN);
      const attempts = row.attempts + 1;
      const failed = attempts >= MAX_ATTEMPTS;
      updateFailed.run(failed ? 'failed' : 'pending', attempts, message, row.id);
      audit.log({
        actorId: row.user_id,
        action: 'email.send_failed',
        entityType: 'user',
        entityId: row.user_id ?? undefined,
        details: { outboxId: row.id, to: row.to, attempts, gaveUp: failed, error: message },
      });
      return false;
    }
  }

  return {
    configured,

    get expectedDelivery(): EmailDelivery {
      if (!configured) return 'unavailable';
      // Nothing attempted yet → assume the relay works; after a failure the
      // next attempt is expected to land in the retry queue.
      return lastAttemptOk === false ? 'queued' : 'sent';
    },

    async send(email, userId) {
      const insert = db.prepare(
        `INSERT INTO email_outbox (user_id, "to", subject, body) VALUES (?, ?, ?, ?)`,
      );
      const outboxId = Number(insert.run(userId ?? null, email.to, email.subject, email.text).lastInsertRowid);

      if (!configured) {
        // Honest unavailable: nothing was attempted; the row stays pending
        // so the worker can still deliver it if SMTP is configured later.
        // The message names the missing variables, never their values.
        const reason = `SMTP not configured — missing: ${resolved.missing.join(', ')}`;
        updateFailed.run('pending', 0, reason, outboxId);
        audit.log({
          actorId: userId ?? null,
          action: 'email.send_unavailable',
          entityType: 'user',
          entityId: userId ?? undefined,
          details: { outboxId, to: email.to, reason },
        });
        return { delivery: 'unavailable', outboxId };
      }

      const row = db.prepare(`SELECT * FROM email_outbox WHERE id = ?`).get(outboxId) as OutboxRow;
      const sent = await deliverRow(row);
      return { delivery: sent ? 'sent' : 'queued', outboxId };
    },

    async check() {
      if (!configured) {
        return { ok: false, reason: `SMTP not configured — missing: ${resolved.missing.join(', ')}` };
      }
      try {
        await transporter!.verify();
        return { ok: true, reason: 'SMTP reachable' };
      } catch (err) {
        return {
          ok: false,
          reason: `SMTP verify failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
        };
      }
    },

    async flushDue() {
      if (!configured) return 0;
      const rows = db
        .prepare(`SELECT * FROM email_outbox WHERE status = 'pending' ORDER BY id`)
        .all() as OutboxRow[];
      const now = Date.now();
      let sent = 0;
      for (const row of rows) {
        // SQLite datetime('now') is 'YYYY-MM-DD HH:MM:SS' UTC — normalize to
        // an ISO string before parsing.
        const ageMs = now - new Date(`${row.updated_at.replace(' ', 'T')}Z`).getTime();
        if (ageMs < backoffMs(row.attempts)) continue;
        if (await deliverRow(row)) sent++;
      }
      return sent;
    },
  };
}

/** Background outbox worker: retries pending rows with backoff until they
 *  send or exhaust their attempts. Never throws — one bad row must not stop
 *  the loop. Returns the stop() handle. */
export function startOutboxWorker(email: EmailService, log: (msg: string, extra?: Record<string, unknown>) => void): { stop: () => void } {
  const tick = async () => {
    try {
      const sent = await email.flushDue();
      if (sent > 0) log('outbox worker delivered queued emails', { sent });
    } catch (err) {
      log('outbox worker tick failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };
  const timer = setInterval(() => void tick(), 30_000);
  timer.unref();
  void tick();
  return { stop: () => clearInterval(timer) };
}
