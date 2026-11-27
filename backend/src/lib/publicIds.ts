import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError } from './ApiError.js';

/**
 * Patient identity across systems: the patient's UUID is the ONLY identifier
 * that leaves this server (API responses, URLs, sync, the online portal).
 * The integer `patients.id` is an internal row key for joins and never
 * appears outside. Every route translates at the edge:
 *   - inbound: patientIdFromPublic(uuid) → internal id (400/404 otherwise);
 *   - outbound: publicPatient(row) / patientUuidOf(id) → uuid.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Inbound: public patient UUID → internal row id. Integers are refused. */
export function patientIdFromPublic(db: Database.Database, value: unknown): number {
  if (!isUuid(value)) {
    throw new ApiError(400, 'VALIDATION', 'Patients are identified by their UUID');
  }
  const row = db.prepare(`SELECT id FROM patients WHERE uuid = ?`).get(value) as { id: number } | undefined;
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Patient not found');
  return row.id;
}

/** Outbound: internal row id → public UUID (null stays null). */
export function patientUuidOf(db: Database.Database, id: number | null | undefined): string | null {
  if (id == null) return null;
  const row = db.prepare(`SELECT uuid FROM patients WHERE id = ?`).get(id) as { uuid: string } | undefined;
  return row?.uuid ?? null;
}

/** Outbound patient row: `id` is the UUID; the integer key is dropped. */
export function publicPatient<T extends { id: number; uuid?: string | null }>(row: T): Omit<T, 'id' | 'uuid'> & { id: string } {
  const { id: _internal, uuid, ...rest } = row;
  void _internal;
  return { ...rest, id: uuid as string };
}

/** Outbound row carrying a patient foreign key (`patient_id`): swap it for the UUID. */
export function withPatientUuid<T extends { patient_id: number }>(
  db: Database.Database,
  row: T,
): Omit<T, 'patient_id'> & { patient_id: string | null } {
  return { ...row, patient_id: patientUuidOf(db, row.patient_id) };
}
