/** Patient portal view models (docs/peeksee-ui-handoff/HANDOFF.md §6).
 *  `lib/patientApi.ts` maps the backend rows into these shapes, so the
 *  screens never depend on raw API rows or on which data is still mocked. */
import type { AppointmentStatus } from './types';

export type { AppointmentStatus };

/** Backend AI classification as the patient portal shows it. There are only
 *  two outcomes (Normal / Referral Needed). */
export type AiResult = 'normal' | 'referral_needed';

export interface HealthWorker {
  name: string;
  role: string;
}

export interface Appointment {
  id: string;
  /** Patient ID as printed (e.g. "P001"); null until the Admin issues it. */
  patientId: string | null;
  patientName: string;
  type: string;
  /** ISO timestamps. */
  start: string;
  end: string;
  /** Backend value. `declined` is shown to patients as "Not Available". */
  status: AppointmentStatus;
  healthWorker?: HealthWorker;
}

/** One screening in My Reports / Screening History. */
export interface ReportSummary {
  screeningId: number;
  patientId: string | null;
  patientName: string;
  /** ISO start/end of the screening session; end is null while it runs. */
  start: string;
  end: string | null;
  /** False until the provider_chart PDF exists ("Pending Results"). */
  ready: boolean;
}

export interface Report {
  screeningId: number;
  patientId: string | null;
  start: string;
  end: string | null;
  /** Inline PDF (preview) and attachment URL (download). */
  pdfUrl: string;
  downloadUrl: string;
  /** Server filename, e.g. P001_20260802_1030-1130_ScreeningResult_v1.pdf. */
  fileName: string;
  aiResult: AiResult;
  status: 'completed';
  /** Health worker's free-text remarks, when they wrote any. */
  remarksText: string | null;
  healthWorker?: HealthWorker;
}

export interface Patient {
  /** Clinical record id (used in API paths). */
  /** Public patient UUID (used in API URLs). */
  recordId: string;
  /** Patient ID as printed (e.g. "P001"); null while it is being issued. */
  id: string | null;
  fullName: string;
  dob: string;
  gender: string;
  age: number | null;
  contact: string | null;
  address: string | null;
}

export type SlotPeriod = 'morning' | 'afternoon';

export interface Slot {
  /** ISO timestamps. */
  start: string;
  end: string;
  available: boolean;
  period: SlotPeriod;
}

export interface Session {
  id: string;
  /** Null when the backend does not record it yet. */
  browser: string | null;
  os: string | null;
  /** ISO timestamp of the latest activity; null when the backend does not track it yet. */
  lastActive: string | null;
  /** ISO timestamp of sign-in. */
  signedInAt: string;
  current: boolean;
}

export interface SecurityPrefs {
  twoFactor: boolean;
  loginAlerts: boolean;
}
