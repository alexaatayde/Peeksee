import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ScreeningResult } from '../pages/ScreeningResult';
import type { ReleaseEligibility, ScreeningDetail } from '../lib/types';
import { useAuth } from '../stores/auth';

/**
 * Audit CR2 (Screening Result page): Release is offered only when the server
 * says the screening is eligible; otherwise the button is disabled and the
 * server's reason is shown. A refused release never looks like a success.
 */

const BLOCK: ReleaseEligibility = {
  eligible: false,
  code: 'RELEASE_NOT_ELIGIBLE',
  message: 'Release is unavailable: the Right Eye (OD) was retaken and the new capture has not been analyzed.',
  eyes: [{ eye: 'od', resultId: null, issue: 'superseded' }],
};
const OK: ReleaseEligibility = { eligible: true, code: null, message: null, eyes: [{ eye: 'od', resultId: 5, issue: null }] };

function detail(eligibility: ReleaseEligibility, current: boolean): ScreeningDetail {
  return {
    screening: {
      id: 1,
      screening_code: 'S1',
      patient_id: 'p',
      operator_id: 3,
      laterality: 'od',
      status: 'pending_review',
      classification: current ? 'normal' : null,
      confidence: current ? 0.9 : null,
      timings: '{}',
      started_at: '2026-10-05 10:30:00',
      completed_at: '2026-10-05 10:32:00',
      created_at: '2026-10-05 10:30:00',
    },
    images: [],
    aiResults: [
      {
        id: 5, screening_id: 1, eye: 'od', classification: 'normal', confidence: 0.9, inference_time_ms: 10,
        model_version: 'mock-1.0.0', provider: 'mock', preprocess_time_ms: 10, grad_cam_path: null,
        processed_image_path: null, seed: null, created_at: '', current,
      },
    ],
    reports: [],
    patient: { id: 'p', patient_code: 'P1', full_name: 'Test Patient' },
    releaseEligibility: eligibility,
  } as unknown as ScreeningDetail;
}

function stub(releaseStatus: number) {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    const body =
      url.endsWith('/release')
        ? releaseStatus === 200
          ? { screening: { id: 1, status: 'released' } }
          : { error: { code: 'RELEASE_NOT_ELIGIBLE', message: BLOCK.message } }
        : url.endsWith('/timings')
          ? { timings: {}, elapsedMs: 0, budgetMs: 150_000, totalMs: null }
          : { reports: [] };
    const status = url.endsWith('/release') ? releaseStatus : 200;
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const releaseButton = () => screen.getByRole('button', { name: /review complete — release results/i });

describe('Screening Result → Release', () => {
  beforeEach(() =>
    useAuth.setState({
      user: { id: 3, email: 'hw@x.y', fullName: 'HW', role: 'healthworker', status: 'active' } as never,
      status: 'signedIn',
    }),
  );
  afterEach(() => vi.unstubAllGlobals());

  it('disables Release and shows the server reason when there is no current AI result', () => {
    stub(200);
    render(<MemoryRouter><ScreeningResult detail={detail(BLOCK, false)} /></MemoryRouter>);
    expect(releaseButton()).toBeDisabled();
    expect(screen.getByText(BLOCK.message!)).toBeInTheDocument();
  });

  it('offers Release when the server says the screening is eligible', async () => {
    const fetchMock = stub(200);
    const onChanged = vi.fn();
    render(<MemoryRouter><ScreeningResult detail={detail(OK, true)} onChanged={onChanged} /></MemoryRouter>);
    expect(releaseButton()).toBeEnabled();
    fireEvent.click(releaseButton());
    fireEvent.click(screen.getByRole('button', { name: /^release results$/i }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/screenings/1/release', expect.objectContaining({ method: 'POST' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a refused release shows the server error and refreshes the page state', async () => {
    stub(409);
    const onChanged = vi.fn();
    render(<MemoryRouter><ScreeningResult detail={detail(OK, true)} onChanged={onChanged} /></MemoryRouter>);
    fireEvent.click(releaseButton());
    fireEvent.click(screen.getByRole('button', { name: /^release results$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Release is unavailable/);
    expect(onChanged).toHaveBeenCalled();
  });
});
