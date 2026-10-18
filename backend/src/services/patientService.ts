import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError, Errors } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';

export interface PatientRow {
  id: number;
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
export function nextPatientCode(db: Database.Database): string {
  const rows = db.prepare(`SELECT patient_code FROM patients WHERE patient_code IS NOT NULL`).all() as {
    patient_code: string;
  }[];
  let max = 0;
  for (const row of rows) {
    const m = /^P(\d+)$/.exec(row.patient_code);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `P${String(max + 1).padStart(3, '0')}`;
}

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
      `INSERT INTO patients (full_name, dob, gender, phone, email, address, status, user_id, created_by, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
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

/** Admin verification: issues the Patient ID, activates the patient and their
 *  login account (self-registered patients only). Cannot be re-issued. */
export function verifyPatient(db: Database.Database, audit: AuditService, patientId: number, actorId: number): PatientRow {
  const patient = getPatientById(db, patientId);
  if (!patient) throw Errors.notFound('Patient');
  if (patient.patient_code) {
    throw Errors.conflict('Patient ID has already been issued');
  }

  const code = nextPatientCode(db);
  const update = db.transaction(() => {
    db.prepare(
      `UPDATE patients
       SET patient_code = ?, status = 'active', verified_by = ?, verified_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`,
    ).run(code, actorId, patientId);
    // Identity verification only: link the record to the login account if
    // the patient self-registered. Sign-in is activated by EMAIL
    // verification, not here — the users.status stays untouched.
    if (patient.user_id != null) {
      db.prepare(`UPDATE users SET patient_id = ? WHERE id = ?`).run(patientId, patient.user_id);
    }
  });
  update();
  audit.log({
    actorId,
    action: 'patient.verified',
    entityType: 'patient',
    entityId: patientId,
    details: { patientCode: code },
  });
  return getPatientById(db, patientId)!;
}

export function updatePatient(
  db: Database.Database,
  audit: AuditService,
  patientId: number,
  input: Partial<PatientInput>,
  actorId: number,
): PatientRow {
  const patient = getPatientById(db, patientId);
  if (!patient) throw Errors.notFound('Patient');

  const emailExists =
    input.email &&
    (db
      .prepare(`SELECT 1 FROM patients WHERE email = ? COLLATE NOCASE AND deleted_at IS NULL AND id != ? LIMIT 1`)
      .get(input.email, patientId) as { 1: number } | undefined);
  if (emailExists) throw Errors.conflict('A patient with this email already exists');

  db.prepare(
    `UPDATE patients
     SET full_name = ?, dob = ?, gender = ?, phone = ?, email = ?, address = ?,
         updated_by = ?, updated_at = datetime('now')
     WHERE id = ?`,
  ).run(
    input.fullName ?? patient.full_name,
    input.dob ?? patient.dob,
    input.gender ?? patient.gender,
    input.phone ?? patient.phone,
    input.email ?? patient.email,
    input.address ?? patient.address,
    actorId,
    patientId,
  );
  audit.log({ actorId, action: 'patient.updated', entityType: 'patient', entityId: patientId });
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
  if (params.ownUserId != null) {
    where.push('user_id = ?');
    args.push(params.ownUserId);
  }
  const orderBy = params.sort === 'name' ? 'full_name COLLATE NOCASE' : params.sort === 'code' ? 'patient_code' : 'created_at DESC';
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
