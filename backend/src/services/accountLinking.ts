import type Database from 'better-sqlite3-multiple-ciphers';
import { findUserByEmail } from '../db/index.js';
import { ApiError, Errors } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';
import { getPatientById, type PatientRow } from './patientService.js';

/**
 * In-person account linking. A patient's online account sees released
 * results only once staff have checked the patient's ID (at the first
 * screening) and linked the account to their patient record. The link is
 * recorded on the record (verified_by / verified_at = identity confirmed)
 * and in the audit log.
 *
 * Self-registration still creates a record tied to the account, but that
 * record is UNCONFIRMED until staff link it. If the person already has a
 * record from a walk-in, staff link the account to that one instead; the
 * empty self-registration record is retired (soft-deleted).
 */

export const ACCOUNT_NOT_LINKED_MESSAGE =
  'Your account has not been linked to your patient record yet. Staff link it after checking your ID at your screening.';

/** True when this patient-role user's record has had its identity confirmed by staff. */
export function isAccountLinked(db: Database.Database, viewer: { id: number; role: string }): boolean {
  if (viewer.role !== 'patient') return true;
  const row = db
    .prepare(`SELECT verified_at FROM patients WHERE user_id = ? AND deleted_at IS NULL`)
    .get(viewer.id) as { verified_at: string | null } | undefined;
  return !!row?.verified_at;
}

export function assertAccountLinked(db: Database.Database, viewer: { id: number; role: string }): void {
  if (!isAccountLinked(db, viewer)) throw new ApiError(403, 'ACCOUNT_NOT_LINKED', ACCOUNT_NOT_LINKED_MESSAGE);
}

/** Staff-facing summary for the patient record screen. */
export function accountSummary(
  db: Database.Database,
  patient: PatientRow,
): { linked: boolean; email: string | null; identityConfirmedAt: string | null; confirmedBy: number | null } {
  if (patient.user_id == null) return { linked: false, email: null, identityConfirmedAt: null, confirmedBy: null };
  const user = db.prepare(`SELECT email FROM users WHERE id = ?`).get(patient.user_id) as { email: string } | undefined;
  return {
    linked: !!patient.verified_at,
    email: user?.email ?? null,
    identityConfirmedAt: patient.verified_at,
    confirmedBy: patient.verified_by,
  };
}

/**
 * Staff checked the patient's ID: link the account to this record and mark
 * the identity confirmed. The account is identified by the short code the
 * patient showed from the portal (see linkCodes.ts) — never by typing an
 * email, which anyone could claim.
 */
export function linkAccount(
  db: Database.Database,
  audit: AuditService,
  patientId: number,
  userId: number,
  actorId: number,
): PatientRow {
  const patient = getPatientById(db, patientId);
  if (!patient || patient.deleted_at) throw Errors.notFound('Patient');
  const user = db.prepare(`SELECT id, email, role FROM users WHERE id = ?`).get(userId) as
    | { id: number; email: string; role: string }
    | undefined;
  if (!user || user.role !== 'patient') throw Errors.notFound('Patient account');
  if (patient.user_id != null && patient.user_id !== user.id) {
    throw Errors.conflict('This record is linked to a different account. Reassign the email instead.');
  }
  if (patient.user_id === user.id && patient.verified_at) {
    throw new ApiError(409, 'ALREADY_LINKED', 'This account is already linked to this patient record.');
  }

  // The account's own self-registration record, if it is a different one.
  const previous = db
    .prepare(`SELECT id, verified_at FROM patients WHERE user_id = ? AND id != ? AND deleted_at IS NULL`)
    .get(user.id, patientId) as { id: number; verified_at: string | null } | undefined;
  // An account staff already linked to another record is never moved silently.
  if (previous?.verified_at) {
    throw new ApiError(
      409,
      'ALREADY_LINKED',
      'This account is already linked to another patient record. Check that you opened the right record.',
    );
  }
  if (previous) {
    const used = db.prepare(`SELECT 1 FROM screenings WHERE patient_id = ? LIMIT 1`).get(previous.id);
    if (used) {
      throw Errors.conflict(
        'This account is already tied to another patient record that has screenings. Those records must be reviewed before linking.',
      );
    }
  }

  db.transaction(() => {
    if (previous) {
      // Retire the empty self-registration record (kept for the audit trail).
      db.prepare(
        `UPDATE patients SET user_id = NULL, deleted_at = datetime('now'), updated_by = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(actorId, previous.id);
    }
    db.prepare(
      `UPDATE patients
       SET user_id = ?, verified_by = ?, verified_at = datetime('now'), updated_by = ?, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(user.id, actorId, actorId, patientId);
    db.prepare(`UPDATE users SET patient_id = ? WHERE id = ?`).run(patientId, user.id);
  })();

  audit.log({
    actorId,
    action: 'patient.account_linked',
    entityType: 'patient',
    entityId: patientId,
    details: { patientId, userId: user.id, email: user.email, method: 'code', retiredRecordId: previous?.id ?? null },
  });
  return getPatientById(db, patientId)!;
}

/**
 * Staff checked the patient's ID: move the linked account to a new email
 * (lost access, typo, shared address). The new address must be confirmed
 * before the next sign-in, and every existing session of that account is
 * signed out.
 */
export function reassignAccountEmail(
  db: Database.Database,
  audit: AuditService,
  patientId: number,
  newEmail: string,
  actorId: number,
): { patient: PatientRow; userId: number; email: string } {
  const patient = getPatientById(db, patientId);
  if (!patient || patient.deleted_at) throw Errors.notFound('Patient');
  if (patient.user_id == null) throw Errors.conflict('No account is linked to this record. Link one first.');
  const current = db.prepare(`SELECT email FROM users WHERE id = ?`).get(patient.user_id) as { email: string };
  const taken = findUserByEmail(db, newEmail);
  if (taken && taken.id !== patient.user_id) throw Errors.conflict('An account with this email already exists');

  db.transaction(() => {
    db.prepare(
      `UPDATE users SET email = ?, email_verified = 0, email_verified_at = NULL, status = 'pending', updated_at = datetime('now') WHERE id = ?`,
    ).run(newEmail, patient.user_id);
    db.prepare(`UPDATE patients SET email = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?`).run(
      newEmail,
      actorId,
      patientId,
    );
    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL`).run(patient.user_id);
  })();

  audit.log({
    actorId,
    action: 'patient.email_reassigned',
    entityType: 'patient',
    entityId: patientId,
    details: { patientId, userId: patient.user_id, from: current.email, to: newEmail },
  });
  return { patient: getPatientById(db, patientId)!, userId: patient.user_id, email: newEmail };
}
