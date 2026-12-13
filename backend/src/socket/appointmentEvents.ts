import type Database from 'better-sqlite3-multiple-ciphers';
import { emitClinicalEvent, emitStaffEvent, emitUserEvent } from './events.js';

/**
 * appointment:update fan-out: all operators (staff room) and the patient's
 * own `user:{id}` room. Clients re-fetch through REST; the payload carries
 * ids and status only.
 */
export function emitAppointmentUpdate(
  db: Database.Database,
  appointment: { id: number; patient_id: number; status: string },
  action: 'booked' | 'cancelled' | 'updated' | 'rescheduled',
): void {
  const patient = db.prepare(`SELECT user_id, uuid FROM patients WHERE id = ?`).get(appointment.patient_id) as
    | { user_id: number | null; uuid: string }
    | undefined;
  const payload = {
    appointmentId: appointment.id,
    patientId: patient?.uuid ?? null,
    status: appointment.status,
    action,
  };
  emitStaffEvent('appointment:update', payload);
  if (patient?.user_id) emitUserEvent(patient.user_id, 'appointment:update', payload);
}

/**
 * A screening started from an appointment began or changed state (finished,
 * cancelled, released): the staff Appointments page re-fetches so its
 * "screening" indicator stays current. Clinical room only (P3): a Secretary
 * gets no screening progress, and the patient's portal has nothing to
 * refresh (the appointment itself did not change).
 * Walk-in screenings (no appointment) emit nothing.
 */
export function emitAppointmentScreening(db: Database.Database, screeningId: number): void {
  const row = db
    .prepare(
      `SELECT a.id, a.status, p.uuid FROM screenings s
       JOIN appointments a ON a.id = s.appointment_id
       JOIN patients p ON p.id = a.patient_id
       WHERE s.id = ?`,
    )
    .get(screeningId) as { id: number; status: string; uuid: string } | undefined;
  if (!row) return;
  emitClinicalEvent('appointment:update', {
    appointmentId: row.id,
    patientId: row.uuid,
    status: row.status,
    action: 'screening',
  });
}
