import { afterEach, describe, expect, it, vi } from 'vitest';
import { getReport, REPORT_PENDING } from '../lib/patientApi';
import { ApiError } from '../lib/api';

/**
 * The patient portal opens only the patient information sheet. The provider
 * chart is a clinician document (the server refuses it to patients), so the
 * portal never builds a URL for it, and a response that somehow lists only
 * the chart counts as "results not ready" rather than a report to open.
 */

const screening = {
  id: 7,
  status: 'released',
  classification: 'normal',
  started_at: '2026-08-02 02:30:00',
  completed_at: '2026-08-02 03:30:00',
  created_at: '2026-08-02 02:30:00',
};
const patient = { id: 'p', patient_code: 'P1', full_name: 'P', dob: '1970-01-01', gender: 'male', phone: null, address: null };

function stub(reports: object[]) {
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify({ screening, reports, patient }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('patient portal report type', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('views and downloads the patient information sheet, named by the server', async () => {
    stub([{ id: 1, report_type: 'patient_sheet', reference: 'PSR-7-PI', version: 2, generated_at: '', title: 'PATIENT INFORMATION SHEET', fileName: 'S7_PatientInfo_v2.pdf' }]);
    const { report } = await getReport(7);
    expect(report.pdfUrl).toBe('/api/screenings/7/reports/patient_sheet/pdf');
    expect(report.downloadUrl).toBe('/api/screenings/7/reports/patient_sheet/pdf?download=1');
    expect(report.fileName).toBe('S7_PatientInfo_v2.pdf');
    expect(`${report.pdfUrl} ${report.downloadUrl}`).not.toContain('provider_chart');
  });

  it('never opens a provider chart: without a patient sheet the results are pending', async () => {
    stub([{ id: 2, report_type: 'provider_chart', reference: 'PSR-7-MC', version: 1, generated_at: '', title: 'x', fileName: 'S7_ScreeningResult_v1.pdf' }]);
    const err = await getReport(7).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe(REPORT_PENDING);
  });
});
