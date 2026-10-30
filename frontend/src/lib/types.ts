/** A patient's public identity (UUID). The server's integer key never reaches the client. */
export type PatientUuid = string;

export interface Patient {
  id: PatientUuid;
  patient_code: string | null;
  user_id: number | null;
  full_name: string;
  dob: string;
  gender: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  status: 'pending' | 'verified' | 'active' | 'archived';
  verified_by: number | null;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Email verification state of the patient's linked login account, from
 *  GET /api/patients/:id. null = no linked account (operator-created record). */
export interface EmailVerification {
  linked: boolean;
  verified: boolean;
  verifiedAt: string | null;
}

/** Honest delivery outcome for a verification email (from sign-up/resend).
 *  'sent' = the SMTP server accepted the message; 'queued' = this attempt
 *  failed, the outbox will retry; 'unavailable' = no SMTP configured. */
export type EmailDelivery = 'sent' | 'queued' | 'unavailable';

export interface PatientListResponse {
  patients: Patient[];
  total: number;
  page: number;
  pageSize: number;
}

export interface Screening {
  id: number;
  screening_code: string;
  patient_id: PatientUuid;
  operator_id: number;
  laterality: 'od' | 'os' | 'unspecified';
  // Finished sessions wait in pending_review until staff release the results.
  status: 'in_progress' | 'captured' | 'analyzed' | 'pending_review' | 'released' | 'cancelled';
  classification: 'normal' | 'referral' | 'inconclusive' | null;
  confidence: number | null;
  timings: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface ScreeningImage {
  id: number;
  screening_id: number;
  eye: 'od' | 'os';
  image_path: string;
  shot_index: number;
  capture_group: string | null;
  captured_at: string;
}

export type Classification = 'normal' | 'referral' | 'inconclusive';

export interface AiResult {
  id: number;
  screening_id: number;
  eye: 'od' | 'os';
  classification: Classification;
  confidence: number;
  inference_time_ms: number;
  model_version: string;
  provider: 'mock' | 'onnx';
  preprocess_time_ms: number | null;
  grad_cam_path: string | null;
  processed_image_path: string | null;
  seed: string | null;
  created_at: string;
}

export interface ReportInfo {
  id: number;
  screening_id: number;
  report_type: 'provider_chart' | 'patient_sheet';
  reference: string;
  version: number;
  pdf_path: string;
  generated_by: number | null;
  generated_at: string;
  title?: string;
  lastPrint?: { status: 'queued' | 'printed' | 'failed'; job_ref: string | null; created_at: string } | null;
}

export interface ScreeningDetail {
  screening: Screening;
  images: ScreeningImage[];
  aiResults: AiResult[];
  reports: ReportInfo[];
  patient: Patient;
  /** ISO time the first capture began; null until then (starts the 150 s timer). */
  firstCaptureAt?: string | null;
}

export interface TimingsInfo {
  timings: Record<string, number>;
  elapsedMs: number;
  budgetMs: number;
  totalMs: number | null;
}

export interface PrintQueueResponse {
  printer: { mode: 'mock' | 'cups'; available: boolean; details?: string; jobsQueued: number };
  jobs: {
    id: number;
    status: 'queued' | 'printed' | 'failed';
    printer: string;
    job_ref: string | null;
    error: string | null;
    reference: string;
    report_type: 'provider_chart' | 'patient_sheet';
    screening_id: number;
    created_at: string;
    completed_at: string | null;
  }[];
}

/** Screening room events (Socket.IO). Every payload carries a unique eventId
 *  so duplicate deliveries (reconnects, room fan-out) can be dropped. */
export interface ScreeningEvent {
  eventId: string;
  screeningId: number;
  at: string;
}

export interface ScreeningCaptureEvent extends ScreeningEvent {
  eye: 'od' | 'os';
  shot: number;
  of: number;
}
export interface ScreeningProcessingEvent extends ScreeningEvent {
  eye: 'od' | 'os';
  stage: 'preprocessing' | 'inference';
}
export interface ScreeningResultEvent extends ScreeningEvent {
  eye: 'od' | 'os';
  classification: Classification;
  confidence: number;
  hasHeatmap: boolean;
  modelVersion: string;
  provider: 'mock' | 'onnx';
}
export interface ScreeningFailedEvent extends ScreeningEvent {
  eye?: 'od' | 'os';
  stage?: 'capture' | 'analysis';
  code?: string;
  message?: string;
}
export interface ScreeningStaleEvent extends ScreeningEvent {
  reason: 'cancelled' | 'not_found';
}

export interface GpioStatus {
  provider: 'mock' | 'raspberrypi';
  mode: 'off' | 'ir' | 'white';
  intensity: number;
  available: boolean;
  details?: string;
}

export interface DashboardStats {
  totalPatients: number;
  activeSessions: number;
  screeningsToday: number;
  completedToday: number;
  ageDistribution: { label: string; male: number; female: number }[];
  monthly: Record<string, { male: number; female: number }>;
  trends: Record<'patients' | 'sessions' | 'completed', { current: number; previous: number }>;
  recentScreenings: DashboardScreening[];
  /** Screening counts keyed by local date (YYYY-MM-DD). */
  screeningDays: Record<string, number>;
  appointments: { total: number; note: string };
}

export interface DashboardScreening {
  id: number;
  status: string;
  laterality: string;
  createdAt: string;
  completedAt: string | null;
  patientId: PatientUuid;
  patientCode: string | null;
  patientName: string;
}

export interface ManagedUser {
  id: number;
  email: string;
  fullName: string;
  phone: string | null;
  role: string;
  status: 'pending' | 'active' | 'disabled';
  facilityCode: string | null;
  lastLoginAt: string | null;
}

export interface UserListResponse {
  users: ManagedUser[];
  total: number;
  page: number;
  pageSize: number;
}

export function ageOf(dob: string): number {
  const d = new Date(dob);
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}

/** Patient Reports index row (GET /api/screenings). */
export interface ReportListRow extends DashboardScreening {
  classification: string | null;
  startedAt: string | null;
}

export interface ReportListResponse {
  screenings: ReportListRow[];
  total: number;
  page: number;
  pageSize: number;
  counts: { all: number; released: number; pending: number };
}

export type AppointmentStatus = 'pending' | 'confirmed' | 'completed' | 'declined' | 'cancelled';

/** Row of `GET /api/appointments` (docs/architecture.md §4). */
export interface AppointmentRow {
  id: number;
  patientId: PatientUuid;
  patientCode: string | null;
  patientName: string;
  scheduledAt: string;
  endsAt: string | null;
  status: AppointmentStatus;
  notes: string | null;
}

export interface AppointmentListResponse {
  appointments: AppointmentRow[];
  total: number;
  page: number;
  pageSize: number;
}
