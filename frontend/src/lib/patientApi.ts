/**
 * Patient portal service layer. Screens call only these functions and get the
 * §6 view models back (lib/patientTypes.ts). Real endpoints are used where they
 * exist; the rest come from lib/patientMocks.ts until the backend has them.
 */
import { ApiError, get, patch } from './api';
import { parseCalendarDate, parseDbDate } from './patientFormat';
import {
  mockCancelAppointment,
  mockCreateAppointment,
  mockGetSecurityPrefs,
  mockListAppointments,
  mockListSlots,
  mockUpdateSecurityPrefs,
} from './patientMocks';
import type {
  Appointment,
  Patient,
  Report,
  ReportSummary,
  SecurityPrefs,
  Session,
  Slot,
} from './patientTypes';
import type { Patient as PatientRow, ReportInfo, Screening } from './types';
import type { AuthUser } from '../stores/auth';

/** The only report type the patient portal shows (provider chart). */
const REPORT_TYPE = 'provider_chart';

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
  };
}

/* ------------------------------------------------------------- patient --- */

/** The signed-in patient's clinical record. */
export async function getPatient(): Promise<Patient> {
  const res = await get<{ patient: PatientRow }>('/api/patients/me');
  return toPatient(res.patient);
}

/* ------------------------------------------------------------- reports --- */

type ScreeningRow = Screening & { remarks?: string | null };

function hasPatientReport(reports: ReportInfo[]): boolean {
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
          const { reports } = await get<{ reports: ReportInfo[] }>(`/api/screenings/${s.id}/reports`);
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
  const res = await get<{ screening: ScreeningRow; reports: ReportInfo[]; patient: PatientRow }>(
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
      fileName: info.pdf_path.split(/[\\/]/).pop() ?? '',
      // Only two outcomes: anything that is not Normal needs a referral.
      aiResult: s.classification === 'normal' ? 'normal' : 'referral_needed',
      status: 'completed',
      remarksText: s.remarks?.trim() ? s.remarks.trim() : null,
      // TODO(backend): the screening response needs healthWorker { name, role }.
      healthWorker: undefined,
    },
  };
}

/* -------------------------------------------------------- appointments --- */
// MOCK until the backend has /api/appointments (see lib/patientMocks.ts).

export function listAppointments(patient: Patient): Promise<Appointment[]> {
  return mockListAppointments(patient);
}

/** Bookable slots for one day. */
export function listSlots(patient: Patient, day: Date): Promise<Slot[]> {
  return mockListSlots(patient, day);
}

/** Books a slot; the new appointment starts as Pending. */
export function createAppointment(patient: Patient, slot: Slot): Promise<Appointment> {
  return mockCreateAppointment(patient, slot);
}

/** Pending and Confirmed appointments only. */
export function cancelAppointment(patient: Patient, id: string): Promise<Appointment> {
  return mockCancelAppointment(patient, id);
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

export async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
  await patch('/api/settings/password', { oldPassword, newPassword });
}

// MOCK until the backend stores these preferences.
export function getSecurityPrefs(): Promise<SecurityPrefs> {
  return mockGetSecurityPrefs();
}

export function updateSecurityPrefs(next: Partial<SecurityPrefs>): Promise<SecurityPrefs> {
  return mockUpdateSecurityPrefs(next);
}

/** Browser and OS from a user-agent string. */
export function describeUserAgent(ua: string): { browser: string | null; os: string | null } {
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : null;
  return { browser, os };
}

/**
 * Active sessions from GET /api/settings/sessions.
 * TODO(backend): sessions need user_agent and last_seen_at so other devices
 * can show browser/OS and last activity. Until then only this device has them
 * (read from this browser).
 */
export async function listSessions(): Promise<Session[]> {
  const res = await get<{ sessions: { id: string; createdAt: string; current: boolean }[] }>('/api/settings/sessions');
  const here = describeUserAgent(typeof navigator === 'undefined' ? '' : navigator.userAgent);
  const sessions = res.sessions.map((s) => ({
    id: s.id,
    browser: s.current ? here.browser : null,
    os: s.current ? here.os : null,
    lastActive: s.current ? new Date().toISOString() : null,
    signedInAt: parseDbDate(s.createdAt).toISOString(),
    current: s.current,
  }));
  // This device first.
  return sessions.sort((a, b) => Number(b.current) - Number(a.current));
}
