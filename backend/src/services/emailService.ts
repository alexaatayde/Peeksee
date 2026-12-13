import { createHash } from 'node:crypto';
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
 *  - every row says what it is for (purpose, migration 027). An email whose
 *    link carries a one-time token records that token's hash and expiry, and
 *    is sent only while the token is still live (present, unused,
 *    unexpired): a used, replaced or cancelled token makes it 'cancelled',
 *    an expired one 'expired' — checked again immediately before each send;
 *  - no link or token is ever console-logged or exposed through an
 *    endpoint — it only exists inside the outbox row and the email itself.
 *
 * The UI must never claim "email sent" unless delivery === 'sent'.
 */

/** What an outbox email is for (migration 027 CHECKs the same list). */
export const EMAIL_PURPOSES = [
  'email_verification',
  'email_change',
  'email_change_notice',
  'password_reset',
  'patient_invitation',
  'smtp_test',
] as const;
export type EmailPurpose = (typeof EMAIL_PURPOSES)[number];
/** Stored on rows whose purpose could not be recognised (027 upgrade): never sent. */
export const UNCLASSIFIED = 'unclassified';

/** Purposes whose email carries a one-time link token (email_tokens.purpose
 *  of the same name). They are sent only while that token is live. */
export const LINK_PURPOSES: readonly EmailPurpose[] = ['email_verification', 'email_change', 'password_reset', 'patient_invitation'];

/** A message with no link and no expiry of its own (notices, test mail) is
 *  still not worth sending once it is this old: it would arrive out of
 *  context. It becomes 'expired' instead. */
export const UNTIMED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  purpose: EmailPurpose;
  /** Link purposes: the one-time token the link carries (its SHA-256 hash, as
   *  stored in email_tokens, and its expiry). Required for them, refused for others. */
  token?: { hash: string; expiresAt: string };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Server-side check of an email's purpose metadata before anything is queued.
 *  A mistake here is a programming error, so it throws (nothing is stored). */
export function validateOutgoing(email: OutgoingEmail): void {
  if (!(EMAIL_PURPOSES as readonly string[]).includes(email.purpose)) {
    throw new Error(`Unknown email purpose: ${String(email.purpose)}`);
  }
  const needsToken = LINK_PURPOSES.includes(email.purpose);
  if (needsToken) {
    if (!email.token || !SHA256_HEX.test(email.token.hash) || Number.isNaN(Date.parse(email.token.expiresAt))) {
      throw new Error(`A ${email.purpose} email must record its link token (hash and expiry)`);
    }
  } else if (email.token) {
    throw new Error(`A ${email.purpose} email carries no link token`);
  }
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
  purpose: EmailPurpose | typeof UNCLASSIFIED;
  token_hash: string | null;
  expires_at: string | null;
  status: 'pending' | 'sent' | 'failed' | 'expired' | 'cancelled';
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
/** last_error for rows dropped because their link (or time) ran out while queued. */
export const EXPIRED_ERROR = 'expired: the link expired before the email could be sent';
/** last_error for link emails whose token was used, replaced or cancelled. */
export const REVOKED_ERROR = 'revoked: the link in this email is no longer valid';
/** last_error for verification emails to an account that is already verified. */
export const ALREADY_VERIFIED_ERROR = 'cancelled: the account is already verified';
/** last_error for email-change links whose change was confirmed, cancelled or replaced. */
export const INVITATION_GONE_ERROR = 'cancelled: the account was activated, deactivated or re-addressed, so the invitation no longer applies';
/** Mirrors patientInvitations.INVITED_PASSWORD_HASH (kept here to avoid an import cycle). */
const INVITED_PASSWORD_HASH = '!invited';
export const CHANGE_GONE_ERROR = 'cancelled: the email change was confirmed, cancelled or replaced';
/** last_error for rows whose purpose is unknown: never sent on a guessed workflow. */
export const UNCLASSIFIED_ERROR = 'unclassified: purpose unknown; not sent';
/** last_error prefix for SMTP refusals that retrying cannot fix (5xx on the recipient or message). */
export const PERMANENT_PREFIX = 'permanent: ';

const sha256 = (raw: string) => createHash('sha256').update(raw).digest('hex');
/** The token in a pre-027 email's link (verify-email?token=…, #token=…). */
const LINK_TOKEN = /[?#&]token=([A-Za-z0-9_-]{20,})/;

export interface OutboxBlock {
  status: 'expired' | 'cancelled';
  reason: string;
}

/**
 * Why a queued or failed row must not be sent (null = it may be sent now).
 * Pure apart from recording a pre-027 row's token hash and expiry once they
 * are found from its link. Called before every attempt, retry and re-queue.
 */
export function outboxBlocker(db: Database.Database, row: OutboxRow, now = Date.now()): OutboxBlock | null {
  if (row.purpose === UNCLASSIFIED) return { status: 'cancelled', reason: UNCLASSIFIED_ERROR };
  if (row.expires_at && Date.parse(row.expires_at) <= now) return { status: 'expired', reason: EXPIRED_ERROR };
  if (!LINK_PURPOSES.includes(row.purpose)) {
    if (!row.expires_at && now - parseStored(row.created_at) > UNTIMED_MAX_AGE_MS) return { status: 'expired', reason: EXPIRED_ERROR };
    return null;
  }
  let tokenHash = row.token_hash;
  if (!tokenHash) {
    // Pre-027 row: find the token from its own link; no token, no send.
    const raw = LINK_TOKEN.exec(row.body)?.[1];
    if (!raw) return { status: 'cancelled', reason: REVOKED_ERROR };
    tokenHash = sha256(raw);
  }
  const token = db
    .prepare(`SELECT user_id, expires_at, used_at, revoked_at FROM email_tokens WHERE token_hash = ? AND purpose = ?`)
    .get(tokenHash, row.purpose) as
    | { user_id: number; expires_at: string; used_at: string | null; revoked_at: string | null }
    | undefined;
  if (!token || token.used_at || token.revoked_at || token.user_id !== row.user_id) {
    return { status: 'cancelled', reason: REVOKED_ERROR };
  }
  if (!row.token_hash) {
    db.prepare(`UPDATE email_outbox SET token_hash = ?, expires_at = ? WHERE id = ?`).run(tokenHash, token.expires_at, row.id);
  }
  if (Date.parse(token.expires_at) <= now) return { status: 'expired', reason: EXPIRED_ERROR };
  if (row.purpose === 'email_verification') {
    const user = db.prepare(`SELECT email_verified FROM users WHERE id = ?`).get(row.user_id) as { email_verified: number } | undefined;
    if (!user) return { status: 'cancelled', reason: REVOKED_ERROR };
    if (user.email_verified === 1) return { status: 'cancelled', reason: ALREADY_VERIFIED_ERROR };
  }
  if (row.purpose === 'patient_invitation') {
    // Only for an account still waiting for its password, at the address the
    // invitation was made for, with a live patient record (P6).
    const user = db.prepare(`SELECT email, role, status, password_hash FROM users WHERE id = ?`).get(row.user_id) as
      | { email: string; role: string; status: string; password_hash: string }
      | undefined;
    const record = db.prepare(`SELECT 1 FROM patients WHERE user_id = ? AND deleted_at IS NULL`).get(row.user_id);
    if (
      !user ||
      user.role !== 'patient' ||
      user.password_hash !== INVITED_PASSWORD_HASH ||
      user.status === 'disabled' ||
      user.email.toLowerCase() !== row.to.toLowerCase() ||
      !record
    ) {
      return { status: 'cancelled', reason: INVITATION_GONE_ERROR };
    }
  }
  if (row.purpose === 'email_change') {
    const user = db.prepare(`SELECT pending_email FROM users WHERE id = ?`).get(row.user_id) as { pending_email: string | null } | undefined;
    if (!user?.pending_email || user.pending_email.toLowerCase() !== row.to.toLowerCase()) {
      return { status: 'cancelled', reason: CHANGE_GONE_ERROR };
    }
  }
  return null;
}

/** SQLite datetime('now') is 'YYYY-MM-DD HH:MM:SS' UTC; ISO strings parse as they are. */
function parseStored(value: string): number {
  return Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

/** Records why a row will never be sent (only rows not already sent). */
function markBlocked(db: Database.Database, id: number, block: OutboxBlock): void {
  db.prepare(
    `UPDATE email_outbox SET status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ? AND status IN ('pending', 'failed')`,
  ).run(block.status, block.reason, id);
}

/** SMTP refusals a retry cannot fix: a 5xx reply to the recipient or the message. */
function isPermanent(failure: SmtpFailureSummary): boolean {
  return (failure.stage === 'envelope' || failure.stage === 'message') && (failure.responseCode ?? 0) >= 500;
}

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
    snapshot: OutboxRow,
    source: 'send' | 'retry',
  ): Promise<{ ok: boolean; offline?: boolean; blocked?: OutboxBlock; failure?: SmtpFailureSummary }> {
    if (!transporter || !mailFrom) return { ok: false };
    // A row is never sent twice at the same time (overlapping worker ticks,
    // or a tick racing the immediate send) — that would duplicate the email.
    if (inFlight.has(snapshot.id)) return { ok: false };
    // Re-read and re-check right before the send, with no await in between:
    // a row sent, cancelled or superseded since it was selected, or whose
    // token was used or revoked meanwhile, is not sent.
    const row = db.prepare(`SELECT * FROM email_outbox WHERE id = ?`).get(snapshot.id) as OutboxRow | undefined;
    if (!row || row.status !== 'pending') return { ok: false };
    const blocked = outboxBlocker(db, row);
    if (blocked) {
      markBlocked(db, row.id, blocked);
      audit.log({
        actorId: row.user_id,
        action: 'email.not_sent',
        entityType: 'user',
        entityId: row.user_id ?? undefined,
        details: { outboxId: row.id, purpose: row.purpose, status: blocked.status, reason: blocked.reason },
      });
      return { ok: false, blocked };
    }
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
        details: { outboxId: row.id, purpose: row.purpose, to: row.to, response: info.response },
      });
      log('info', 'SMTP send OK — accepted by server', { outboxId: row.id, purpose: row.purpose, source, response: info.response });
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
      // Bounded retries with backoff; a refusal no retry can fix fails at once.
      const permanent = isPermanent(failure);
      const failed = permanent || attempts >= MAX_ATTEMPTS;
      // This catch is what makes signup show "We couldn't reach the email
      // server" (delivery = 'queued'). Log the real SMTP error and stage.
      log('error', source === 'send' ? 'SMTP send FAILED — email queued for retry' : 'SMTP retry FAILED', {
        outboxId: row.id,
        purpose: row.purpose,
        attempts,
        permanent,
        gaveUp: failed,
        host: smtp?.host,
        port: smtp?.port,
        secure: smtp?.secure,
        stage: failure.stage,
        hint: failure.hint,
        ...details,
      });
      updateFailed.run(failed ? 'failed' : 'pending', attempts, permanent ? `${PERMANENT_PREFIX}${message}`.slice(0, MAX_ERROR_LEN) : message, row.id);
      audit.log({
        actorId: row.user_id,
        action: 'email.send_failed',
        entityType: 'user',
        entityId: row.user_id ?? undefined,
        details: { outboxId: row.id, purpose: row.purpose, to: row.to, attempts, gaveUp: failed, permanent, error: message },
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
      // Never revive an email whose link no longer works (or that is not 'failed').
      const current = db.prepare(`SELECT * FROM email_outbox WHERE id = ?`).get(outboxId) as OutboxRow | undefined;
      if (!current || current.status !== 'failed') return { delivery: 'queued' };
      const blocked = outboxBlocker(db, current);
      if (blocked) {
        markBlocked(db, outboxId, blocked);
        return { delivery: 'queued' };
      }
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
      validateOutgoing(email);
      const insert = db.prepare(
        `INSERT INTO email_outbox (user_id, "to", subject, body, purpose, token_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const outboxId = Number(
        insert.run(userId ?? null, email.to, email.subject, email.text, email.purpose, email.token?.hash ?? null, email.token?.expiresAt ?? null)
          .lastInsertRowid,
      );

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
          details: { outboxId, purpose: email.purpose, to: email.to, reason },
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
      // Ticks run every 30s but a slow SMTP failure can take longer; never
      // run two flushes at once (that would send the same row twice).
      if (flushing) return 0;
      flushing = true;
      try {
        const rows = db
          .prepare(`SELECT * FROM email_outbox WHERE status = 'pending' ORDER BY id`)
          .all() as OutboxRow[];
        // Each row by its own purpose and token: an expired or revoked link is
        // retired now (even with SMTP down), never sent later.
        const live = rows.filter((row) => {
          const blocked = outboxBlocker(db, row);
          if (blocked) markBlocked(db, row.id, blocked);
          return !blocked;
        });
        if (!isConfigured()) return 0;
        let sent = 0;
        for (const row of live) {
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

/** last_error marker for rows whose link was replaced by a newer email of the same kind. */
export const SUPERSEDED_ERROR = 'superseded: a newer email of the same kind replaced this one';

/** A new token for one purpose kills that purpose's earlier links for the
 *  user (and only those): stop their older unsent emails so the user never
 *  receives duplicates with links that no longer work. Other purposes'
 *  mail (a password reset while a verification is queued) is untouched. */
export function supersedePendingEmails(db: Database.Database, userId: number, purpose: EmailPurpose): number {
  return cancelPendingEmails(db, userId, purpose, SUPERSEDED_ERROR);
}

/** Cancels every unsent email of one purpose for one account, with the given reason. */
export function cancelPendingEmails(
  db: Database.Database,
  userId: number,
  purpose: EmailPurpose,
  reason: string = SUPERSEDED_ERROR,
): number {
  return db
    .prepare(
      `UPDATE email_outbox SET status = 'cancelled', last_error = ?, updated_at = datetime('now')
        WHERE user_id = ? AND purpose = ? AND status IN ('pending', 'failed')`,
    )
    .run(reason, userId, purpose).changes;
}

/** Startup: give undelivered emails a fresh start under the current SMTP
 *  config. Re-arms at most ONE row per user and purpose — the newest — when
 *  it is still pending or failed (not superseded, cancelled, expired or
 *  permanently refused) and not past its own expiry. It goes back to
 *  'pending' with attempts reset, due on the worker's first tick, where
 *  outboxBlocker checks its token again before anything is sent. Test mail
 *  and unclassified rows are never re-armed. Returns rows re-armed. */
export function requeueUndelivered(db: Database.Database): number {
  return db
    .prepare(
      `UPDATE email_outbox
          SET status = 'pending', attempts = 0, updated_at = datetime('now', '-2 minutes')
        WHERE status IN ('pending', 'failed')
          AND purpose NOT IN ('smtp_test', 'unclassified')
          AND (last_error IS NULL OR last_error NOT LIKE ?)
          AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          AND id IN (SELECT MAX(id) FROM email_outbox
                      WHERE user_id IS NOT NULL AND status IN ('pending', 'failed')
                      GROUP BY user_id, purpose)`,
    )
    .run(`${PERMANENT_PREFIX}%`).changes;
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
