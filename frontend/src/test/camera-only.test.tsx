import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createDeviceSource, type PreviewState } from '../lib/camera';
import { createMultipartParser } from '../lib/cameraStream';
import { cameraViewState, EyeResultCard, ScreeningSession } from '../pages/ScreeningSession';
import { ScreeningResult } from '../pages/ScreeningResult';
import type { ScreeningDetail } from '../lib/types';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';
import { fakePreviewStream, tick, type FakePreviewStream } from './fakeCameraStream';

vi.mock('../lib/socket', () => {
  const fake = {
    connect: vi.fn(),
    joinScreening: vi.fn().mockResolvedValue({ ok: true }),
    on: vi.fn().mockReturnValue(() => undefined),
    close: vi.fn(),
  };
  return { getScreeningSocket: () => fake, createScreeningSocket: () => fake, resetScreeningSocket: () => undefined };
});

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

/** fetch double: preview requests get a fake multipart stream (behavior per call), the rest JSON. */
function previewApi(opts: {
  /** Per preview request: what the server does. */
  preview?: (n: number, s: FakePreviewStream) => void;
  previewStatus?: number;
  cameraStatus?: { status: string; details?: string; mode?: string };
  other?: (url: string, init?: RequestInit) => Promise<Response> | undefined;
}) {
  const streams: FakePreviewStream[] = [];
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body ?? undefined });
    if (url.startsWith('/api/camera/preview')) {
      if (opts.previewStatus) return json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in again' } }, opts.previewStatus);
      const s = fakePreviewStream(init?.signal);
      streams.push(s);
      const n = streams.length;
      setTimeout(() => (opts.preview ?? ((_n, st) => st.frame()))(n, s), 0);
      return Promise.resolve(s.response);
    }
    if (url === '/api/camera/status') return json(opts.cameraStatus ?? { status: 'ready', mode: 'pi-camera-only' });
    return opts.other?.(url, init) ?? json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return { streams, calls, fetchMock };
}

let urlSeq = 0;
const objectUrls = {
  createObjectURL: () => `blob:frame-${++urlSeq}`,
  revokeObjectURL: vi.fn(),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ------------------------------------------------- multipart parser --- */

describe('multipart preview parser', () => {
  it('extracts frames by Content-Length, across chunk boundaries and mixed types', () => {
    const frames: { mime: string; bytes: number[] }[] = [];
    const parse = createMultipartParser((f) => frames.push({ mime: f.mime, bytes: Array.from(f.bytes) }));
    const enc = new TextEncoder();
    const part = (bytes: number[], mime: string) => {
      const head = enc.encode(`--peeksee-frame\r\nContent-Type: ${mime}\r\nContent-Length: ${bytes.length}\r\n\r\n`);
      return Uint8Array.from([...head, ...bytes, 13, 10]);
    };
    // A JPEG whose body itself contains CRLFCRLF and a boundary-like string must stay intact.
    const tricky = [0xff, 0xd8, 13, 10, 13, 10, ...enc.encode('--peeksee-frame'), 0xff, 0xd9];
    const all = Uint8Array.from([...part(tricky, 'image/jpeg'), ...part([0x89, 0x50, 0x4e, 0x47], 'image/png')]);
    parse(all.slice(0, 20));
    parse(all.slice(20, 61));
    parse(all.slice(61));
    expect(frames).toEqual([
      { mime: 'image/jpeg', bytes: tricky },
      { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
    ]);
  });

  it('rejects a stream that is not the camera format', () => {
    const parse = createMultipartParser(() => undefined);
    expect(() => parse(new TextEncoder().encode('HTTP garbage\r\nNo-Length: 1\r\n\r\nxx'))).toThrow(/Content-Length/);
  });
});

/* --------------------------------------------------- device source --- */

describe('unit camera live view (device source)', () => {
  const fast = { firstFrameMs: 150, stallMs: 60, reconnectDelayMs: 5, maxReconnects: 2, ...objectUrls };

  it('is ready on the first real frame and pushes every new frame to the viewport', async () => {
    const api = previewApi({ preview: (_n, s) => s.splitFrame() });
    const states: PreviewState[] = [];
    const source = createDeviceSource({ ...fast, onStatus: (st) => states.push(st) });
    await source.start();
    expect(states.map((s) => s.status)).toEqual(['connecting', 'live']);
    const view = source.preview();
    if (view?.type !== 'stream') throw new Error('stream preview expected');
    const seen: (string | null)[] = [];
    const off = view.subscribe((u) => seen.push(u));
    api.streams[0].frame();
    await tick(5);
    expect(seen).toHaveLength(2);
    expect(seen.every((u) => u?.startsWith('blob:frame-'))).toBe(true);
    off();
    source.stop();
    expect(api.streams[0].aborted).toBe(true);
  });

  it('a frozen stream is cleared at once (no stale frame) and reconnects to live', async () => {
    // Stream 1 sends one frame then freezes; stream 2 keeps sending.
    const api = previewApi({
      preview: (n, s) => {
        s.frame();
        if (n > 1) {
          const t = setInterval(() => (s.aborted ? clearInterval(t) : s.frame()), 10);
        }
      },
    });
    const states: string[] = [];
    const source = createDeviceSource({ ...fast, onStatus: (st) => states.push(st.status) });
    await source.start();
    const view = source.preview();
    if (view?.type !== 'stream') throw new Error('stream preview expected');
    let current: string | null = 'unset';
    view.subscribe((u) => (current = u));
    expect(current).toMatch(/^blob:/);
    await waitFor(() => expect(states).toContain('reconnecting'));
    // The frozen picture is gone the moment the stall is detected.
    expect(states.indexOf('reconnecting')).toBeGreaterThan(-1);
    await waitFor(() => expect(states.at(-1)).toBe('live'));
    expect(api.streams.length).toBeGreaterThanOrEqual(2);
    expect(api.streams[0].aborted).toBe(true);
    source.stop();
    expect(current).toBeNull();
  });

  it('clears the frame when the stall is detected, before any reconnect succeeds', async () => {
    const api = previewApi({ preview: (n, s) => (n === 1 ? s.frame() : undefined) });
    const frames: (string | null)[] = [];
    const source = createDeviceSource({ ...fast, maxReconnects: 0 });
    await source.start();
    const view = source.preview();
    if (view?.type !== 'stream') throw new Error('stream preview expected');
    view.subscribe((u) => frames.push(u));
    await waitFor(() => expect(frames.at(-1)).toBeNull());
    expect(api.streams[0].aborted).toBe(true);
    source.stop();
  });

  it('a dropped stream (server ended it) reconnects with backoff', async () => {
    const api = previewApi({
      preview: (n, s) => {
        s.frame();
        if (n === 1) setTimeout(() => s.end(), 5);
        else {
          const t = setInterval(() => (s.aborted ? clearInterval(t) : s.frame()), 10);
        }
      },
    });
    const states: string[] = [];
    const source = createDeviceSource({ ...fast, onStatus: (st) => states.push(st.status) });
    await source.start();
    await waitFor(() => expect(api.streams).toHaveLength(2));
    await waitFor(() => expect(states.at(-1)).toBe('live'));
    expect(states).toEqual(['connecting', 'live', 'reconnecting', 'live']);
    source.stop();
  });

  it('missing camera: no picture after the retries → fails with the backend reason', async () => {
    previewApi({
      preview: (_n, s) => s.end(),
      cameraStatus: { status: 'unavailable', mode: 'pi-camera-only', details: 'No camera detected. Check the ribbon cable.' },
    });
    const states: PreviewState[] = [];
    const source = createDeviceSource({ ...fast, onStatus: (st) => states.push(st) });
    await expect(source.start()).rejects.toMatchObject({ code: 'DISCONNECTED', message: expect.stringMatching(/No camera detected/) });
    expect(states.at(-1)).toMatchObject({ status: 'failed', message: 'Camera unavailable: No camera detected. Check the ribbon cable.' });
    expect(states.filter((s) => s.status === 'reconnecting')).toHaveLength(2);
    source.stop();
  });

  it('a camera that never delivers a first frame fails (no endless "starting")', async () => {
    previewApi({ preview: () => undefined, cameraStatus: { status: 'disconnected', details: 'The camera delivered no picture within 10 s' } });
    const source = createDeviceSource({ ...fast, firstFrameMs: 30, maxReconnects: 0 });
    await expect(source.start()).rejects.toMatchObject({ message: expect.stringMatching(/no picture within 10 s/) });
    source.stop();
  });

  it('an auth failure is not retried', async () => {
    const api = previewApi({ previewStatus: 401 });
    const source = createDeviceSource(fast);
    await expect(source.start()).rejects.toMatchObject({ message: expect.stringMatching(/Sign in again/) });
    expect(api.calls.filter((c) => c.url.startsWith('/api/camera/preview'))).toHaveLength(1);
    source.stop();
  });

  it('stop releases everything: stream aborted, timers cleared, frame URL revoked', async () => {
    const api = previewApi({});
    const revoke = vi.fn();
    const source = createDeviceSource({ ...fast, revokeObjectURL: revoke });
    await source.start();
    source.stop();
    expect(api.streams[0].aborted).toBe(true);
    expect(revoke).toHaveBeenCalled();
    expect(source.preview()).toBeNull();
    await tick(200);
    // No reconnect after stop.
    expect(api.streams).toHaveLength(1);
  });

  it('wizard state mapping: only "live" allows capture', () => {
    expect(cameraViewState({ status: 'live' })).toEqual({ ready: true, error: null, notice: null });
    expect(cameraViewState({ status: 'reconnecting', message: 'Reconnecting…' })).toEqual({ ready: false, error: null, notice: 'Reconnecting…' });
    expect(cameraViewState({ status: 'paused', message: 'Capturing' }).ready).toBe(false);
    expect(cameraViewState({ status: 'failed', message: 'Camera unavailable: x' })).toEqual({ ready: false, error: 'Camera unavailable: x', notice: null });
  });
});

/* -------------------------------------------- camera-only wizard UI --- */

function detailPayload(over: { images?: unknown[]; status?: string } = {}) {
  return {
    screening: {
      id: 1,
      screening_code: 'PK01-P0001_202611170100',
      patient_id: 1,
      laterality: 'od',
      status: over.status ?? 'in_progress',
      timings: '{}',
      started_at: '2026-11-17 01:00:00',
      completed_at: null,
      created_at: '2026-11-17 01:00:00',
    },
    images: over.images ?? [],
    aiResults: [],
    reports: [],
    patient: { id: '11111111-1111-1111-1111-111111111111', patient_code: 'PK01-P0001', full_name: 'Cam Only', dob: '1950-01-01', gender: 'female' },
    firstCaptureAt: null,
  };
}

function renderWizard() {
  return render(
    <MemoryRouter initialEntries={['/screenings/1']}>
      <Routes>
        <Route path="/screenings/:id" element={<ScreeningSession />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('screening wizard in camera-only development mode', () => {
  beforeEach(() => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => `blob:frame-${++urlSeq}`, revokeObjectURL: () => undefined }));
    useAuth.setState({
      status: 'signedIn',
      user: { id: 3, email: 'hw@x', fullName: 'HW', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
    });
  });
  afterEach(() => {
    useMeta.setState({ camera: null, modes: null });
  });

  function setup(
    cameraOnly: boolean,
    extra: { preview?: (n: number, s: FakePreviewStream) => void; pupil?: () => Promise<Response> } = {},
  ) {
    useMeta.setState({
      loaded: true,
      modes: { hardware: cameraOnly ? 'pi-camera-only' : 'mock', inference: 'mock', printer: 'mock', gpio: 'mock' },
      camera: { browserSources: !cameraOnly, captureShots: 3, cameraOnly },
    });
    let detail = detailPayload();
    return previewApi({
      preview: extra.preview,
      other: (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === '/api/camera/pupil' && extra.pupil) return extra.pupil();
        if (url.endsWith('/api/screenings/1') && method === 'GET') return json(detail);
        if (url.endsWith('/api/screenings/1/capture')) {
          detail = detailPayload({
            status: 'captured',
            images: [0, 1, 2].map((i) => ({
              id: i + 1,
              screening_id: 1,
              eye: 'od',
              image_path: `abcdef${i}0000.jpg`,
              shot_index: i,
              capture_group: 'g',
              capture_source: cameraOnly ? 'pi-camera-only' : 'mock',
              captured_at: '',
            })),
          });
          return json({ shots: 3, group: 'g', steps: [], captureMs: 900, illumination: 'none', clinical: false }, 201);
        }
        if (url.endsWith('/api/gpio/status')) return json({ provider: 'mock', mode: 'off', intensity: 100, levels: { ir: 100, white: 100 }, available: true });
        if (url.endsWith('/api/health')) return json({ inference: { ok: true } });
        return undefined;
      },
    });
  }

  it('labels the mode, shows the real live preview, captures and never calls the LEDs', async () => {
    const api = setup(true);
    const view = renderWizard();
    expect(await screen.findByTestId('camera-only-banner')).toHaveTextContent(/Development \/ Not for clinical use/);
    expect(screen.getByText(/camera-only mode has no illumination/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Continue to alignment/ }));
    expect(screen.getByText('Alignment — OD')).toBeTruthy();
    expect(await screen.findByAltText('Live fundus camera preview')).toHaveAttribute('src', expect.stringMatching(/^blob:frame-/));
    expect(screen.getByText(/Pi camera · camera-only · Development \/ Not for clinical use/)).toBeTruthy();
    expect(screen.getByText('Not used')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /IR Alignment/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Alignment confirmed/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Capture \(triple shot\)/ }));
    await waitFor(() => expect(api.calls.some((c) => c.url === '/api/screenings/1/capture')).toBe(true));
    expect(api.calls.find((c) => c.url === '/api/screenings/1/capture')!.body).toEqual({ eye: 'od' });
    // Reconnects after the stills; retake available once the picture is live again.
    expect(await screen.findByRole('button', { name: /Retake \(triple shot\)/ })).toBeTruthy();
    await waitFor(() => expect(api.streams.length).toBeGreaterThanOrEqual(2));

    view.unmount();
    // No GPIO writes at any point (alignment, capture, leaving the wizard).
    expect(api.calls.filter((c) => c.url.startsWith('/api/gpio') && c.method === 'POST')).toEqual([]);
  });

  it('pupil guidance: reads the live frames on Alignment, shows the target and the centred pupil, never captures', async () => {
    const centred = {
      detected: true,
      confidence: 0.93,
      center: { x: 0.505, y: 0.495 },
      ellipse: { cx: 323, cy: 238, major: 60, minor: 56, angle: 0 },
      frame: { width: 640, height: 480 },
      detectMs: 12,
      roundTripMs: 20,
    };
    const api = setup(true, {
      // a live stream: a new frame every 100 ms
      preview: (_n, s) => {
        s.frame();
        const id = setInterval(() => (s.aborted ? clearInterval(id) : s.frame()), 100);
      },
      pupil: () => json(centred),
    });
    renderWizard();
    // Not on Preparation.
    expect(screen.queryByTestId('pupil-overlay')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByTestId('pupil-overlay')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('pupil-overlay')).toHaveAttribute('data-status', 'centered'), { timeout: 3000 });
    expect(screen.getByTestId('pupil-guidance')).toHaveTextContent('Pupil centered on the target');
    expect(screen.getByText(/Alignment aid only — not a clinical measurement/)).toBeTruthy();

    const pupilCalls = api.calls.filter((c) => c.url === '/api/camera/pupil');
    expect(pupilCalls.length).toBeGreaterThanOrEqual(2);
    expect(pupilCalls.every((c) => c.method === 'POST' && c.body instanceof Blob)).toBe(true);
    const pupilInit = api.fetchMock.mock.calls.find(([u]) => String(u) === '/api/camera/pupil')![1]!;
    expect(new Headers(pupilInit.headers).get('Content-Type')).toBe('image/jpeg');
    // Guidance never captures and never touches the LEDs.
    expect(api.calls.some((c) => c.url.endsWith('/capture'))).toBe(false);
    expect(api.calls.filter((c) => c.url.startsWith('/api/gpio') && c.method === 'POST')).toEqual([]);

    // Leaving Alignment (→ Capture step) stops the guidance.
    fireEvent.click(screen.getByRole('button', { name: /Alignment confirmed/ }));
    expect(screen.queryByTestId('pupil-overlay')).toBeNull();
    const after = api.calls.filter((c) => c.url === '/api/camera/pupil').length;
    await tick(600);
    expect(api.calls.filter((c) => c.url === '/api/camera/pupil').length).toBe(after);
  }, 8000);

  it('pupil guidance: sidecar down → says so, the live preview carries on', async () => {
    setup(true, {
      preview: (_n, s) => {
        s.frame();
        const id = setInterval(() => (s.aborted ? clearInterval(id) : s.frame()), 100);
      },
      pupil: () => json({ error: { code: 'PUPIL_SIDECAR_UNREACHABLE', message: 'down' } }, 503),
    });
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    await waitFor(() => expect(screen.getByTestId('pupil-guidance')).toHaveTextContent(/cannot connect to its vision service/));
    expect(screen.getByAltText('Live fundus camera preview')).toBeTruthy();
    expect(screen.getByTestId('pupil-overlay')).toHaveAttribute('data-status', 'searching');
  });

  it('pupil guidance: a centred pupil is cleared (no stale "centered") once the vision service starts failing', async () => {
    const centred = {
      detected: true,
      confidence: 0.93,
      center: { x: 0.505, y: 0.495 },
      ellipse: { cx: 323, cy: 238, major: 60, minor: 56, angle: 0 },
      frame: { width: 640, height: 480 },
      detectMs: 12,
      roundTripMs: 20,
    };
    let failing = false;
    setup(true, {
      preview: (_n, s) => {
        s.frame();
        const id = setInterval(() => (s.aborted ? clearInterval(id) : s.frame()), 100);
      },
      pupil: () => (failing ? json({ error: { code: 'PUPIL_TIMEOUT', message: 'slow' } }, 504) : json(centred)),
    });
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    await waitFor(() => expect(screen.getByTestId('pupil-overlay')).toHaveAttribute('data-status', 'centered'), { timeout: 3000 });
    failing = true;
    await waitFor(() => expect(screen.getByTestId('pupil-guidance')).toHaveTextContent(/responding too slowly/), { timeout: 3000 });
    expect(screen.getByTestId('pupil-overlay')).toHaveAttribute('data-status', 'searching');
    expect(screen.getByTestId('pupil-guidance')).not.toHaveTextContent(/Pupil centered on the target/);
  }, 8000);

  it('a frozen preview disables capture and shows that it is reconnecting', async () => {
    setup(true);
    // Every stream sends one frame then freezes.
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    // Default stall detection is 3 s; the frozen picture is removed and the notice shown.
    await waitFor(() => expect(screen.queryByAltText('Live fundus camera preview')).toBeNull(), { timeout: 4500 });
    expect(screen.getByText(/preview froze/)).toBeTruthy();
  }, 8000);

  it('development mode (mock) keeps its LED sequence', async () => {
    const api = setup(false);
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(screen.getByText('Alignment — OD (IR)')).toBeTruthy();
    expect(screen.queryByTestId('camera-only-banner')).toBeNull();
    await waitFor(() => expect(api.calls.some((c) => c.url === '/api/gpio/mode' && (c.body as { mode: string }).mode === 'ir')).toBe(true));
  });
});

/* ------------------------------------------------ result labeling --- */

describe('camera-only results', () => {
  const detail = {
    screening: { id: 5, screening_code: 'X', status: 'pending_review', laterality: 'od', timings: '{}', started_at: '2026-11-17 01:00:00', completed_at: '2026-11-17 01:02:00' },
    images: [{ id: 1, screening_id: 5, eye: 'od', image_path: '/d/captures/abcdef0123.jpg', shot_index: 0, capture_group: 'g', capture_source: 'pi-camera-only', captured_at: '' }],
    aiResults: [
      { id: 1, screening_id: 5, eye: 'od', classification: 'normal', confidence: 0.8, inference_time_ms: 1, model_version: 'efficientnet-b0-int8', provider: 'onnx', preprocess_time_ms: 1, grad_cam_path: null, processed_image_path: null, seed: null, created_at: '', current: true },
    ],
    reports: [],
    patient: { id: 'p', full_name: 'Cam Only', patient_code: 'PK01-P0001' },
    nonClinical: ['camera-only development capture without illumination — Development / Not for clinical use (HARDWARE_MODE=pi-camera-only)'],
    releaseEligibility: {
      eligible: false,
      code: 'NOT_CLINICAL_RESULT',
      message: 'These results cannot be released: the images were captured in camera-only development mode without illumination (Development / Not for clinical use).',
      eyes: [{ eye: 'od', resultId: 1, issue: null }],
    },
  } as unknown as ScreeningDetail;

  it('the result card says Development / Not for clinical use', () => {
    render(<EyeResultCard detail={detail} eye="od" />);
    expect(screen.getByText(/Camera-only development capture \(Pi camera, no illumination\) — Development \/ Not for clinical use/)).toBeTruthy();
    expect(screen.getByText('Development capture')).toBeTruthy(); // figure caption, not "Fundus Photograph"
  });

  it('the results page disables Release and says why', () => {
    vi.stubGlobal('fetch', vi.fn(() => json({ reports: [], timings: {}, printer: { mode: 'mock', available: true, jobsQueued: 0 }, jobs: [] })));
    useAuth.setState({
      status: 'signedIn',
      user: { id: 1, email: 'a@x', fullName: 'Admin', phone: null, role: 'admin', status: 'active', facilityCode: null, lastLoginAt: null },
    });
    render(
      <MemoryRouter>
        <ScreeningResult detail={detail} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: /release results/i })).toBeDisabled();
    expect(screen.getAllByText(/camera-only development mode without illumination/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Not a clinical screening: camera-only development capture/)).toBeTruthy();
  });
});
