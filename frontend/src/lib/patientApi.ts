/**
 * Patient portal service layer. Screens call only these functions and get the
 * §6 view models back (lib/patientTypes.ts). Every function calls the real API.
 */
import { api, ApiError, del, get, patch, post } from './api';
import { parseCalendarDate, parseDbDate } from './patientFormat';
import { patientResultOf } from './aiResults';
import type {
  Appointment,
  LinkCode,
  Patient,
  Report,
  ReportSummary,
  Session,
  Slot,
} from './patientTypes';
import type { AppointmentListResponse, AppointmentRow, Patient as PatientRow, Screening } from './types';
import type { AuthUser } from '../stores/auth';

/** The only report type the patient portal shows: the patient information
 *  sheet. The provider chart is a clinician document; the server refuses it
 *  to patients. */
const REPORT_TYPE = 'patient_sheet';

/** A report as the server returns it to a patient (no server paths). */
interface PatientReportInfo {
  id: number;
  report_type: 'patient_sheet';
  reference: string;
  version: number;
  generated_at: string;
  title: string;
  /** Download filename (the attachment name the PDF route sends). */
  fileName: string;
}

/** Thrown when a screening has no generated report yet. */
export const REPORT_PENDING = 'REPORT_PENDING';

function ageOf(dob: string, now = new Date()): number | null {
  if (!dob) return null;
  const d = parseCalendarDate(dob);
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}

function toPatient(row: PatientRow): Patient {
  return {
    recordId: row.id,
    id: row.patient_code,
    fullName: row.full_name,
    dob: row.dob,
    gender: row.gender,
    age: ageOf(row.dob),
    contact: row.phone,
    address: row.address,
    // Identity confirmed by staff = the account is linked to this record.
    linked: !!row.verified_at,
    linkedAt: row.verified_at,
  };
}

/** A new one-time code to show clinic staff; it replaces any earlier code.
 *  Never stored or logged on the client. */
export async function createLinkCode(): Promise<LinkCode> {
  return post<LinkCode>('/api/patients/me/link-code');
}

/* ------------------------------------------------------------- patient --- */

/** The signed-in patient's clinical record. */
export async function getPatient(): Promise<Patient> {
  const res = await get<{ patient: PatientRow }>('/api/patients/me');
  return toPatient(res.patient);
}

/* ------------------------------------------------------------- reports --- */

type ScreeningRow = Screening & { remarks?: string | null };

function hasPatientReport(reports: PatientReportInfo[]): boolean {
  return reports.some((r) => r.report_type === REPORT_TYPE);
}

/**
 * Screenings for My Reports and Dashboard → Screening History, newest first.
 * Cancelled sessions are left out. A screening is `ready` once its report PDF
 * exists; until then it is listed as "Pending Results".
 * TODO(backend): one `GET /api/patients/me/reports` call would replace the
 * per-screening report lookups below.
 */
export async function listReports(patient: Patient): Promise<ReportSummary[]> {
  // Screenings and reports stay hidden until the Patient ID is issued.
  if (!patient.id) return [];
  const { screenings } = await get<{ screenings: ScreeningRow[] }>(`/api/patients/${patient.recordId}/screenings`);
  const visible = screenings.filter((s) => s.status !== 'cancelled');
  return Promise.all(
    visible.map(async (s) => {
      let ready = false;
      if (s.status === 'released') {
        try {
          const { reports } = await get<{ reports: PatientReportInfo[] }>(`/api/screenings/${s.id}/reports`);
          ready = hasPatientReport(reports);
        } catch (err) {
          // Released, but the account is not linked in person yet
          // (ACCOUNT_NOT_LINKED): list it as pending, not as an error.
          if (!(err instanceof ApiError && err.status === 403)) throw err;
        }
      }
      return {
        screeningId: s.id,
        patientId: patient.id,
        patientName: patient.fullName,
        start: parseDbDate(s.started_at ?? s.created_at).toISOString(),
        end: s.completed_at ? parseDbDate(s.completed_at).toISOString() : null,
        ready,
      };
    }),
  );
}

/** One screening result with its report PDF. Throws ApiError(REPORT_PENDING)
 *  when the PDF has not been generated yet. */
export async function getReport(screeningId: number): Promise<{ report: Report; patient: Patient }> {
  const res = await get<{ screening: ScreeningRow; reports: PatientReportInfo[]; patient: PatientRow }>(
    `/api/screenings/${screeningId}`,
  );
  const info = res.reports.find((r) => r.report_type === REPORT_TYPE);
  if (res.screening.status !== 'released' || !info) {
    throw new ApiError(404, REPORT_PENDING, 'The results for this screening are not ready yet.');
  }
  const s = res.screening;
  const base = `/api/screenings/${s.id}/reports/${REPORT_TYPE}/pdf`;
  return {
    patient: toPatient(res.patient),
    report: {
      screeningId: s.id,
      patientId: res.patient.patient_code,
      start: parseDbDate(s.started_at ?? s.created_at).toISOString(),
      end: s.completed_at ? parseDbDate(s.completed_at).toISOString() : null,
      pdfUrl: base,
      downloadUrl: `${base}?download=1`,
      // The server sends the same name as the attachment filename.
      fileName: info.fileName,
      // The server sends the current result (superseded runs excluded); no result → null.
      aiResult: patientResultOf(s.classification),
      status: 'completed',
      remarksText: s.remarks?.trim() ? s.remarks.trim() : null,
      // TODO(backend): the screening response needs healthWorker { name, role }.
      healthWorker: undefined,
    },
  };
}

/* -------------------------------------------------------- appointments --- */
// Same table and API as the staff Appointments page (/api/appointments).

const SCREENING_TYPE = 'Cataract Eye Fundus Screening';

function toAppointment(row: AppointmentRow): Appointment {
  return {
    id: String(row.id),
    patientId: row.patientCode,
    patientName: row.patientName,
    type: SCREENING_TYPE,
    start: parseDbDate(row.scheduledAt).toISOString(),
    end: parseDbDate(row.endsAt ?? row.scheduledAt).toISOString(),
    status: row.status,
    healthWorker: row.healthWorker ?? undefined,
  };
}

/** Local calendar day as YYYY-MM-DD. */
function dayParam(day: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/** The signed-in patient's appointments, newest first. */
export async function listAppointments(_patient: Patient): Promise<Appointment[]> {
  const res = await get<AppointmentListResponse>('/api/appointments?pageSize=100');
  return res.appointments.map(toAppointment).sort((a, b) => b.start.localeCompare(a.start));
}

/** Bookable slots for one day. */
export async function listSlots(_patient: Patient, day: Date): Promise<Slot[]> {
  const res = await get<{ slots: Slot[] }>(`/api/appointments/slots?date=${dayParam(day)}`);
  return res.slots;
}

/** Books a slot; the new appointment starts as Pending. `clientUuid` makes a
 *  resent request (double click, retry) return the same booking. */
export async function createAppointment(_patient: Patient, slot: Slot, clientUuid?: string): Promise<Appointment> {
  const res = await post<{ appointment: AppointmentRow }>('/api/appointments', { start: slot.start, clientUuid });
  return toAppointment(res.appointment);
}

/** Pending and Confirmed appointments only (the server enforces the same rule). */
export async function cancelAppointment(_patient: Patient, id: string): Promise<Appointment> {
  const res = await post<{ appointment: AppointmentRow }>(`/api/appointments/${encodeURIComponent(id)}/cancel`);
  return toAppointment(res.appointment);
}

export function canCancel(appt: Appointment): boolean {
  return appt.status === 'pending' || appt.status === 'confirmed';
}

/* ------------------------------------------------------------ settings --- */

export async function updateProfile(input: { fullName: string; email: string; phone: string }): Promise<AuthUser> {
  const res = await patch<{ user: AuthUser }>('/api/settings/profile', {
    fullName: input.fullName.trim(),
    email: input.email.trim(),
    phone: input.phone.trim() || undefined,
  });
  return res.user;
}

/* Email change (audit M1): the new address must be confirmed by the link we
 * send to it; until then the account keeps its current (verified) email. */
export async function requestEmailChange(email: string): Promise<AuthUser> {
  const res = await post<{ user: AuthUser }>('/api/settings/email-change', { email: email.trim() });
  return res.user;
}

export async function resendEmailChange(): Promise<void> {
  await post('/api/settings/email-change/resend');
}

export async function cancelEmailChange(): Promise<AuthUser> {
  const res = await api<{ user: AuthUser }>('/api/settings/email-change', { method: 'DELETE' });
  return res.user;
}

export async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
  await patch('/api/settings/password', { oldPassword, newPassword });
}

/**
 * Settings → Devices (audit M2). The backend decides which sessions are live
 * (not revoked, not expired) and lists this device first.
 */
export async function listSessions(): Promise<Session[]> {
  const res = await get<{ sessions: Session[] }>('/api/settings/sessions');
  return res.sessions;
}

/** Sign out one of this account's other devices. */
export async function revokeSession(id: number): Promise<void> {
  await del(`/api/settings/sessions/${id}`);
}

/** Sign out every other device on this account. */
export async function revokeOtherSessions(): Promise<void> {
  await post('/api/settings/sessions/revoke');
}
