import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';
import { cancelPendingEmails, type EmailDelivery, type EmailService } from './emailService.js';
import type { PatientRow } from './patientService.js';

/**
 * Patient account invitations (P6). A Secretary registers a walk-in patient
 * with an email address; PeekSee creates a patient account that has NO
 * password yet and emails a one-time link. The patient opens it, chooses
 * their own password, and the account becomes active. Staff never see or
 * set the password, and the token is never shown to them.
 *
 * - Tokens: 32 random bytes, only the SHA-256 hash is stored, in the
 *   existing email_tokens table (purpose 'patient_invitation').
 * - 24 hours by default (PATIENT_INVITATION_TTL_MINUTES), single use.
 * - A new invitation revokes every earlier unused one for the account;
 *   activation revokes all that remain. Revoked links never work again.
 * - The email goes through the P5 outbox with the token's hash and expiry,
 *   so it is never sent once the link is used, revoked or expired.
 */

/** Stored in users.password_hash while the patient has not chosen a password.
 *  It is not an argon2 hash, so no password ever verifies against it. */
export const INVITED_PASSWORD_HASH = '!invited';
export const INVITATION_PURPOSE = 'patient_invitation';

export function isAwaitingActivation(user: { role: string; password_hash: string } | undefined | null): boolean {
  return !!user && user.role === 'patient' && user.password_hash === INVITED_PASSWORD_HASH;
}

export type AccountState = 'none' | 'awaiting_activation' | 'unverified' | 'active' | 'disabled';
export type InvitationState = 'none' | 'active' | 'expired' | 'used' | 'revoked';
export type InvitationEmailState = 'queued' | 'sent' | 'failed' | 'expired' | 'cancelled';

export const INVITE_INVALID = 'This invitation link is not valid. Ask your health center to send a new one.';
export const INVITE_REVOKED =
  'This invitation link was replaced or withdrawn. Use the newest invitation email, or ask your health center to send a new one.';
export const INVITE_USED =
  'This invitation link has already been used. Sign in with the password you chose, or use “Forgot password”.';
export const INVITE_EXPIRED = 'This invitation link has expired. Ask your health center to send a new one.';
const ACTIVATED_EMAIL_REASON = 'cancelled: the account was activated; this invitation is no longer needed';
const REVOKED_EMAIL_REASON = 'cancelled: staff withdrew this invitation';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

interface UserRow {
  id: number;
  email: string;
  role: string;
  status: string;
  email_verified: number;
  password_hash: string;
}

interface TokenRow {
  id: number;
  user_id: number;
  token_hash: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

function userById(db: Database.Database, id: number): UserRow | undefined {
  return db.prepare(`SELECT id, email, role, status, email_verified, password_hash FROM users WHERE id = ?`).get(id) as
    | UserRow
    | undefined;
}

export function accountState(user: UserRow | undefined): AccountState {
  if (!user) return 'none';
  if (user.status === 'disabled') return 'disabled';
  if (isAwaitingActivation(user)) return 'awaiting_activation';
  return user.email_verified === 1 ? 'active' : 'unverified';
}

/**
 * Creates the patient account for a walk-in record, without a password.
 * Runs inside the caller's transaction, next to the patient insert. The
 * users.email UNIQUE index is the final guard against two concurrent
 * registrations with the same address.
 */
export function createInvitedAccount(
  db: Database.Database,
  patient: PatientRow,
  email: string,
): number {
  const result = db
    .prepare(
      `INSERT INTO users (email, password_hash, full_name, phone, role, status)
       VALUES (?, ?, ?, ?, 'patient', 'pending')`,
    )
    .run(email, INVITED_PASSWORD_HASH, patient.full_name, patient.phone ?? null);
  const userId = Number(result.lastInsertRowid);
  // Tied to the record like a self-registration: NOT identity-confirmed.
  // Staff still link it at the screening after an ID check (verified_at).
  db.prepare(`UPDATE patients SET user_id = ? WHERE id = ?`).run(userId, patient.id);
  return userId;
}

function linkBase(config: AppConfig, origin: string): string {
  return config.APP_BASE_URL ? config.APP_BASE_URL.replace(/\/+$/, '') : origin;
}

/** Revokes every unused, unrevoked invitation of the account. Returns how many. */
function revokeOutstanding(db: Database.Database, userId: number): number {
  return db
    .prepare(
      `UPDATE email_tokens SET revoked_at = datetime('now')
       WHERE user_id = ? AND purpose = 'patient_invitation' AND used_at IS NULL AND revoked_at IS NULL`,
    )
    .run(userId).changes;
}

function invitedPatient(db: Database.Database, patientId: number): { patient: PatientRow; user: UserRow } {
  const patient = db.prepare(`SELECT * FROM patients WHERE id = ?`).get(patientId) as PatientRow | undefined;
  if (!patient || patient.deleted_at) throw Errors.notFound('Patient');
  if (patient.user_id == null) {
    throw new ApiError(409, 'NO_ACCOUNT', 'This patient has no portal account to invite. Add an email address at registration.');
  }
  const user = userById(db, patient.user_id);
  if (!user || user.role !== 'patient') throw Errors.notFound('Patient account');
  if (!isAwaitingActivation(user)) {
    throw new ApiError(409, 'ALREADY_ACTIVATED', 'This patient has already set a password. No invitation is needed.');
  }
  if (user.status === 'disabled') throw new ApiError(409, 'ACCOUNT_DISABLED', 'This account is deactivated.');
  return { patient, user };
}

/**
 * Issues a fresh invitation (first send or resend) and queues its email.
 * Earlier links stop working at once, and their unsent emails are cancelled.
 */
export async function sendInvitation(
  db: Database.Database,
  config: AppConfig,
  emailService: EmailService,
  audit: AuditService,
  args: { patientId: number; actorId: number; origin: string },
): Promise<{ delivery: EmailDelivery; expiresAt: string }> {
  const { patient, user } = invitedPatient(db, args.patientId);
  const raw = randomBytes(32).toString('base64url');
  const tokenHash = sha256(raw);
  const expiresAt = new Date(Date.now() + config.PATIENT_INVITATION_TTL_MINUTES * 60_000).toISOString();
  const replaced = db.transaction(() => {
    const n = revokeOutstanding(db, user.id);
    db.prepare(
      `INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at, issued_by) VALUES (?, 'patient_invitation', ?, ?, ?)`,
    ).run(user.id, tokenHash, expiresAt, args.actorId);
    return n;
  })();
  cancelPendingEmails(db, user.id, INVITATION_PURPOSE);

  const hours = Math.round(config.PATIENT_INVITATION_TTL_MINUTES / 60);
  const link = `${linkBase(config, args.origin)}/activate-account#token=${raw}`;
  // No name, no clinical information, no password: only the link.
  const { delivery } = await emailService.send(
    {
      to: user.email,
      subject: 'Activate your PeekSee patient account',
      text:
        `Your health center created a PeekSee patient account for this email address.\n\n` +
        `To activate it, choose your own password here:\n${link}\n\n` +
        `This link works once and expires in ${hours} hours. Nobody at the health center knows or needs your password.\n` +
        `If you did not expect this email, you can ignore it.`,
      purpose: INVITATION_PURPOSE,
      token: { hash: tokenHash, expiresAt },
    },
    user.id,
  );
  audit.log({
    actorId: args.actorId,
    action: replaced > 0 ? 'patient.invitation_resent' : 'patient.invitation_sent',
    entityType: 'patient',
    entityId: patient.id,
    details: { patientId: patient.id, userId: user.id, delivery, replacedLinks: replaced, expiresAt },
  });
  return { delivery, expiresAt };
}

/** Staff withdraw the outstanding invitation: its link stops working and its unsent email is cancelled. */
export function revokeInvitation(db: Database.Database, audit: AuditService, patientId: number, actorId: number): number {
  const { patient, user } = invitedPatient(db, patientId);
  const n = db.transaction(() => revokeOutstanding(db, user.id))();
  if (n === 0) throw new ApiError(409, 'NO_ACTIVE_INVITATION', 'There is no active invitation to withdraw.');
  cancelPendingEmails(db, user.id, INVITATION_PURPOSE, REVOKED_EMAIL_REASON);
  audit.log({
    actorId,
    action: 'patient.invitation_revoked',
    entityType: 'patient',
    entityId: patient.id,
    details: { patientId: patient.id, userId: user.id, revokedLinks: n },
  });
  return n;
}

export interface InvitationStatus {
  account: AccountState;
  email: string | null;
  invitation: { state: InvitationState; issuedAt: string | null; expiresAt: string | null; usedAt: string | null };
  delivery: { status: InvitationEmailState; attempts: number; updatedAt: string; message: string } | null;
  canSend: boolean;
  canRevoke: boolean;
}

const DELIVERY_MESSAGE: Record<InvitationEmailState, string> = {
  queued: 'Waiting to be sent. PeekSee retries automatically while the email server is unreachable.',
  sent: 'Accepted by the email server. This does not mean the patient has activated the account.',
  failed: 'The email could not be delivered. Check the address with the patient, then resend.',
  expired: 'Not sent: the link expired first. Send a new invitation.',
  cancelled: 'Not sent: replaced by a newer invitation, withdrawn, or no longer needed.',
};

/** What the Secretary sees: account, link and email state. Never the token. */
export function invitationStatus(db: Database.Database, patient: PatientRow, now = Date.now()): InvitationStatus {
  const user = patient.user_id == null ? undefined : userById(db, patient.user_id);
  const account = accountState(user);
  const token = user
    ? (db
        .prepare(
          `SELECT * FROM email_tokens WHERE user_id = ? AND purpose = 'patient_invitation' ORDER BY id DESC LIMIT 1`,
        )
        .get(user.id) as TokenRow | undefined)
    : undefined;
  let state: InvitationState = 'none';
  if (token) {
    if (token.used_at) state = 'used';
    else if (token.revoked_at) state = 'revoked';
    else if (Date.parse(token.expires_at) <= now) state = 'expired';
    else state = 'active';
  }
  const mail = token
    ? (db
        .prepare(`SELECT status, attempts, updated_at FROM email_outbox WHERE token_hash = ? ORDER BY id DESC LIMIT 1`)
        .get(token.token_hash) as { status: string; attempts: number; updated_at: string } | undefined)
    : undefined;
  const mailState = mail ? ((mail.status === 'pending' ? 'queued' : mail.status) as InvitationEmailState) : null;
  return {
    account,
    email: user?.email ?? null,
    invitation: {
      state,
      issuedAt: token?.created_at ?? null,
      expiresAt: token?.expires_at ?? null,
      usedAt: token?.used_at ?? null,
    },
    delivery: mail && mailState ? { status: mailState, attempts: mail.attempts, updatedAt: mail.updated_at, message: DELIVERY_MESSAGE[mailState] } : null,
    canSend: account === 'awaiting_activation',
    canRevoke: account === 'awaiting_activation' && state === 'active',
  };
}

/**
 * The invitation a raw token names, or a 400 with a distinct code. The
 * answer never says which email or patient a bad token might belong to.
 */
export function invitationOwner(db: Database.Database, raw: string, now = Date.now()): { token: TokenRow; user: UserRow; patientId: number } {
  const hash = sha256(raw);
  const token = db
    .prepare(`SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = 'patient_invitation'`)
    .get(hash) as TokenRow | undefined;
  // Constant-time confirmation of the stored hash (the lookup is by hash, so
  // no secret-dependent comparison happens in JavaScript either way).
  if (!token || !timingSafeEqual(Buffer.from(token.token_hash, 'hex'), Buffer.from(hash, 'hex'))) {
    throw new ApiError(400, 'INVALID_TOKEN', INVITE_INVALID);
  }
  if (token.used_at) throw new ApiError(400, 'TOKEN_USED', INVITE_USED);
  if (token.revoked_at) throw new ApiError(400, 'TOKEN_REVOKED', INVITE_REVOKED);
  if (Date.parse(token.expires_at) <= now) throw new ApiError(400, 'TOKEN_EXPIRED', INVITE_EXPIRED);
  const user = userById(db, token.user_id);
  const patient = db
    .prepare(`SELECT id FROM patients WHERE user_id = ? AND deleted_at IS NULL`)
    .get(token.user_id) as { id: number } | undefined;
  // The account must still be waiting for its password and still belong to a live record.
  if (!user || !isAwaitingActivation(user) || user.status === 'disabled' || !patient) {
    throw new ApiError(400, 'INVALID_TOKEN', INVITE_INVALID);
  }
  return { token, user, patientId: patient.id };
}

/**
 * Redeems an invitation: sets the patient's own password and activates the
 * account. `passwordHash` is computed by the caller before this (slow) step;
 * everything here is one synchronous transaction, so of two racing requests
 * with the same link exactly one succeeds.
 */
export function activateInvitedAccount(
  db: Database.Database,
  audit: AuditService,
  raw: string,
  passwordHash: string,
): { userId: number; email: string } {
  const result = db.transaction(() => {
    const { token, user, patientId } = invitationOwner(db, raw);
    const used = db
      .prepare(`UPDATE email_tokens SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`)
      .run(token.id).changes;
    const activated = db
      .prepare(
        `UPDATE users
         SET password_hash = ?, email_verified = 1, email_verified_at = COALESCE(email_verified_at, datetime('now')),
             status = 'active', must_change_password = 0, temp_password_expires_at = NULL, updated_at = datetime('now')
         WHERE id = ? AND password_hash = ?`,
      )
      .run(passwordHash, user.id, INVITED_PASSWORD_HASH).changes;
    if (used !== 1 || activated !== 1) throw new ApiError(400, 'TOKEN_USED', INVITE_USED);
    const revoked = revokeOutstanding(db, user.id);
    audit.log({
      actorId: user.id,
      action: 'patient.account_activated',
      entityType: 'patient',
      entityId: patientId,
      details: { patientId, userId: user.id, method: 'invitation', otherLinksRevoked: revoked },
    });
    return { userId: user.id, email: user.email };
  })();
  cancelPendingEmails(db, result.userId, INVITATION_PURPOSE, ACTIVATED_EMAIL_REASON);
  return result;
}

/** Re-addressing an account that was never activated: its old links die with the old address. */
export function revokeInvitationsForReaddress(db: Database.Database, userId: number): void {
  revokeOutstanding(db, userId);
  cancelPendingEmails(db, userId, INVITATION_PURPOSE, REVOKED_EMAIL_REASON);
}

export interface DuplicateCandidate {
  id: string;
  patient_code: string | null;
  full_name: string;
  dob: string;
  reason: 'name_and_dob' | 'phone_and_dob';
  account: 'none' | 'linked' | 'not_linked';
}

const normName = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
/** The last 10 digits: '+63 917 000 1111' and '0917-000-1111' are the same number. */
const phoneDigits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '').slice(-10);

/**
 * Records that may be the same person: same date of birth AND (same name,
 * ignoring case and spacing, OR the same phone number). Shown to staff for
 * review; nothing is ever merged automatically.
 */
export function findPossibleDuplicates(
  db: Database.Database,
  input: { fullName: string; dob: string; phone?: string | null },
): DuplicateCandidate[] {
  const rows = db
    .prepare(`SELECT * FROM patients WHERE dob = ? AND deleted_at IS NULL ORDER BY id LIMIT 200`)
    .all(input.dob) as PatientRow[];
  const name = normName(input.fullName);
  const phone = phoneDigits(input.phone);
  const out: DuplicateCandidate[] = [];
  for (const row of rows) {
    const reason =
      normName(row.full_name) === name ? 'name_and_dob' : phone.length >= 7 && phoneDigits(row.phone) === phone ? 'phone_and_dob' : null;
    if (!reason) continue;
    out.push({
      id: row.uuid,
      patient_code: row.patient_code,
      full_name: row.full_name,
      dob: row.dob,
      reason,
      account: row.user_id == null ? 'none' : row.verified_at ? 'linked' : 'not_linked',
    });
    if (out.length >= 10) break;
  }
  return out;
}
