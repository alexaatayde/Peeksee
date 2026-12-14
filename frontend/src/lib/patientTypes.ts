/** Patient portal view models (docs/peeksee-ui-handoff/HANDOFF.md §6).
 *  `lib/patientApi.ts` maps the backend rows into these shapes, so the
 *  screens never depend on raw API rows or on which data is still mocked. */
import type { AppointmentStatus } from './types';

export type { AppointmentStatus };

/** Backend AI classification as the patient portal shows it (lib/aiResults.ts
 *  patientResultOf): Normal, Referral Needed, or Inconclusive (repeat
 *  screening — the same wording as the PDF). */
export type AiResult = 'normal' | 'referral_needed' | 'inconclusive';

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
  /** False until the patient information sheet exists ("Pending Results"). */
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
  /** Server filename, e.g. P001_20260802_1030-1130_PatientInfo_v1.pdf. */
  fileName: string;
  /** null when the screening has no current AI result (nothing to show). */
  aiResult: AiResult | null;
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
  /** Staff have linked this account to the record after an ID check (released results become visible). */
  linked: boolean;
  /** When staff confirmed the link (server time), or null. */
  linkedAt: string | null;
}

/** A one-time account-link code (POST /api/patients/me/link-code). Held in memory only. */
export interface LinkCode {
  code: string;
  /** ISO timestamp. */
  expiresAt: string;
  ttlMinutes: number;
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
  /** Server row id (never the token or its jti). */
  id: number;
  /** Null when the stored User-Agent is missing or unrecognised. */
  browser: string | null;
  os: string | null;
  /** ISO timestamp of sign-in. */
  signedInAt: string;
  /** ISO timestamp of the latest request (recorded at most once a minute); the sign-in time until then. */
  lastActiveAt: string;
  /** ISO timestamp after which the session can no longer be used. */
  expiresAt: string;
  current: boolean;
}
