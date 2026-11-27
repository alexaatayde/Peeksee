import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError, Errors } from '../lib/ApiError.js';
import { patientIdNotIssued, PATIENT_ID_PENDING_MESSAGE } from './patientService.js';
import { assertAccountLinked, isAccountLinked } from './accountLinking.js';

/**
 * Result release (migration 009). A finished screening is 'pending_review'
 * until staff release it; only then may the patient see its results and
 * PDFs. Every patient-reachable read goes through the helpers below, so the
 * rule is enforced on the server, not by the portal UI.
 */

/** Session over (no more capture/analysis): awaiting review, released or cancelled. */
export const ENDED_STATUSES = ['pending_review', 'released', 'cancelled'] as const;
/** Session finished with results (counted as "completed screenings" on the dashboard). */
export const FINISHED_STATUSES = ['pending_review', 'released'] as const;

export const RESULTS_NOT_RELEASED_MESSAGE = 'These results have not been released yet.';

interface Viewer {
  id: number;
  role: string;
}

interface ScreeningLike {
  patient_id: number;
  status: string;
}

/**
 * Patient role only: own screening, Patient ID assigned, account linked in
 * person by staff (identity confirmed), results released.
 * Operators pass through unchanged.
 */
export function assertPatientMaySeeResults(db: Database.Database, screening: ScreeningLike, viewer: Viewer): void {
  if (viewer.role !== 'patient') return;
  const own = db.prepare(`SELECT 1 FROM patients WHERE id = ? AND user_id = ?`).get(screening.patient_id, viewer.id);
  if (!own) throw Errors.forbidden('You can only view your own screenings');
  if (patientIdNotIssued(db, viewer)) {
    throw new ApiError(403, 'PATIENT_ID_PENDING', PATIENT_ID_PENDING_MESSAGE);
  }
  assertAccountLinked(db, viewer);
  if (screening.status !== 'released') {
    throw new ApiError(403, 'RESULTS_NOT_RELEASED', RESULTS_NOT_RELEASED_MESSAGE);
  }
}

/**
 * Screening rows as a patient may see them in lists: unreleased screenings
 * stay listed (the portal shows them as "Pending Results") but carry no
 * result fields; an account not yet linked in person sees no results at
 * all. Operators get the rows unchanged.
 */
export function screeningsForViewer<T extends { status: string }>(db: Database.Database, rows: T[], viewer: Viewer): T[] {
  if (viewer.role !== 'patient') return rows;
  const linked = isAccountLinked(db, viewer);
  return rows.map((row) =>
    linked && row.status === 'released'
      ? row
      : { ...row, classification: null, confidence: null, findings_json: null, remarks: null, report_pdf_path: null },
  );
}

export const RELEASE_BEFORE_DISTRIBUTING_MESSAGE =
  'Release the results before printing or downloading this report — it shows the AI result.';

/**
 * Printing or downloading (exporting) a report hands the AI result out of
 * the review step, so it is refused until the screening is released —
 * unless the report carries no AI result (no ai_results for the screening;
 * a report shows only its own screening's results, see reportService).
 * Staff can still PREVIEW the PDF in the browser to review it.
 */
export function assertMayDistributeReport(db: Database.Database, screening: { id: number; status: string }): void {
  if (screening.status === 'released') return;
  const hasResult = db.prepare(`SELECT 1 FROM ai_results WHERE screening_id = ? LIMIT 1`).get(screening.id);
  if (hasResult) throw new ApiError(409, 'RESULTS_NOT_RELEASED', RELEASE_BEFORE_DISTRIBUTING_MESSAGE);
}

/** Shown wherever camera-only captures are labeled (API, wizard, report). */
export const CAMERA_ONLY_LABEL = 'Development / Not for clinical use';

/**
 * Why a screening's results are not a validated clinical screening:
 * simulated AI (INFERENCE_MODE=mock), images from the Pi camera without its
 * illumination (camera-only development mode) and/or images from a
 * development source (mock camera, webcam, test image). Empty = real IMX219
 * captures with LED illumination analyzed by the real model. Legacy images
 * without a recorded source are not flagged (the source is unknown, not
 * known to be non-clinical).
 */
export function nonClinicalReasons(db: Database.Database, screeningId: number): string[] {
  const reasons: string[] = [];
  const simulated = db
    .prepare(`SELECT 1 FROM ai_results WHERE screening_id = ? AND provider != 'onnx' LIMIT 1`)
    .get(screeningId);
  if (simulated) reasons.push('simulated AI result (INFERENCE_MODE=mock)');
  if (hasCameraOnlyCapture(db, screeningId)) {
    reasons.push(`camera-only development capture without illumination — ${CAMERA_ONLY_LABEL} (HARDWARE_MODE=pi-camera-only)`);
  }
  const sources = db
    .prepare(
      `SELECT DISTINCT capture_source FROM screening_images
       WHERE screening_id = ? AND capture_source IS NOT NULL AND capture_source NOT IN ('raspberrypi', 'pi-camera-only')`,
    )
    .all(screeningId) as { capture_source: string }[];
  if (sources.length > 0) {
    reasons.push(`development capture source (${sources.map((r) => r.capture_source).join(', ')})`);
  }
  return reasons;
}

/** Any image of the screening from the Pi camera without illumination. */
export function hasCameraOnlyCapture(db: Database.Database, screeningId: number): boolean {
  return !!db
    .prepare(`SELECT 1 FROM screening_images WHERE screening_id = ? AND capture_source = 'pi-camera-only' LIMIT 1`)
    .get(screeningId);
}

export const CAMERA_ONLY_RELEASE_MESSAGE =
  `These results cannot be released: the images were captured in camera-only development mode without illumination (${CAMERA_ONLY_LABEL}).`;

/**
 * Release refusal for the screening's provenance, or null when it may be
 * released. Camera-only captures are refused on EVERY unit, whatever
 * NODE_ENV says; other non-clinical inputs (simulated AI, mock/webcam/test
 * images) are refused on production units. Used by POST /release (inside its
 * transaction) and shown in advance on GET /:id.
 */
export function provenanceReleaseBlock(
  db: Database.Database,
  screeningId: number,
  nodeEnv: string,
): { code: 'NOT_CLINICAL_RESULT'; message: string } | null {
  if (hasCameraOnlyCapture(db, screeningId)) return { code: 'NOT_CLINICAL_RESULT', message: CAMERA_ONLY_RELEASE_MESSAGE };
  if (nodeEnv !== 'production') return null;
  const reasons = nonClinicalReasons(db, screeningId);
  if (reasons.length === 0) return null;
  return { code: 'NOT_CLINICAL_RESULT', message: `These results cannot be released to the patient: ${reasons.join('; ')}.` };
}

/** Production units release only real screenings to patients; camera-only captures are never released. */
export function assertReleasable(db: Database.Database, screeningId: number, nodeEnv: string): void {
  const block = provenanceReleaseBlock(db, screeningId, nodeEnv);
  if (block) throw new ApiError(409, block.code, block.message);
}
