import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { currentResultFor, mostSevereCurrent, patientResultOf } from '../lib/aiResults';
import { getReport } from '../lib/patientApi';
import type { AiResult, ScreeningDetail } from '../lib/types';
import { EyeResultCard } from '../pages/ScreeningSession';

/**
 * Audit CR1 (frontend): screens show the server's CURRENT result per eye
 * (`current: true`), never an older run superseded by a retake, and show no
 * result when there is none.
 */

function row(id: number, eye: 'od' | 'os', classification: AiResult['classification'], current: boolean): AiResult {
  return {
    id,
    screening_id: 5,
    eye,
    classification,
    confidence: 0.8,
    inference_time_ms: 10,
    model_version: 'mock-1.0.0',
    provider: 'mock',
    preprocess_time_ms: 10,
    grad_cam_path: null,
    processed_image_path: null,
    seed: null,
    created_at: '',
    current,
  };
}

describe('current result selection', () => {
  it('ignores superseded runs, even when they are more severe', () => {
    const results = [row(1, 'od', 'referral', false), row(2, 'od', 'normal', true)];
    expect(currentResultFor(results, 'od')?.id).toBe(2);
    expect(mostSevereCurrent(results)?.classification).toBe('normal');
  });

  it('a retake not yet analyzed leaves the eye without a result', () => {
    const results = [row(1, 'od', 'referral', false)];
    expect(currentResultFor(results, 'od')).toBeNull();
    expect(mostSevereCurrent(results)).toBeNull();
  });

  it('two eyes: most severe current eye; inconclusive between normal and referral', () => {
    expect(mostSevereCurrent([row(1, 'od', 'normal', true), row(2, 'os', 'inconclusive', true)])?.id).toBe(2);
    expect(mostSevereCurrent([row(1, 'od', 'referral', true), row(2, 'os', 'inconclusive', true)])?.id).toBe(1);
  });

  it('maps the screening classification for the patient portal; none → null', () => {
    expect(patientResultOf('normal')).toBe('normal');
    expect(patientResultOf('referral')).toBe('referral_needed');
    expect(patientResultOf('inconclusive')).toBe('inconclusive');
    expect(patientResultOf(null)).toBeNull();
    expect(patientResultOf(undefined)).toBeNull();
  });
});

function detail(aiResults: AiResult[]): ScreeningDetail {
  return {
    screening: { id: 5, screening_code: 'S', status: 'pending_review', laterality: 'od', timings: '{}' },
    images: [{ id: 1, screening_id: 5, eye: 'od', image_path: '/x/abcdef0123.jpg', shot_index: 0, capture_group: 'g', capture_source: 'mock', captured_at: '' }],
    aiResults,
    reports: [],
    patient: { id: 'p', full_name: 'P', patient_code: 'P1' },
    nonClinical: [],
  } as unknown as ScreeningDetail;
}

describe('EyeResultCard', () => {
  it('shows the current result, not the older referral', () => {
    render(<EyeResultCard detail={detail([row(1, 'od', 'referral', false), row(2, 'od', 'normal', true)])} eye="od" />);
    expect(screen.getByText(/No referral recommended/)).toBeTruthy();
    expect(screen.queryByText(/Referral recommended/)).toBeNull();
  });

  it('shows no result when the only run was superseded', () => {
    render(<EyeResultCard detail={detail([row(1, 'od', 'referral', false)])} eye="od" />);
    expect(screen.getByText(/No AI result for the OD eye yet/)).toBeTruthy();
  });
});

describe('patient report view model', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubScreening(classification: string | null) {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              screening: { id: 7, status: 'released', classification, started_at: '2026-08-02 02:30:00', completed_at: '2026-08-02 03:30:00', created_at: '2026-08-02 02:30:00' },
              reports: [{ id: 1, report_type: 'patient_sheet', reference: 'PSR-7-PI', version: 1, generated_at: '2026-08-02 03:30:00', title: 'PATIENT INFORMATION SHEET', fileName: 'S7_PatientInfo_v1.pdf' }],
              patient: { id: 'p', patient_code: 'P1', full_name: 'P', dob: '1970-01-01', gender: 'male', phone: null, address: null },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      ),
    );
  }

  it.each([
    ['normal', 'normal'],
    ['referral', 'referral_needed'],
    ['inconclusive', 'inconclusive'],
    [null, null],
  ])('server classification %s → aiResult %s (no result is never shown as a referral)', async (classification, expected) => {
    stubScreening(classification);
    const { report } = await getReport(7);
    expect(report.aiResult).toBe(expected);
  });
});
