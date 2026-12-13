import type { AppointmentRow, Screening } from './types';
import { clinicWallClock } from './clinicTime';

/**
 * Appointment ↔ screening link (backend migration 023, screenings.appointment_id).
 * The two state machines stay separate: starting, finishing or releasing a
 * screening never changes the appointment's status, and Mark Completed stays
 * a staff action on the Appointments page.
 */

/** Router state carried Appointments → New Screening → Session/Result, so
 *  "Back to appointments" restores the list's day/status/search/page.
 *  From the Patient Record's Appointments card, `from` is the record
 *  ("/patients/<uuid>") and `patientFrom` the Patient List the record itself
 *  was opened from, so going back restores both. */
export interface AppointmentsReturnState {
  from?: string;
  patientFrom?: string;
}

/** Appointment status labels and badge tones (staff Appointments page + Patient Record card). */
export const APPOINTMENT_STATUS_STYLE: Record<AppointmentRow['status'], { label: string; tone: string }> = {
  pending: { label: 'Pending', tone: 'b-warn' },
  confirmed: { label: 'Confirmed', tone: 'b-on' },
  completed: { label: 'Completed', tone: 'b-ok' },
  declined: { label: 'Declined', tone: 'b-mute' },
  cancelled: { label: 'Cancelled', tone: 'b-off' },
  no_show: { label: 'No-Show', tone: 'b-alert' },
};

const PATIENT_RECORD_PATH = /^\/patients\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Router state for links that leave the Patient Record (Appointments card). */
export function patientRecordState(patientId: string, listFrom: string): AppointmentsReturnState {
  return { from: `/patients/${patientId}`, patientFrom: listFrom };
}

/** "Back to patient record" target when the page was reached from a Patient
 *  Record (null otherwise). With `patientId`, only that patient's record
 *  counts. The record gets its own Patient List return path back. */
export function patientRecordReturn(
  state: unknown,
  patientId?: string,
): { to: string; state: { from: string } | null } | null {
  const s = state as AppointmentsReturnState | null;
  const from = s?.from;
  if (typeof from !== 'string' || !PATIENT_RECORD_PATH.test(from)) return null;
  if (patientId !== undefined && from !== `/patients/${patientId}`) return null;
  const list = s?.patientFrom;
  return { to: from, state: typeof list === 'string' && /^\/patients(\?|$)/.test(list) ? { from: list } : null };
}

/** View Appointment: the Appointments page on the appointment's clinic day,
 *  narrowed to the patient (Patient ID search) with the row highlighted. */
export function viewAppointmentPath(row: Pick<AppointmentRow, 'id' | 'scheduledAt' | 'patientCode'>, tz: string): string {
  const qs = new URLSearchParams({ day: appointmentDay(row.scheduledAt, tz) });
  if (row.patientCode) qs.set('q', row.patientCode);
  qs.set('appt', String(row.id));
  return `/appointments?${qs}`;
}

/** Only a Confirmed appointment without a live screening can start one
 *  (the server enforces the same rule: appointmentService.assertScreenableAppointment). */
export function canStartScreening(row: Pick<AppointmentRow, 'status' | 'screening'>): boolean {
  return row.status === 'confirmed' && !row.screening;
}

/** Short state of the linked screening for the Appointments table. */
export function linkedScreeningLabel(status: Screening['status']): string {
  if (status === 'pending_review') return 'Results awaiting review';
  if (status === 'released') return 'Results released';
  if (status === 'cancelled') return 'Screening cancelled';
  return 'Screening in progress';
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The appointment's clinic calendar day, "YYYY-MM-DD". */
export function appointmentDay(scheduledAt: string, tz: string): string {
  const d = clinicWallClock(scheduledAt, tz);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Where "Back to appointments" goes: the list exactly as the operator left
 *  it (router state), else the appointment's own day so its row is in view. */
export function appointmentsReturnPath(state: unknown, scheduledAt: string, tz: string): string {
  const from = (state as AppointmentsReturnState | null)?.from;
  if (typeof from === 'string' && /^\/appointments(\?|$)/.test(from)) return from;
  return `/appointments?day=${appointmentDay(scheduledAt, tz)}`;
}

/** Start Screening target: the existing New Screening page with the patient
 *  preselected and the appointment carried along. Internal ids only (the
 *  patient UUID and the appointment row id, both already in staff URLs). */
export function startScreeningPath(row: Pick<AppointmentRow, 'id' | 'patientId'>): string {
  return `/screenings/new?${new URLSearchParams({ patientId: row.patientId, appointmentId: String(row.id) })}`;
}
