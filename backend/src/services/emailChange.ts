import { createHash, randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';
import { supersedePendingEmails, type EmailDelivery, type EmailService } from './emailService.js';

/**
 * Patient email change (audit M1). A requested address is held in
 * users.pending_email; users.email — the verified sign-in and password
 * recovery address — changes only when the owner of the NEW address opens
 * the emailed link. Tokens reuse email_tokens (purpose 'email_change'):
 * 32 random bytes, SHA-256 hashed, EMAIL_VERIFICATION_TTL_MINUTES, single
 * use, one live token per account. The link carries the token in the URL
 * fragment (#token=…) so it never reaches server logs or a Referer header.
 */

const PURPOSE = 'email_change';

export const EMAIL_IN_USE = 'An account with this email already exists';
const LINK_INVALID = 'This confirmation link is not valid. Request a new one from your account settings.';
const LINK_USED = 'This confirmation link has already been used.';
const LINK_EXPIRED = 'This confirmation link has expired. Request a new one from your account settings.';
const CHANGE_GONE = 'This email change was cancelled or replaced. Check your account settings.';

const hash = (raw: string) => createHash('sha256').update(raw).digest('hex');

function linkBase(config: AppConfig, origin: string): string {
  return config.APP_BASE_URL ? config.APP_BASE_URL.replace(/\/+$/, '') : origin;
}

function emailTaken(db: Database.Database, email: string, exceptUserId: number): boolean {
  return !!db.prepare(`SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id != ?`).get(email, exceptUserId);
}

/** Issues a fresh token for the account's pending address and mails the link. */
async function sendLink(
  db: Database.Database,
  config: AppConfig,
  emailService: EmailService,
  user: { id: number },
  pendingEmail: string,
  origin: string,
): Promise<EmailDelivery> {
  const raw = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + config.EMAIL_VERIFICATION_TTL_MINUTES * 60_000).toISOString();
  db.transaction(() => {
    // One live link per account: older links stop working.
    db.prepare(`DELETE FROM email_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL`).run(user.id, PURPOSE);
    db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES (?, ?, ?, ?)`).run(
      user.id,
      PURPOSE,
      hash(raw),
      expiresAt,
    );
  })();
  // The older link is dead: its unsent email must not go out (P5).
  supersedePendingEmails(db, user.id, PURPOSE);
  const link = `${linkBase(config, origin)}/confirm-email#token=${raw}`;
  const hours = Math.round(config.EMAIL_VERIFICATION_TTL_MINUTES / 60);
  const { delivery } = await emailService.send(
    {
      to: pendingEmail,
      subject: 'Confirm your new PeekSee email address',
      text:
        `Someone asked to use this address for a PeekSee patient account.\n\n` +
        `If it was you, confirm it here:\n${link}\n\n` +
        `The link works once and expires after ${hours} hours. Until you confirm, the account keeps its current email. ` +
        `If this wasn't you, ignore this email.`,
      purpose: PURPOSE,
      token: { hash: hash(raw), expiresAt },
    },
    user.id,
  );
  return delivery;
}

/** Signed-in patient: ask to move the account to `newEmail` (verification required). */
export async function requestEmailChange(
  db: Database.Database,
  config: AppConfig,
  emailService: EmailService,
  audit: AuditService,
  user: { id: number; email: string },
  newEmail: string,
  origin: string,
): Promise<{ pendingEmail: string; delivery: EmailDelivery }> {
  const email = newEmail.trim();
  if (email.toLowerCase() === user.email.toLowerCase()) {
    throw new ApiError(400, 'VALIDATION', 'That is already your email address.');
  }
  if (emailTaken(db, email, user.id)) throw Errors.conflict(EMAIL_IN_USE);
  db.prepare(`UPDATE users SET pending_email = ?, updated_at = datetime('now') WHERE id = ?`).run(email, user.id);
  const delivery = await sendLink(db, config, emailService, user, email, origin);
  audit.log({ actorId: user.id, action: 'settings.email_change_requested', entityType: 'user', entityId: user.id, details: { delivery } });
  return { pendingEmail: email, delivery };
}

/** Signed-in patient: mail a new link for the pending address (the old link stops working). */
export async function resendEmailChange(
  db: Database.Database,
  config: AppConfig,
  emailService: EmailService,
  user: { id: number },
  origin: string,
): Promise<{ pendingEmail: string; delivery: EmailDelivery }> {
  const row = db.prepare(`SELECT pending_email FROM users WHERE id = ?`).get(user.id) as { pending_email: string | null };
  if (!row.pending_email) throw Errors.conflict('There is no email change waiting for confirmation.');
  return { pendingEmail: row.pending_email, delivery: await sendLink(db, config, emailService, user, row.pending_email, origin) };
}

/** Signed-in patient: drop the pending change (its link stops working). */
export function cancelEmailChange(db: Database.Database, audit: AuditService, user: { id: number }): void {
  db.transaction(() => {
    db.prepare(`UPDATE users SET pending_email = NULL, updated_at = datetime('now') WHERE id = ?`).run(user.id);
    db.prepare(`DELETE FROM email_tokens WHERE user_id = ? AND purpose = ? AND used_at IS NULL`).run(user.id, PURPOSE);
  })();
  // Its link no longer works: an email still waiting in the outbox is not sent.
  supersedePendingEmails(db, user.id, PURPOSE);
  audit.log({ actorId: user.id, action: 'settings.email_change_cancelled', entityType: 'user', entityId: user.id });
}

/**
 * Public: the link from the email. Moves the account to the pending address
 * (now verified), uses the token up, and tells the OLD address. Throws
 * INVALID_TOKEN / TOKEN_USED / TOKEN_EXPIRED, or 409 if the address was
 * taken meanwhile (token left unused).
 */
export async function confirmEmailChange(
  db: Database.Database,
  emailService: EmailService,
  audit: AuditService,
  token: string,
): Promise<{ email: string }> {
  const changed = db.transaction(() => {
    const row = db
      .prepare(`SELECT id, user_id, expires_at, used_at FROM email_tokens WHERE token_hash = ? AND purpose = ?`)
      .get(hash(token), PURPOSE) as { id: number; user_id: number; expires_at: string; used_at: string | null } | undefined;
    if (!row) throw new ApiError(400, 'INVALID_TOKEN', LINK_INVALID);
    if (row.used_at) throw new ApiError(400, 'TOKEN_USED', LINK_USED);
    if (Date.parse(row.expires_at) < Date.now()) throw new ApiError(400, 'TOKEN_EXPIRED', LINK_EXPIRED);
    const user = db.prepare(`SELECT id, email, role, status, pending_email FROM users WHERE id = ?`).get(row.user_id) as
      | { id: number; email: string; role: string; status: string; pending_email: string | null }
      | undefined;
    if (!user || user.role !== 'patient' || user.status === 'disabled') throw new ApiError(400, 'INVALID_TOKEN', LINK_INVALID);
    if (!user.pending_email) throw new ApiError(400, 'INVALID_TOKEN', CHANGE_GONE);
    if (emailTaken(db, user.pending_email, user.id)) throw Errors.conflict(EMAIL_IN_USE);
    try {
      db.prepare(
        `UPDATE users SET email = ?, pending_email = NULL, email_verified = 1,
           email_verified_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      ).run(user.pending_email, user.id);
    } catch (err) {
      // Same address confirmed by another account at the same moment (UNIQUE index).
      if ((err as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) throw Errors.conflict(EMAIL_IN_USE);
      throw err;
    }
    db.prepare(`UPDATE email_tokens SET used_at = datetime('now') WHERE id = ?`).run(row.id);
    audit.log({ actorId: user.id, action: 'settings.email_changed', entityType: 'user', entityId: user.id, details: { verified: true } });
    return { userId: user.id, oldEmail: user.email, email: user.pending_email };
  })();
  // Heads-up to the previous address (account-takeover check). A failed send never undoes the change.
  await emailService
    .send(
      {
        to: changed.oldEmail,
        subject: 'Your PeekSee email address was changed',
        text:
          `The email address of your PeekSee patient account was changed to a new address that its owner confirmed.\n\n` +
          `If you did not make this change, contact the health center right away.`,
        purpose: 'email_change_notice',
      },
      changed.userId,
    )
    .catch(() => undefined);
  return { email: changed.email };
}
