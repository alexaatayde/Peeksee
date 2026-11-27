import { createTransport, type Transporter } from 'nodemailer';
import type { SMTPTransportOptions } from 'nodemailer';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import type { AuditService } from './auditService.js';

/**
 * Real-SMTP-only email delivery through the outbox (no mock mode):
 *  - every message is INSERTed into email_outbox as 'pending' first;
 *  - send() then attempts the SMTP send immediately so the API can answer
 *    honestly (sent / queued / unavailable);
 *  - a background worker retries pending rows with exponential backoff;
 *  - NO NETWORK (DNS / connect failures) is not a delivery failure: those
 *    rows stay pending without using up attempts and are retried every
 *    OFFLINE_RETRY_MS, so an offline Pi sends everything once it is online;
 *  - SMTP may be unconfigured: rows wait until a relay is configured;
 *  - a verification email whose link expired while queued is dropped
 *    (marked failed), never sent dead — the user can ask for a new one;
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
  /** Why the immediate attempt failed (no secrets: stage + SMTP codes). */
  failure?: SmtpFailureSummary;
}

/** Where in the SMTP conversation a send failed. */
export type SmtpStage = 'dns' | 'connect' | 'tls' | 'auth' | 'envelope' | 'message' | 'unknown';

export interface SmtpFailureSummary {
  stage: SmtpStage;
  code?: string;
  responseCode?: number;
  hint: string;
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
  /** Re-reads the SMTP settings from config (after the SuperAdmin saves new ones). */
  reconfigure(): void;
  /** Connects and logs in with candidate settings (nothing is sent, nothing saved). */
  verifySettings(settings: SmtpSettings): Promise<{ ok: boolean; reason: string; failure?: SmtpFailureSummary }>;
  /** Puts one outbox row back in the queue and tries it now. */
  retry(outboxId: number): Promise<{ delivery: EmailDelivery; failure?: SmtpFailureSummary }>;
  /** Enqueue + immediate delivery attempt. Never throws — failures become
   *  queued/failed rows for the worker. */
  send(email: OutgoingEmail, userId?: number): Promise<EmailSendResult>;
  /** Startup check for the boot log: is the relay reachable? */
  check(): Promise<{ ok: boolean; reason: string; error?: SmtpErrorDetails; failure?: SmtpFailureSummary }>;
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
/** While the network is down, retry queued rows this often (no attempts used). */
export const OFFLINE_RETRY_MS = 2 * 60_000;
/** last_error prefix for rows waiting on the network. */
export const OFFLINE_PREFIX = 'offline: ';
/** last_error for rows dropped because their link expired while queued. */
export const EXPIRED_ERROR = 'expired: the verification link expired before the email could be sent';

/** DNS or TCP connect failures mean "no network", not "bad message/config". */
function isOfflineStage(stage: SmtpStage): boolean {
  return stage === 'dns' || stage === 'connect';
}

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
}

/** Resolves SMTP settings from config — shared by the mail service and the
 *  mail:test script so they can never disagree. Every value comes straight
 *  from the SMTP_* env variables; there are no defaults or aliases.
 *  - secure: 465 = implicit TLS; any other port (587) = STARTTLS.
 *  When incomplete it returns only the missing variable NAMES (never values,
 *  never the password). */
export function resolveSmtpSettings(
  config: AppConfig,
): { settings: SmtpSettings; missing: [] } | { settings: null; missing: string[] } {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = config;
  if (!SMTP_HOST || !SMTP_PORT || !SMTP_USER || !SMTP_PASS || !SMTP_FROM) {
    const missing = Object.entries({ SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM })
      .filter(([, value]) => !value)
      .map(([key]) => key);
    return { settings: null, missing };
  }
  return {
    settings: {
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      user: SMTP_USER,
      pass: SMTP_PASS,
      from: SMTP_FROM,
    },
    missing: [],
  };
}

/** Each SMTP stage (TCP connect, server greeting, idle socket) gives up after
 *  15s, so a blocked network fails fast with ETIMEDOUT instead of hanging. */
const SMTP_TIMEOUT_MS = 15_000;

/** One transporter factory for the service and mail:test. Port 587 uses
 *  secure: false + requireTLS, so the connection must upgrade via STARTTLS
 *  (nodemailer refuses to send credentials in plain text). Port 465 uses
 *  implicit TLS. Switching is a .env change only (SMTP_PORT). */
export function createSmtpTransport(smtp: SmtpSettings): Transporter {
  // `family` is not in nodemailer's types, so the options are typed here
  // rather than passed as a literal. It asks for IPv4 (nodemailer also tries
  // IPv4 addresses first on its own).
  const options: SMTPTransportOptions & { family: 4 } = {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    requireTLS: !smtp.secure,
    auth: { user: smtp.user, pass: smtp.pass },
    family: 4,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  };
  return createTransport(options);
}

/** The diagnostic fields nodemailer puts on SMTP errors. Never contains the
 *  password: `response` is the server's reply, `command` is the SMTP verb
 *  name such as 'AUTH PLAIN' or 'CONN', without arguments. */
export interface SmtpErrorDetails {
  code?: string;
  responseCode?: number;
  response?: string;
  command?: string;
  message: string;
}

export function smtpErrorDetails(err: unknown): SmtpErrorDetails {
  const e = (err ?? {}) as Partial<SmtpErrorDetails>;
  return {
    code: e.code,
    responseCode: e.responseCode,
    response: e.response,
    command: e.command,
    message: err instanceof Error ? err.message : String(err),
  };
}

const CONNECT_CODES = new Set(['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH']);

/** Classifies an SMTP error by stage, from nodemailer's code/command. */
export function smtpStage(d: SmtpErrorDetails): SmtpStage {
  const command = (d.command ?? '').toUpperCase();
  if (d.code === 'EDNS') return 'dns';
  if (d.code === 'ETLS' || command === 'STARTTLS') return 'tls';
  if (d.code === 'EAUTH' || d.code === 'ENOAUTH' || command.startsWith('AUTH')) return 'auth';
  if (d.code === 'EENVELOPE' || command.startsWith('MAIL FROM') || command.startsWith('RCPT TO')) return 'envelope';
  if (d.code === 'EMESSAGE' || command === 'DATA') return 'message';
  if ((d.code && CONNECT_CODES.has(d.code)) || command === 'CONN') return 'connect';
  return 'unknown';
}

const STAGE_HINTS: Record<SmtpStage, string> = {
  dns: 'SMTP_HOST could not be resolved — check SMTP_HOST and the internet connection.',
  connect: 'Could not open a connection to the SMTP server — the network or firewall is blocking this port. Try SMTP_PORT=465.',
  tls: 'TLS/STARTTLS failed — use SMTP_PORT=587 (STARTTLS) or 465 (TLS); a proxy/antivirus may be intercepting TLS.',
  auth: 'The SMTP server rejected the login — SMTP_USER/SMTP_PASS are wrong, or the Gmail App Password was revoked or made on a different account.',
  envelope: 'The server refused the sender or recipient — SMTP_FROM must equal SMTP_USER for Gmail; check the recipient address.',
  message: 'The server refused the message content or a sending limit was hit.',
  unknown: 'Unclassified SMTP error — see code/response/message.',
};

export function summarizeSmtpFailure(d: SmtpErrorDetails): SmtpFailureSummary {
  const stage = smtpStage(d);
  return { stage, code: d.code, responseCode: d.responseCode, hint: STAGE_HINTS[stage] };
}

/** One-line form of the details, for last_error / audit / verify reason. */
function formatSmtpError(d: SmtpErrorDetails): string {
  const parts = [
    `stage=${smtpStage(d)}`,
    d.code && `code=${d.code}`,
    d.responseCode && `responseCode=${d.responseCode}`,
    d.command && `command=${d.command}`,
    d.response && `response=${d.response}`,
    `message=${d.message}`,
  ].filter(Boolean);
  return parts.join(' | ');
}

export type EmailLog = (level: 'info' | 'error', msg: string, extra?: Record<string, unknown>) => void;

const defaultLog: EmailLog = (level, msg, extra) => (level === 'error' ? console.error : console.log)(msg, extra ?? '');

export function createEmailService(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
  log: EmailLog = defaultLog,
  /** Tests inject a fake transport (or a factory); production builds one from SMTP_*. */
  opts: { transport?: Transporter; transportFactory?: (smtp: SmtpSettings) => Transporter } = {},
): EmailService {
  const factory = opts.transportFactory ?? createSmtpTransport;
  let resolved = resolveSmtpSettings(config);
  let smtp = resolved.settings;
  // Outcome of the most recent SMTP attempt; null = nothing attempted yet.
  let lastAttemptOk: boolean | null = null;

  // The transporter is only created when configured — nodemailer throws at
  // build time otherwise, and an unconfigured unit must keep running.
  let transporter: Transporter | null = smtp ? (opts.transport ?? factory(smtp)) : null;
  let mailFrom = smtp?.from;
  const isConfigured = () => resolved.settings !== null;

  const updateSent = db.prepare(
    `UPDATE email_outbox SET status = 'sent', sent_at = datetime('now'), last_error = NULL, updated_at = datetime('now') WHERE id = ?`,
  );
  // Only touches rows still pending: a row superseded by a newer email while
  // its send was in flight must not be revived as pending.
  const updateFailed = db.prepare(
    `UPDATE email_outbox SET status = ?, attempts = ?, last_error = ?, updated_at = datetime('now') WHERE id = ? AND status = 'pending'`,
  );

  const inFlight = new Set<number>();
  let flushing = false;

  /** One delivery attempt for one outbox row; updates the row + audit.
   *  Both the immediate send and the retry worker come through here, and the
   *  row holds only to/subject/body — never credentials — so every retry
   *  uses this process's transporter, built from the current .env. */
  async function deliverRow(
    row: OutboxRow,
    source: 'send' | 'retry',
  ): Promise<{ ok: boolean; offline?: boolean; failure?: SmtpFailureSummary }> {
    if (!transporter || !mailFrom) return { ok: false };
    // A row is never sent twice at the same time (overlapping worker ticks,
    // or a tick racing the immediate send) — that would duplicate the email.
    if (inFlight.has(row.id)) return { ok: false };
    inFlight.add(row.id);
    try {
      const info = await transporter.sendMail({
        from: mailFrom,
        to: row.to,
        subject: row.subject,
        text: row.body,
      });
      // "sent" only when the server accepted THIS recipient. A rejected
      // recipient is a failure, not a success.
      const accepted = (info.accepted ?? []).map(String);
      const rejected = (info.rejected ?? []).map(String);
      if (rejected.length > 0 || accepted.length === 0) {
        throw Object.assign(new Error(`Recipient not accepted by the SMTP server (rejected: ${rejected.length})`), {
          code: 'EENVELOPE',
          response: info.response,
        });
      }
      lastAttemptOk = true;
      updateSent.run(row.id);
      audit.log({
        actorId: row.user_id,
        action: 'email.sent',
        entityType: 'user',
        entityId: row.user_id ?? undefined,
        details: { outboxId: row.id, to: row.to, response: info.response },
      });
      log('info', 'SMTP send OK — accepted by server', { outboxId: row.id, source, response: info.response });
      return { ok: true };
    } catch (err) {
      lastAttemptOk = false;
      const details = smtpErrorDetails(err);
      const failure = summarizeSmtpFailure(details);
      const message = formatSmtpError(details).slice(0, MAX_ERROR_LEN);
      if (isOfflineStage(failure.stage)) {
        // No network: keep the row pending WITHOUT using an attempt, so it is
        // delivered whenever the unit comes back online. Logged and audited
        // once per outage, not on every retry.
        const wasOffline = row.last_error?.startsWith(OFFLINE_PREFIX) ?? false;
        updateFailed.run('pending', row.attempts, `${OFFLINE_PREFIX}${message}`.slice(0, MAX_ERROR_LEN), row.id);
        if (!wasOffline) {
          log('info', 'SMTP unreachable (offline) — email stays queued until the network returns', {
            outboxId: row.id,
            source,
            stage: failure.stage,
          });
          audit.log({
            actorId: row.user_id,
            action: 'email.queued_offline',
            entityType: 'user',
            entityId: row.user_id ?? undefined,
            details: { outboxId: row.id, to: row.to, stage: failure.stage },
          });
        }
        return { ok: false, offline: true, failure };
      }
      const attempts = row.attempts + 1;
      const failed = attempts >= MAX_ATTEMPTS;
      // This catch is what makes signup show "We couldn't reach the email
      // server" (delivery = 'queued'). Log the real SMTP error and stage.
      log('error', source === 'send' ? 'SMTP send FAILED — email queued for retry' : 'SMTP retry FAILED', {
        outboxId: row.id,
        attempts,
        gaveUp: failed,
        host: smtp?.host,
        port: smtp?.port,
        secure: smtp?.secure,
        stage: failure.stage,
        hint: failure.hint,
        ...details,
      });
      updateFailed.run(failed ? 'failed' : 'pending', attempts, message, row.id);
      audit.log({
        actorId: row.user_id,
        action: 'email.send_failed',
        entityType: 'user',
        entityId: row.user_id ?? undefined,
        details: { outboxId: row.id, to: row.to, attempts, gaveUp: failed, error: message },
      });
      return { ok: false, failure };
    } finally {
      inFlight.delete(row.id);
    }
  }

  return {
    get configured() {
      return isConfigured();
    },

    reconfigure() {
      const previous = transporter;
      resolved = resolveSmtpSettings(config);
      smtp = resolved.settings;
      transporter = smtp ? (opts.transport ?? factory(smtp)) : null;
      mailFrom = smtp?.from;
      lastAttemptOk = null;
      if (previous && previous !== transporter) previous.close?.();
    },

    async verifySettings(candidate) {
      const probe = opts.transport ?? factory(candidate);
      try {
        await probe.verify();
        return { ok: true, reason: 'SMTP reachable and login accepted' };
      } catch (err) {
        const details = smtpErrorDetails(err);
        // The reason carries the server's reply and codes — never the password.
        return { ok: false, reason: formatSmtpError(details), failure: summarizeSmtpFailure(details) };
      } finally {
        if (probe !== opts.transport) probe.close?.();
      }
    },

    async retry(outboxId) {
      db.prepare(
        `UPDATE email_outbox SET status = 'pending', attempts = 0, last_error = NULL, updated_at = datetime('now') WHERE id = ? AND status = 'failed'`,
      ).run(outboxId);
      if (!isConfigured()) return { delivery: 'unavailable' };
      const row = db.prepare(`SELECT * FROM email_outbox WHERE id = ?`).get(outboxId) as OutboxRow | undefined;
      if (!row || row.status !== 'pending') return { delivery: 'queued' };
      const result = await deliverRow(row, 'retry');
      return { delivery: result.ok ? 'sent' : 'queued', failure: result.failure };
    },

    get expectedDelivery(): EmailDelivery {
      if (!isConfigured()) return 'unavailable';
      // Nothing attempted yet → assume the relay works; after a failure the
      // next attempt is expected to land in the retry queue.
      return lastAttemptOk === false ? 'queued' : 'sent';
    },

    async send(email, userId) {
      const insert = db.prepare(
        `INSERT INTO email_outbox (user_id, "to", subject, body) VALUES (?, ?, ?, ?)`,
      );
      const outboxId = Number(insert.run(userId ?? null, email.to, email.subject, email.text).lastInsertRowid);

      if (!isConfigured()) {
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
      const result = await deliverRow(row, 'send');
      return { delivery: result.ok ? 'sent' : 'queued', outboxId, failure: result.failure };
    },

    async check() {
      if (!isConfigured()) {
        return { ok: false, reason: `SMTP not configured — missing: ${resolved.missing.join(', ')}` };
      }
      try {
        await transporter!.verify();
        return { ok: true, reason: 'SMTP reachable' };
      } catch (err) {
        const details = smtpErrorDetails(err);
        return {
          ok: false,
          reason: `SMTP verify failed: ${formatSmtpError(details)}`,
          error: details,
          failure: summarizeSmtpFailure(details),
        };
      }
    },

    async flushDue() {
      if (!isConfigured()) return 0;
      // Ticks run every 30s but a slow SMTP failure can take longer; never
      // run two flushes at once (that would send the same row twice).
      if (flushing) return 0;
      flushing = true;
      try {
        const rows = db
          .prepare(`SELECT * FROM email_outbox WHERE status = 'pending' ORDER BY id`)
          .all() as OutboxRow[];
        let sent = 0;
        for (const row of rows) {
          // SQLite datetime('now') is 'YYYY-MM-DD HH:MM:SS' UTC — normalize to
          // an ISO string before parsing.
          // Every outbox email today is a verification email: once its link has
          // expired, sending it would only deliver a dead link.
          const createdMs = new Date(`${row.created_at.replace(' ', 'T')}Z`).getTime();
          if (row.user_id != null && Date.now() - createdMs > config.EMAIL_VERIFICATION_TTL_MINUTES * 60_000) {
            updateFailed.run('failed', row.attempts, EXPIRED_ERROR, row.id);
            continue;
          }
          const ageMs = Date.now() - new Date(`${row.updated_at.replace(' ', 'T')}Z`).getTime();
          const waitMs = row.last_error?.startsWith(OFFLINE_PREFIX) ? OFFLINE_RETRY_MS : backoffMs(row.attempts);
          if (ageMs < waitMs) continue;
          const result = await deliverRow(row, 'retry');
          if (result.ok) sent++;
          // Still offline: no point trying the rest of the queue this tick.
          if (result.offline) break;
        }
        return sent;
      } finally {
        flushing = false;
      }
    },
  };
}

/** last_error marker for rows whose link was replaced by a newer email. */
export const SUPERSEDED_ERROR = 'superseded: a newer verification email replaced this one';

/** A new verification token makes every earlier link for the user dead.
 *  Stop retrying their older unsent rows so the user never receives
 *  duplicate emails with links that no longer work. */
export function supersedePendingEmails(db: Database.Database, userId: number): number {
  return db
    .prepare(
      `UPDATE email_outbox SET status = 'failed', last_error = ?, updated_at = datetime('now')
        WHERE user_id = ? AND status = 'pending'`,
    )
    .run(SUPERSEDED_ERROR, userId).changes;
}

/** Startup: give undelivered emails a fresh start under the current SMTP
 *  config. Re-arms at most ONE row per user — their newest — and only when
 *  that newest row is undelivered, was not superseded, is younger than the
 *  verification-link TTL (no expired link is mailed), and the user is still
 *  unverified. It goes back to 'pending' with attempts reset, due on the
 *  worker's first tick. Returns rows re-armed. */
export function requeueUndelivered(db: Database.Database, ttlMinutes: number): number {
  return db
    .prepare(
      `UPDATE email_outbox
          SET status = 'pending', attempts = 0, updated_at = datetime('now', '-2 minutes')
        WHERE status IN ('pending', 'failed')
          AND (last_error IS NULL OR last_error <> ?)
          AND created_at > datetime('now', ?)
          AND id IN (SELECT MAX(id) FROM email_outbox WHERE user_id IS NOT NULL GROUP BY user_id)
          AND user_id IN (SELECT id FROM users WHERE email_verified = 0)`,
    )
    .run(SUPERSEDED_ERROR, `-${ttlMinutes} minutes`).changes;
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
