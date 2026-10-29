import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError, Errors } from '../lib/ApiError.js';
import { patientIdNotIssued, PATIENT_ID_PENDING_MESSAGE } from './patientService.js';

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
 * Patient role only: own screening, Patient ID assigned, results released.
 * Operators pass through unchanged.
 */
export function assertPatientMaySeeResults(db: Database.Database, screening: ScreeningLike, viewer: Viewer): void {
  if (viewer.role !== 'patient') return;
  const own = db.prepare(`SELECT 1 FROM patients WHERE id = ? AND user_id = ?`).get(screening.patient_id, viewer.id);
  if (!own) throw Errors.forbidden('You can only view your own screenings');
  if (patientIdNotIssued(db, viewer)) {
    throw new ApiError(403, 'PATIENT_ID_PENDING', PATIENT_ID_PENDING_MESSAGE);
  }
  if (screening.status !== 'released') {
    throw new ApiError(403, 'RESULTS_NOT_RELEASED', RESULTS_NOT_RELEASED_MESSAGE);
  }
}

/**
 * Screening rows as a patient may see them in lists: unreleased screenings
 * stay listed (the portal shows them as "Pending Results") but carry no
 * result fields. Operators get the rows unchanged.
 */
export function screeningsForViewer<T extends { status: string }>(rows: T[], viewer: Viewer): T[] {
  if (viewer.role !== 'patient') return rows;
  return rows.map((row) =>
    row.status === 'released'
      ? row
      : { ...row, classification: null, confidence: null, findings_json: null, remarks: null, report_pdf_path: null },
  );
}
