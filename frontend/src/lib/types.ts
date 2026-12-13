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
  /** Record version (migration 022): bumped on every update; offline edits are checked against it. */
  version?: number;
}

/** In-person account link (staff view, GET /api/patients/:id `account`). */
/** Secretary view of a walk-in's account invitation (P6). Never carries the token. */
export interface InvitationStatus {
  account: 'none' | 'awaiting_activation' | 'unverified' | 'active' | 'disabled';
  email: string | null;
  invitation: { state: 'none' | 'active' | 'expired' | 'used' | 'revoked'; issuedAt: string | null; expiresAt: string | null; usedAt: string | null };
  delivery: { status: 'queued' | 'sent' | 'failed' | 'expired' | 'cancelled'; attempts: number; updatedAt: string; message: string } | null;
  canSend: boolean;
  canRevoke: boolean;
}

/** A record that may be the same person as a new registration (P6). */
export interface DuplicateCandidate {
  id: string;
  patient_code: string | null;
  full_name: string;
  dob: string;
  reason: 'name_and_dob' | 'phone_and_dob';
  account: 'none' | 'linked' | 'not_linked';
}

export interface PatientAccount {
  /** Staff confirmed the patient's identity and linked the account to this record. */
  linked: boolean;
  /** Email of the online account tied to this record, or null when there is none. */
  email: string | null;
  identityConfirmedAt: string | null;
  confirmedBy: number | null;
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

/** A clinic Patient List row (GET /api/patients): list fields only; `id` is the UUID. */
export interface PatientListItem {
  id: PatientUuid;
  patient_code: string | null;
  full_name: string;
  dob: string;
  gender: string;
  status: Patient['status'];
  /** Online account: linked after the staff ID check / registered online but not linked / none. */
  account: 'linked' | 'not_linked' | 'none';
  created_at: string;
  updated_at: string;
}

export interface PatientListResponse {
  patients: PatientListItem[];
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
  /** The appointment this screening was started from; null/absent = walk-in. */
  appointment_id?: number | null;
  /** Patient record history only: that appointment's start (ISO UTC). */
  appointment_scheduled_at?: string | null;
}

/** Staff: the appointment a screening belongs to (GET /api/screenings/:id). */
export interface ScreeningAppointment {
  id: number;
  scheduledAt: string;
  endsAt: string | null;
  status: AppointmentStatus;
}

export interface ScreeningImage {
  id: number;
  screening_id: number;
  eye: 'od' | 'os';
  image_path: string;
  shot_index: number;
  capture_group: string | null;
  /** Where the image came from (migrations 013, 025); null = not recorded. Only 'raspberrypi' is clinical;
   *  'pi-camera-only' is the real camera without illumination (Development / Not for clinical use). */
  capture_source?: 'raspberrypi' | 'pi-camera-only' | 'mock' | 'webcam' | 'test-image' | null;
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
  /** The server's pick for this eye (lib/aiResults.ts); false = superseded run kept for the record. */
  current: boolean;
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
  /** Why these results are not a validated clinical screening (simulated AI,
   *  development capture). Empty = real IMX219 captures + real model. */
  nonClinical?: string[];
  screening: Screening;
  images: ScreeningImage[];
  aiResults: AiResult[];
  reports: ReportInfo[];
  patient: Patient;
  /** ISO time the first capture began; null until then (starts the 150 s timer). */
  firstCaptureAt?: string | null;
  /** Staff only: whether Release is available (same check as POST /release). */
  releaseEligibility?: ReleaseEligibility;
  /** Staff only: the appointment it was started from (null = walk-in). */
  appointment?: ScreeningAppointment | null;
}

/** Release needs a current AI result for every screened eye (backend services/currentResults.ts). */
export interface ReleaseEligibility {
  eligible: boolean;
  /** NOT_CLINICAL_RESULT: camera-only development captures are never releasable. */
  code: 'RELEASE_NOT_ELIGIBLE' | 'NOT_CLINICAL_RESULT' | null;
  /** Why Release is unavailable (shown as-is); null when eligible. */
  message: string | null;
  eyes: { eye: 'od' | 'os'; resultId: number | null; issue: 'not_captured' | 'not_analyzed' | 'superseded' | null }[];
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

/** Screening fields are sent only to accounts with dashboard.clinical
 *  (`clinical: true`); a Secretary gets the patient numbers only. */
export interface DashboardStats {
  clinical?: boolean;
  totalPatients: number;
  activeSessions?: number;
  screeningsToday?: number;
  completedToday?: number;
  ageDistribution: { label: string; male: number; female: number }[];
  monthly: Record<string, { male: number; female: number }>;
  trends: { patients: { current: number; previous: number } } & Partial<
    Record<'sessions' | 'completed', { current: number; previous: number }>
  >;
  recentScreenings?: DashboardScreening[];
  /** Screening counts keyed by clinic calendar date (YYYY-MM-DD, CLINIC_TIMEZONE). */
  screeningDays?: Record<string, number>;
  /** The clinic's current calendar date (YYYY-MM-DD) and its IANA zone (audit M4). */
  clinicToday?: string;
  timeZone?: string;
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
  /** Present on GET /api/users rows. */
  facilityName?: string | null;
  lastLoginAt: string | null;
  mustChangePassword?: boolean;
  /** Present on GET /api/users rows. */
  createdAt?: string;
  /** Disabled because the access request was rejected (Approve, not Reactivate). */
  rejected?: boolean;
  /** Patient accounts only: the linked profile's display Patient ID. */
  patientCode?: string | null;
  /** Patient accounts only. */
  emailVerified?: boolean;
  /** Health Worker clinic role; null = not assigned. */
  subrole?: string | null;
  /** Display only. */
  professionalTitle?: string | null;
  /** Health Worker rows: when the clinic role was last set. */
  subroleAssignedAt?: string | null;
}

/** GET /api/users/:id/deletion-check */
export interface DeletionCheck {
  deletable: boolean;
  reason: string | null;
  dependencies: { label: string; count: number }[];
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
  /** `open` / `review`: Screening Sessions filters (P4). */
  counts: { all: number; released: number; pending: number; open?: number; review?: number };
}

export type AppointmentStatus = 'pending' | 'confirmed' | 'completed' | 'declined' | 'cancelled' | 'no_show';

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
  /** Staff member who confirmed/declined/completed it. */
  healthWorker: { name: string; role: string } | null;
  /** Staff only: the live screening started from this appointment (null = none). */
  screening?: { id: number; status: Screening['status'] } | null;
  createdAt: string;
  updatedAt: string;
}

export interface AppointmentListResponse {
  appointments: AppointmentRow[];
  total: number;
  page: number;
  pageSize: number;
  /** The clinic day the list is filtered to ("YYYY-MM-DD"), null for every day. */
  date?: string | null;
  /** The clinic's current calendar day in CLINIC_TIMEZONE ("YYYY-MM-DD"). */
  clinicToday?: string;
  timeZone?: string;
}

/** GET /api/system/overview (SuperAdmin Dashboard). */
export interface SystemOverview {
  /** From system_settings.unit_name, else the first facility. */
  unitName: string | null;
  kpis: {
    activeUsers: number;
    admins: number;
    healthWorkers: number;
    inactiveUsers: number;
    screeningsToday: number;
    eyesCapturedToday: number;
    pendingReview: number;
    activeSessions: number;
    sessionPortals: number;
  };
  health: {
    api: 'online';
    sidecar: { mode: string; status: 'mock' | 'online' | 'offline' };
    database: { encrypted: boolean };
    camera: { mode: string; status: string };
    printer: {
      mode: string;
      available: boolean;
      lastJob: { status: string; created_at: string } | null;
      /** Device screen → Print test page. */
      lastTest?: { ok: boolean; at: string } | null;
    };
  };
  storage: { filesBytes: number; databaseBytes: number; diskTotalBytes: number | null };
  lastBackupAt: string | null;
  recentActivity: {
    id: number;
    actor: string;
    actorRole: string | null;
    action: string;
    summary: string;
    createdAt: string;
  }[];
}

/** POST /api/users/:id/reset-password — shown once, never stored client-side. */
export interface ResetPasswordResponse {
  tempPassword: string;
  expiresAt: string;
}

/** GET /api/facilities as a SuperAdmin (Facilities screen). */
export interface AdminFacility {
  id: number;
  code: string;
  name: string;
  type: 'rhu' | 'bhs';
  address: string | null;
  phone: string | null;
  status: 'active' | 'inactive';
  /** Staff accounts assigned to the facility. */
  users: number;
  activeUsers: number;
  /** Patients registered by the facility's staff. */
  patients: number;
}

/** GET /api/admin/sessions (Sessions screen). */
export interface AdminSession {
  id: number;
  user: { id: number; fullName: string; role: string };
  portal: 'admin' | 'healthworker' | 'patient' | null;
  device: string;
  ip: string | null;
  signedInAt: string;
  lastSeenAt: string | null;
  current: boolean;
}

/** GET /api/audit-logs row (the fields the SuperAdmin Activity Logs table uses). */
export interface AuditLogEntry {
  id: number;
  action: string;
  label: string;
  text: { action: string; target: string | null };
  actor: string;
  actorRole: string | null;
  createdAt: string;
}

export interface AuditLogResponse {
  logs: AuditLogEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ImagePayload {
  b64: string;
  mime: string;
  width: number;
  height: number;
}

/** GET /api/system/ai (AI Model screen). Model facts come from the sidecar. */
export interface SystemAi {
  mode: 'mock' | 'onnx';
  modeSource: 'setting' | 'env';
  envMode: 'mock' | 'onnx';
  sidecar: { reachable: boolean; error: string | null; url: string };
  model: {
    loaded: boolean;
    version?: string;
    path?: string;
    fileName?: string | null;
    inputLayout?: string;
    outputs?: number | null;
    outputType?: string;
    gradCam?: boolean;
    error?: string;
  } | null;
  installed: {
    versionLabel: string;
    notes: string | null;
    sha256: string;
    sizeBytes: number;
    modelVersion: string;
    uploadedAt: string;
    uploadedBy: string;
  } | null;
  lastTest: AiTestSummary | null;
  maxUploadBytes: number;
}

export interface AiTestSummary {
  provider: 'mock' | 'onnx';
  classification: 'normal' | 'referral' | 'inconclusive';
  confidence: number;
  inferenceTimeMs: number;
  modelVersion: string;
  gradCam: boolean;
  at: string;
}

export interface AiTestResult extends AiTestSummary {
  preprocessTimeMs: number;
  sample: ImagePayload;
  processedImage: ImagePayload | null;
  gradCamImage: ImagePayload | null;
}

export type ServiceState = 'active' | 'inactive' | 'failed' | 'activating' | 'unavailable';

/** GET /api/system/device (Device & Hardware screen). */
export interface DeviceStatus {
  busy: boolean;
  camera: { mode: 'mock' | 'raspberrypi' | 'pi-camera-only'; status: string; details?: string };
  leds: {
    provider: 'mock' | 'raspberrypi';
    mode: 'off' | 'ir' | 'white';
    levels: { ir: number; white: number };
    available: boolean;
    details?: string;
    defaults: { ir: number; white: number } | null;
  };
  printer: {
    mode: 'mock' | 'cups';
    available: boolean;
    details?: string;
    printers: string[];
    listError: string | null;
    defaultPrinter: string | null;
    jobsToday: number;
    failedToday: number;
    lastTest: { ok: boolean; provider: 'mock' | 'cups'; printer: string | null; jobId: string | null; error: string | null; at: string } | null;
  };
  pi: {
    board: string | null;
    cpuTemperatureC: number | null;
    services: { backend: ServiceState; sidecar: ServiceState };
    kiosk: 'active' | 'not_detected';
    checklist: { key: string; label: string; done: boolean }[];
  };
}

/** GET /api/system/consent (Consent Notice screen). */
export interface ConsentAdmin {
  current: {
    seq: number;
    label: string;
    version: string;
    care: { title: string | null; body: string | null };
    research: { title: string | null; body: string | null };
    publishedAt: string;
  };
  nextLabel: string;
  versions: {
    seq: number;
    label: string;
    version: string;
    publishedAt: string;
    publishedBy: string | null;
    textStored: boolean;
    agreed: { care: number; research: number };
    current: boolean;
  }[];
  draft: { care: { title: string; body: string }; research: { title: string; body: string }; savedAt: string; savedBy: string } | null;
}

/** GET /api/system/smtp — never carries the password. */
export interface SmtpAdmin {
  source: 'settings' | 'env' | 'none';
  configured: boolean;
  host: string | null;
  port: number | null;
  secure: boolean;
  user: string | null;
  from: string | null;
  passwordSet: boolean;
  appBaseUrl: string | null;
  savedAt: string | null;
  savedBy: string | null;
  lastCheck: { ok: boolean; at: string; stage: string | null; hint: string | null } | null;
  queue: { queued: number; failed: number; sentToday: number };
}

export interface OutboxEmail {
  id: number;
  to: string;
  type: string;
  status: 'sent' | 'queued' | 'failed' | 'expired' | 'cancelled';
  tries: number;
  queuedAt: string;
  sentAt: string | null;
  reason: string | null;
  canRetry: boolean;
}

export interface BackupCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface BackupSummary {
  id: string;
  type: 'manual' | 'automatic' | 'pre-restore';
  createdAt: string;
  createdBy: string | null;
  contents: { database: true; images: boolean; reports: boolean };
  totalBytes: number;
  fileCount: number;
  latestMigration: string | null;
  rowCounts: Record<string, number>;
  verification: { ok: boolean; at: string; checks: BackupCheck[] };
}

/** GET /api/system/backups. */
export interface BackupOverview {
  backups: BackupSummary[];
  schedule: { enabled: boolean; time: string; keep: 7 | 14 | 30 };
  lastAutoError: { at: string; message: string } | null;
  freeBytes: number | null;
  busy: string | null;
  restorePending: boolean;
  lastRestore: { ok: boolean; backupId: string; at: string; requestedBy: string; rollbackDir: string | null; error: string | null } | null;
  screeningInProgress: boolean;
}

export interface PortalSettings {
  sessionTimeoutMinutes: 30 | 60 | 480;
  minPasswordLength: 8 | 10 | 12;
  loginLockoutAttempts: 0 | 5 | 10;
  patientSignup: boolean;
  captureTimerSeconds: 150 | 180;
  captureShots: 1 | 3;
  autoPrintAfterRelease: boolean;
}

/** GET /api/system/settings. */
export interface SystemSettingsResponse {
  settings: PortalSettings;
  branding: { name: string | null; address: string | null; logo: { mime: 'image/png' | 'image/jpeg'; b64: string } | null };
  lockoutWindowMinutes: number;
  environment: {
    nodeEnv: string;
    unitCode: string | null;
    hardwareMode: string;
    gpioMode: string;
    printerMode: string;
    consentRequired: boolean;
    cookieSecure: boolean;
    emailVerificationTtlMinutes: number;
  };
}

/** `GET /api/dashboard/summary` (P4): one section per dashboard capability.
 *  A section the caller may not see is absent. Front-desk rows never carry
 *  a linked screening. */
export interface FrontDeskSummary {
  counts: { today: number; pendingRequests: number; confirmedUpcoming: number; registeredThisWeek: number };
  pendingRequests: AppointmentRow[];
  today: AppointmentRow[];
  upcomingConfirmed: AppointmentRow[];
  recentPatients: { id: PatientUuid; patientCode: string | null; patientName: string; createdAt: string }[];
}

export interface ClinicalSummary {
  counts: { todayConfirmed: number; awaitingScreening: number; sessionsOpen: number; awaitingReview: number; finishedToday: number };
  todayConfirmed: AppointmentRow[];
  openSessions: {
    id: number;
    status: Screening['status'];
    createdAt: string;
    startedAt: string | null;
    patientId: PatientUuid;
    patientCode: string | null;
    patientName: string;
  }[];
}

export interface DashboardSummary {
  clinicToday: string;
  timeZone: string;
  frontDesk?: FrontDeskSummary;
  clinical?: ClinicalSummary;
}
