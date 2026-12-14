import { ApiError } from '../lib/ApiError.js';
import { REPORT_TYPE_TITLES, type ReportRow, type ReportType } from './reportService.js';

/**
 * What a patient may see of a screening and its reports.
 *
 * Who may see a screening at all is decided first by
 * assertPatientMaySeeResults (own record, Patient ID issued, account linked
 * in person, results released). This module then narrows WHAT the patient
 * gets:
 *  - only the patient information sheet (patient_sheet). The provider chart
 *    is a clinician document (fundus photos, Grad-CAM, template findings,
 *    model confidence) and is refused for patients on every route: list,
 *    detail, inline PDF and download;
 *  - whitelisted fields only: no server file paths, token hashes, operator
 *    ids, timings, findings or raw image / AI rows.
 * Staff responses are unchanged.
 */

/** The only report type a patient may list, view or download. */
export const PATIENT_REPORT_TYPE: ReportType = 'patient_sheet';

export const REPORT_NOT_FOR_PATIENTS = 'REPORT_NOT_FOR_PATIENTS';

/** 403 for any report type other than the patient information sheet. */
export function assertPatientMayOpenReportType(viewer: { role: string }, type: ReportType): void {
  if (viewer.role !== 'patient' || type === PATIENT_REPORT_TYPE) return;
  throw new ApiError(
    403,
    REPORT_NOT_FOR_PATIENTS,
    'This report is for clinic staff. Your patient information sheet is available in My Reports.',
  );
}

/** A report as the patient portal sees it: no path, no token hash, no print jobs. */
export interface PatientReportView {
  id: number;
  report_type: ReportType;
  reference: string;
  version: number;
  generated_at: string;
  title: string;
  /** Download filename (the attachment name the PDF route sends). */
  fileName: string;
}

export function patientReportView(row: ReportRow): PatientReportView {
  return {
    id: row.id,
    report_type: row.report_type,
    reference: row.reference,
    version: row.version,
    generated_at: row.generated_at,
    title: REPORT_TYPE_TITLES[row.report_type],
    fileName: row.pdf_path.split(/[\\/]/).pop() ?? '',
  };
}

/** Patient-visible reports of one screening (patient sheet only). */
export function patientReports(rows: ReportRow[]): PatientReportView[] {
  return rows.filter((r) => r.report_type === PATIENT_REPORT_TYPE).map(patientReportView);
}

/** Screening fields a patient may see. Result fields stay as the caller set
 *  them (screeningsForViewer nulls them before release / linking). */
const PATIENT_SCREENING_FIELDS = [
  'id',
  'screening_code',
  // Public patient UUID (withPatientUuid replaces the internal row id).
  'patient_id',
  'laterality',
  'status',
  'classification',
  // Kept for API compatibility (not shown by the portal or printed on the
  // patient sheet: the model is not clinically validated).
  'confidence',
  'remarks',
  'started_at',
  'completed_at',
  'reviewed_at',
  'created_at',
] as const;

export type PatientScreeningView = Partial<Record<(typeof PATIENT_SCREENING_FIELDS)[number], unknown>>;

export function patientScreeningView(row: object): PatientScreeningView {
  const source = row as Record<string, unknown>;
  const view: PatientScreeningView = {};
  for (const field of PATIENT_SCREENING_FIELDS) {
    if (field in source) view[field] = source[field];
  }
  return view;
}
