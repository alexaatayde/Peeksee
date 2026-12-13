import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError, Errors } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';

export interface PatientRow {
  id: number;
  /** Public identity (migration 010): the only patient id used outside this server. */
  uuid: string;
  patient_code: string | null;
  user_id: number | null;
  full_name: string;
  dob: string;
  gender: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  status: string;
  verified_by: number | null;
  verified_at: string | null;
  created_by: number | null;
  updated_by: number | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** Record version (migration 022): bumped on every update. */
  version: number;
  /** Migration 028: 'walk_in' (staff), 'online' (self-registration) or 'unknown'. */
  registration_source?: 'walk_in' | 'online' | 'unknown';
}

export interface PatientInput {
  fullName: string;
  dob: string;
  gender: string;
  phone?: string;
  email?: string;
  address?: string;
}

/** Next Patient ID: max numeric suffix of existing codes + 1, zero-padded to 3.
 *  Collision-safe via the UNIQUE constraint and a bounded retry. */
/** Creates a patient record. The Patient ID (P###) and active status are set
 *  by the patients_assign_code trigger (migration 008) in the same statement,
 *  so the returned row already carries its code. */
export function createPatient(
  db: Database.Database,
  audit: AuditService,
  input: PatientInput,
  actorId: number,
  userId?: number,
): PatientRow {
  const emailExists =
    input.email &&
    (db
      .prepare(`SELECT 1 FROM patients WHERE email = ? COLLATE NOCASE AND deleted_at IS NULL LIMIT 1`)
      .get(input.email) as { 1: number } | undefined);
  if (emailExists) throw Errors.conflict('A patient with this email already exists');

  const result = db
    .prepare(
      `INSERT INTO patients (full_name, dob, gender, phone, email, address, status, user_id, created_by, updated_by, registration_source)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, 'walk_in')`,
    )
    .run(
      input.fullName,
      input.dob,
      input.gender,
      input.phone ?? null,
      input.email ?? null,
      input.address ?? null,
      userId ?? null,
      actorId,
      actorId,
    );
  const patient = getPatientById(db, Number(result.lastInsertRowid))!;
  audit.log({
    actorId,
    action: 'patient.created',
    entityType: 'patient',
    entityId: patient.id,
    details: { patientCode: patient.patient_code },
  });
  return patient;
}

/** Thrown by updatePatient when `expectedVersion` no longer matches (audit M3.1). */
export class PatientVersionConflict extends ApiError {
  constructor(readonly current: PatientRow) {
    super(409, 'VERSION_CONFLICT', 'This record was changed after the edit was made');
  }
}

export interface UpdatePatientOptions {
  /** Compare-and-set: apply only if the record is still at this version. */
  expectedVersion?: number;
  /** Audit entry to write instead of 'patient.updated' (offline sync). */
  auditAction?: string;
  auditDetails?: Record<string, unknown>;
  /** Idempotency key stored on the audit row (UNIQUE). */
  auditClientUuid?: string;
}

/**
 * The one patient-edit path, online and offline (audit M3.1): same email
 * uniqueness rule, same columns, same audit. With `expectedVersion` the
 * UPDATE is a compare-and-set on `version`, so a concurrent edit (even in
 * the same second) is never overwritten. Callers run it in a transaction
 * when they need the audit row and the update to land together.
 */
export function updatePatient(
  db: Database.Database,
  audit: AuditService,
  patientId: number,
  input: Partial<PatientInput>,
  actorId: number,
  opts: UpdatePatientOptions = {},
): PatientRow {
  const patient = getPatientById(db, patientId);
  if (!patient) throw Errors.notFound('Patient');
  if (opts.expectedVersion !== undefined && patient.version !== opts.expectedVersion) {
    throw new PatientVersionConflict(patient);
  }

  const emailExists =
    input.email &&
    (db
      .prepare(`SELECT 1 FROM patients WHERE email = ? COLLATE NOCASE AND deleted_at IS NULL AND id != ? LIMIT 1`)
      .get(input.email, patientId) as { 1: number } | undefined);
  if (emailExists) throw Errors.conflict('A patient with this email already exists');

  const result = db
    .prepare(
      `UPDATE patients
       SET full_name = ?, dob = ?, gender = ?, phone = ?, email = ?, address = ?,
           updated_by = ?, updated_at = datetime('now'), version = version + 1
       WHERE id = ? AND deleted_at IS NULL AND (? IS NULL OR version = ?)`,
    )
    .run(
      input.fullName ?? patient.full_name,
      input.dob ?? patient.dob,
      input.gender ?? patient.gender,
      input.phone ?? patient.phone,
      input.email ?? patient.email,
      input.address ?? patient.address,
      actorId,
      patientId,
      opts.expectedVersion ?? null,
      opts.expectedVersion ?? null,
    );
  if (result.changes === 0) {
    const current = getPatientById(db, patientId);
    if (!current) throw Errors.notFound('Patient');
    throw new PatientVersionConflict(current);
  }
  audit.log({
    actorId,
    action: opts.auditAction ?? 'patient.updated',
    entityType: 'patient',
    entityId: patientId,
    ...(opts.auditDetails ? { details: opts.auditDetails } : {}),
    ...(opts.auditClientUuid ? { clientUuid: opts.auditClientUuid } : {}),
  });
  return getPatientById(db, patientId)!;
}

/** Soft delete: rows stay for audit/sync; excluded from every query. */
export function softDeletePatient(db: Database.Database, audit: AuditService, patientId: number, actorId: number): void {
  const patient = getPatientById(db, patientId);
  if (!patient) throw Errors.notFound('Patient');
  if (patient.patient_code) {
    // Free the code for future re-issue? No — codes are never reused.
  }
  db.prepare(`UPDATE patients SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(patientId);
  audit.log({ actorId, action: 'patient.deleted', entityType: 'patient', entityId: patientId });
}

export function getPatientById(db: Database.Database, id: number): PatientRow | undefined {
  return db.prepare(`SELECT * FROM patients WHERE id = ? AND deleted_at IS NULL`).get(id) as PatientRow | undefined;
}

export function getPatientByUserId(db: Database.Database, userId: number): PatientRow | undefined {
  return db
    .prepare(`SELECT * FROM patients WHERE user_id = ? AND deleted_at IS NULL`)
    .get(userId) as PatientRow | undefined;
}

export interface PatientListParams {
  q?: string;
  status?: string;
  /** Online account state (linked = account tied to the record after the staff ID check). */
  account?: 'linked' | 'not_linked' | 'none';
  page: number;
  pageSize: number;
  sort: 'name' | 'code' | 'created';
  /** Patient-role scoping: only rows belonging to this user id (own data). */
  ownUserId?: number;
}

export function listPatients(db: Database.Database, params: PatientListParams) {
  const where: string[] = ['deleted_at IS NULL'];
  const args: unknown[] = [];
  if (params.q) {
    where.push(`(full_name LIKE ? COLLATE NOCASE OR patient_code LIKE ? OR email LIKE ? COLLATE NOCASE OR phone LIKE ?)`);
    const like = `%${params.q}%`;
    args.push(like, like, like, like);
  }
  if (params.status) {
    where.push('status = ?');
    args.push(params.status);
  }
  if (params.account === 'linked') where.push('user_id IS NOT NULL AND verified_at IS NOT NULL');
  if (params.account === 'not_linked') where.push('user_id IS NOT NULL AND verified_at IS NULL');
  if (params.account === 'none') where.push('user_id IS NULL');
  if (params.ownUserId != null) {
    where.push('user_id = ?');
    args.push(params.ownUserId);
  }
  // A unique tiebreak keeps pages stable (no row on two pages, none skipped).
  const orderBy =
    params.sort === 'name'
      ? 'full_name COLLATE NOCASE, id'
      : params.sort === 'code'
        ? 'patient_code IS NULL, patient_code, id'
        : 'created_at DESC, id DESC';
  const total = (
    db.prepare(`SELECT count(*) AS n FROM patients WHERE ${where.join(' AND ')}`).get(...args) as { n: number }
  ).n;
  const rows = db
    .prepare(
      `SELECT * FROM patients WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    )
    .all(...args, params.pageSize, (params.page - 1) * params.pageSize) as PatientRow[];
  return { rows, total, page: params.page, pageSize: params.pageSize };
}

/** Patient-role guard: only the patient's own record is readable. */
export function assertCanViewPatient(db: Database.Database, patientId: number, actor: { id: number; role: string }): PatientRow {
  const patient = getPatientById(db, patientId);
  if (!patient) throw Errors.notFound('Patient');
  if (actor.role === 'patient') {
    const own = getPatientByUserId(db, actor.id);
    if (!own || own.id !== patientId) throw new ApiError(403, 'FORBIDDEN', 'You can only view your own record');
  }
  return patient;
}

export const PATIENT_ID_PENDING_MESSAGE =
  'Your Patient ID has not been issued yet. Visit the health center so staff can verify your identity.';

/** Patient-ID gate (patient portal): true when the actor is a patient whose
 *  Patient ID has not been issued yet — screening results and reports stay
 *  hidden until identity verification at the health center. Non-patient
 *  roles → false (operator access rules are unchanged). */
export function patientIdNotIssued(db: Database.Database, actor: { id: number; role: string }): boolean {
  if (actor.role !== 'patient') return false;
  const own = db.prepare(`SELECT patient_code FROM patients WHERE user_id = ? AND deleted_at IS NULL`).get(actor.id) as
    | { patient_code: string | null }
    | undefined;
  return !own || own.patient_code == null;
}

export function ageOf(dob: string, now = new Date()): number {
  const d = new Date(dob);
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}
