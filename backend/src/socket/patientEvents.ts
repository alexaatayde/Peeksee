import type Database from 'better-sqlite3-multiple-ciphers';
import { emitScreeningEvent, emitUserEvent } from './events.js';

/**
 * patient:updated fan-out: the patient's own `user:{id}` room (their phone)
 * and the `screening:{id}` rooms of their active screenings (operator tabs).
 */
export function emitPatientUpdated(db: Database.Database, patientId: number, payload: Record<string, unknown> = {}): void {
  const patient = db
    .prepare(`SELECT user_id FROM patients WHERE id = ?`)
    .get(patientId) as { user_id: number | null } | undefined;
  if (patient?.user_id) {
    emitUserEvent(patient.user_id, 'patient:updated', { patientId, ...payload });
  }
  const active = db
    .prepare(
      `SELECT id FROM screenings WHERE patient_id = ? AND status IN ('in_progress', 'captured', 'analyzed', 'pending_review')`,
    )
    .all(patientId) as { id: number }[];
  for (const row of active) {
    emitScreeningEvent(row.id, 'patient:updated', { patientId, ...payload });
  }
}
