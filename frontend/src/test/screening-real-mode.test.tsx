import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../lib/api';
import { createDeviceSource } from '../lib/camera';
import type { AiResult, ScreeningDetail, ScreeningImage } from '../lib/types';
import { analysisErrorMessage, EyeResultCard } from '../pages/ScreeningSession';
import { ScreeningResult } from '../pages/ScreeningResult';
import { useAuth } from '../stores/auth';
import { fakePreviewStream } from './fakeCameraStream';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function image(capture_source: ScreeningImage['capture_source']): ScreeningImage {
  return { id: 1, screening_id: 5, eye: 'od', image_path: '/d/captures/abcdef0123.jpg', shot_index: 0, capture_group: 'g', capture_source, captured_at: '' };
}

function result(provider: AiResult['provider']): AiResult {
  return {
    id: 1,
    screening_id: 5,
    eye: 'od',
    classification: 'referral',
    confidence: 0.87,
    inference_time_ms: 40,
    model_version: provider === 'onnx' ? 'efficientnet-b0-int8' : 'mock-1.0.0',
    provider,
    preprocess_time_ms: 80,
    grad_cam_path: null,
    processed_image_path: null,
    seed: null,
    created_at: '',
    current: true,
  };
}

function detail(over: Partial<ScreeningDetail> = {}): ScreeningDetail {
  return {
    screening: {
      id: 5,
      screening_code: 'PK01-P0001_202610311200',
      status: 'pending_review',
      laterality: 'od',
      timings: '{}',
      started_at: '2026-10-31 12:00:00',
      completed_at: '2026-10-31 12:02:00',
    },
    images: [image('raspberrypi')],
    aiResults: [result('onnx')],
    reports: [],
    patient: { id: 'p', full_name: 'Real Patient', patient_code: 'PK01-P0001' },
    nonClinical: [],
    ...over,
  } as unknown as ScreeningDetail;
}

describe('analysis failures never read as results', () => {
  it.each([
    ['MODEL_UNAVAILABLE', /AI model unavailable.*No result was produced/],
    ['SIDECAR_UNAVAILABLE', /AI service is not running/],
    ['SIDECAR_TIMEOUT', /did not answer in time/],
    ['INFERENCE_FAILED', /analysis failed, so no result was produced/],
  ])('%s', (code, message) => {
    expect(analysisErrorMessage(new ApiError(503, code, 'Model file not found: /opt/x.onnx'))).toMatch(message);
    // The server-side path is not shown to the operator.
    expect(analysisErrorMessage(new ApiError(503, code, 'Model file not found: /opt/x.onnx'))).not.toContain('/opt/');
  });
});

describe('result labels', () => {
  it('a real model result on an IMX219 capture carries no simulation labels', () => {
    render(<EyeResultCard detail={detail()} eye="od" />);
    expect(screen.getByText(/AI Screening Result/)).toBeTruthy();
    expect(screen.queryByText(/Simulated/)).toBeNull();
    expect(screen.queryByText(/Development capture/)).toBeNull();
  });

  it('mock AI on a webcam capture is labeled as both', () => {
    render(<EyeResultCard detail={detail({ images: [image('webcam')], aiResults: [result('mock')] })} eye="od" />);
    expect(screen.getByText(/Simulated Result/)).toBeTruthy();
    expect(screen.getByText(/Development capture \(webcam\)/)).toBeTruthy();
  });
});

describe('unit camera preview across a still capture', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('pauses the live view while capturing (no stale frame) and reconnects with a new stream after', async () => {
    let resolveCapture!: (r: Response) => void;
    const previews: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/camera/preview')) {
          previews.push(url);
          const s = fakePreviewStream(init?.signal);
          setTimeout(() => s.frame(), 0);
          return Promise.resolve(s.response);
        }
        return new Promise<Response>((r) => (resolveCapture = r));
      }),
    );
    const states: string[] = [];
    let frame: string | null = null;
    let n = 0;
    const source = createDeviceSource({
      onStatus: (st) => states.push(st.status),
      createObjectURL: () => `blob:${++n}`,
      revokeObjectURL: () => undefined,
    });
    await source.start();
    const view = source.preview();
    if (view?.type !== 'stream') throw new Error('expected a stream preview');
    view.subscribe((u) => (frame = u));
    expect(frame).toBe('blob:1');
    const pending = source.captureEye(5, 'od', 3);
    expect(source.capturing).toBe(true);
    expect(frame).toBeNull(); // the last frame is not left on screen during the stills
    expect(states.at(-1)).toBe('paused');
    await new Promise((r) => setTimeout(r, 2));
    resolveCapture(json({ shots: 3, group: 'g', steps: [], captureMs: 1 }, 201));
    await pending;
    expect(source.capturing).toBe(false);
    await waitFor(() => expect(states.at(-1)).toBe('live'));
    expect(previews).toHaveLength(2);
    expect(previews[1]).not.toBe(previews[0]);
    source.stop();
  });
});

describe('explicit release', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('staff release a reviewed screening after confirming', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') calls.push(url);
        if (url.endsWith('/release')) return Promise.resolve(json({ screening: { id: 5, status: 'released' } }));
        if (url.endsWith('/reports')) return Promise.resolve(json({ reports: [] }));
        if (url === '/api/print/queue') return Promise.resolve(json({ printer: { mode: 'mock', available: true, jobsQueued: 0 }, jobs: [] }));
        return Promise.resolve(json({ timings: {}, elapsedMs: 0, budgetMs: 150000, totalMs: null }));
      }),
    );
    useAuth.setState({
      status: 'signedIn',
      user: { id: 1, email: 'a@x', fullName: 'Admin', phone: null, role: 'admin', status: 'active', facilityCode: null, lastLoginAt: null },
    });
    const onChanged = vi.fn();
    render(
      <MemoryRouter>
        <ScreeningResult detail={detail()} onChanged={onChanged} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: /release results/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Release results' }));
    await waitFor(() => expect(calls).toContain('/api/screenings/5/release'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('shows why a screening is not clinical', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(json({ printer: { mode: 'mock', available: true, jobsQueued: 0 }, jobs: [], reports: [] }))));
    render(
      <MemoryRouter>
        <ScreeningResult detail={detail({ nonClinical: ['simulated AI result (INFERENCE_MODE=mock)'] })} />
      </MemoryRouter>,
    );
    expect(screen.getByText(/Not a clinical screening: simulated AI result/)).toBeTruthy();
    expect(screen.queryByText(/INFERENCE_MODE/)).toBeNull();
  });
});
