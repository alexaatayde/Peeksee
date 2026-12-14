import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ScreeningSession } from '../pages/ScreeningSession';
import { ApiError } from '../lib/api';
import { backendModeSummary, illuminationAllowed, isUnitUnreachable, useDevBackend, UNIT_POLL_MS } from '../lib/devBackend';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';
import { fakePreviewStream, type FakePreviewStream } from './fakeCameraStream';

/**
 * Three deliberate developer setups, never confused with each other:
 *  - connected:     PEEKSEE_BACKEND_URL → the Raspberry Pi, and it answers;
 *  - disconnected:  PEEKSEE_BACKEND_URL → the Raspberry Pi, and it does not
 *                   (no fallback to the local/mock backend);
 *  - local mock:    no PEEKSEE_BACKEND_URL → this computer's backend in
 *                   HARDWARE_MODE=mock (webcam / test image allowed).
 */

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
const unreachable = () =>
  json({ error: { code: 'BACKEND_UNREACHABLE', message: 'Cannot reach the PeekSee backend', details: { target: 'http://raspberry5.local:3000' } } }, 502);

const PI_META = {
  modes: { hardware: 'pi-camera-only', inference: 'mock', printer: 'mock', gpio: 'mock' },
  camera: { browserSources: false, captureShots: 3, cameraOnly: true },
  host: { raspberryPi: true },
};
const LOCAL_MOCK_META = {
  modes: { hardware: 'mock', inference: 'mock', printer: 'mock', gpio: 'mock' },
  camera: { browserSources: true, captureShots: 3, cameraOnly: false },
  host: { raspberryPi: false },
};

const detail = {
  screening: {
    id: 1,
    screening_code: 'PK01-P0001_202612100100',
    patient_id: 1,
    laterality: 'od',
    status: 'in_progress',
    timings: '{}',
    started_at: '2026-12-10 01:00:00',
    completed_at: null,
    created_at: '2026-12-10 01:00:00',
  },
  images: [],
  aiResults: [],
  reports: [],
  patient: { id: '11111111-1111-1111-1111-111111111111', patient_code: 'PK01-P0001', full_name: 'Mode Test', dob: '1950-01-01', gender: 'female' },
  firstCaptureAt: null,
};

/** A fake backend. `up` decides whether the (proxied) unit answers. */
function fakeBackend(meta: unknown, opts: { firstFrameDelayMs?: number; screeningStatus?: number; gpioStatus?: object } = {}) {
  const state = { up: true, gpioMode: 'off' as 'off' | 'ir' | 'white' };
  const streams: FakePreviewStream[] = [];
  const calls: { method: string; url: string }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ method, url });
      if (!state.up) return unreachable();
      if (url.startsWith('/api/camera/preview')) {
        const s = fakePreviewStream(init?.signal);
        streams.push(s);
        const delay = opts.firstFrameDelayMs ?? 0;
        setTimeout(() => {
          if (s.aborted) return;
          s.frame();
          const id = setInterval(() => (s.aborted ? clearInterval(id) : s.frame()), 20);
        }, delay);
        return Promise.resolve(s.response);
      }
      if (url === '/api/meta') return meta === null ? json({ error: { code: 'ERROR', message: 'unavailable' } }, 503) : json(meta);
      if (url === '/api/camera/status') return json({ status: 'ready', mode: 'pi-camera-only' });
      if (url.endsWith('/api/screenings/1') && method === 'GET') {
        return opts.screeningStatus ? json({ error: { code: 'NOT_FOUND', message: 'Screening not found' } }, opts.screeningStatus) : json(detail);
      }
      if (url.endsWith('/api/screenings/1/capture') && method === 'POST') {
        return json({ shots: 3, group: 'g', steps: [], captureMs: 900, illumination: 'none', clinical: false, captureSource: 'pi-camera-only' }, 201);
      }
      if (url.endsWith('/api/gpio/mode') && method === 'POST') {
        state.gpioMode = (JSON.parse(String(init?.body ?? '{}')) as { mode: 'off' | 'ir' | 'white' }).mode;
        return json({ mode: state.gpioMode });
      }
      if (url.endsWith('/api/gpio/status') && opts.gpioStatus) return json(opts.gpioStatus);
      if (url.endsWith('/api/gpio/status')) return json({ provider: 'mock', mode: state.gpioMode, intensity: 100, levels: { ir: 100, white: 100 }, available: true });
      if (url.endsWith('/api/health')) return json({ inference: { ok: true } });
      return json({});
    }),
  );
  return { state, streams, calls };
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

let urlSeq = 0;
beforeEach(() => {
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => `blob:frame-${++urlSeq}`, revokeObjectURL: () => undefined }));
  useAuth.setState({
    status: 'signedIn',
    user: { id: 3, email: 'hw@x', fullName: 'HW', phone: null, role: 'healthworker', status: 'active', facilityCode: null, lastLoginAt: null },
  });
});
afterEach(() => {
  useDevBackend.setState({ backend: null, connection: 'checking', pollMs: UNIT_POLL_MS, metaSynced: false });
  useMeta.setState({ loaded: false, modes: null, camera: null, raspberryPiHost: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------- labels --- */

describe('backend mode line (developer interface)', () => {
  const PI = { remote: true, target: 'http://raspberry5.local:3000' };
  const LOCAL = { remote: false, target: 'http://localhost:3000' };

  it('is hidden outside the dev server (production is served by the unit)', () => {
    expect(backendModeSummary({ backend: null, connection: null, hardware: 'pi-camera-only', raspberryPiHost: true })).toBeNull();
  });

  it('names the Raspberry Pi only when the remote unit says it runs on one', () => {
    expect(backendModeSummary({ backend: PI, connection: 'connected', hardware: 'pi-camera-only', raspberryPiHost: true })).toEqual({
      tone: 'ok',
      text: 'Backend: Raspberry Pi unit · raspberry5.local:3000 · HARDWARE_MODE=pi-camera-only · connected',
    });
    expect(backendModeSummary({ backend: PI, connection: 'connected', hardware: 'pi-camera-only', raspberryPiHost: false })?.text).toMatch(
      /remote raspberry5\.local:3000 .* NOT a Raspberry Pi/,
    );
    expect(backendModeSummary({ backend: PI, connection: 'connected', hardware: 'pi-camera-only', raspberryPiHost: null })?.text).toMatch(
      /Raspberry Pi not confirmed/,
    );
    expect(backendModeSummary({ backend: PI, connection: 'disconnected', hardware: 'pi-camera-only', raspberryPiHost: true })).toEqual({
      tone: 'off',
      text: 'Backend: Raspberry Pi unit · raspberry5.local:3000 · disconnected',
    });
  });

  it('the local backend is always "local development", never the Pi — even if configured for the Pi camera', () => {
    const mock = backendModeSummary({ backend: LOCAL, connection: null, hardware: 'mock', raspberryPiHost: false })!;
    expect(mock.text).toBe('Backend: local development (this computer) · localhost:3000 · HARDWARE_MODE=mock · simulated camera, not the Raspberry Pi');
    const misconfigured = backendModeSummary({ backend: LOCAL, connection: null, hardware: 'pi-camera-only', raspberryPiHost: false })!;
    expect(misconfigured.tone).toBe('warn');
    expect(misconfigured.text).toMatch(/local development .* NOT running on a Raspberry Pi/);
    expect(misconfigured.text).not.toMatch(/Raspberry Pi unit/);
  });

  it('treats only "no answer" as disconnected; any answer from the unit means it is there', () => {
    expect(isUnitUnreachable(new ApiError(502, 'BACKEND_UNREACHABLE', 'x'))).toBe(true);
    expect(isUnitUnreachable(new TypeError('Failed to fetch'))).toBe(true);
    expect(isUnitUnreachable(new DOMException('t', 'TimeoutError'))).toBe(true);
    expect(isUnitUnreachable(new ApiError(401, 'UNAUTHENTICATED', 'x'))).toBe(false);
    expect(isUnitUnreachable(new ApiError(500, 'ERROR', 'x'))).toBe(false);
  });
});

/* --------------------------------------------------------- the wizard --- */

describe('Screening Session: connected / disconnected / local mock development', () => {
  it('connected Pi: real unit camera only, named as the Raspberry Pi, live preview', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null }); // read from the unit
    fakeBackend(PI_META);
    renderWizard();
    expect(await screen.findByText(/Backend: Raspberry Pi unit · raspberry5\.local:3000 · HARDWARE_MODE=pi-camera-only · connected/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: 'Camera source' })).toBeNull();
    expect(screen.queryByText('Webcam')).toBeNull();
    expect(screen.queryByTestId('unit-disconnected')).toBeNull();
  });

  it('Pi disconnects: "Raspberry Pi disconnected", preview and capture off, no mock fallback; recovers when it is back', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(PI_META);
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    fireEvent.click(screen.getByRole('button', { name: /Alignment confirmed/ }));
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Capture \(triple shot\)/ })).toBeEnabled();

    be.state.up = false;
    expect(await screen.findByTestId('unit-disconnected')).toHaveTextContent(
      /Raspberry Pi disconnected — cannot reach the PeekSee unit at raspberry5\.local:3000/,
    );
    expect(screen.getByText(/Backend: Raspberry Pi unit · raspberry5\.local:3000 · disconnected/)).toBeTruthy();
    expect(screen.queryByAltText('Live fundus camera preview')).toBeNull();
    expect(screen.getByText('Raspberry Pi disconnected — no live picture')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Capture \(triple shot\)/ })).toBeDisabled();
    // Nothing substitutes for the real camera.
    expect(screen.queryByRole('radiogroup', { name: 'Camera source' })).toBeNull();
    expect(screen.queryByText(/Unit camera \(mock\)/)).toBeNull();
    const streamsWhileDown = be.streams.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(be.streams.length).toBe(streamsWhileDown); // no preview attempts while down
    expect(be.calls.some((c) => c.url.endsWith('/capture'))).toBe(false);

    be.state.up = true;
    await waitFor(() => expect(screen.queryByTestId('unit-disconnected')).toBeNull());
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: /Capture \(triple shot\)/ })).toBeEnabled());
    expect(be.streams.length).toBeGreaterThan(streamsWhileDown);
  }, 8000);

  it('Pi unreachable from the start: disconnected, never shows mock sources', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(PI_META);
    be.state.up = false;
    renderWizard();
    expect(await screen.findByTestId('unit-disconnected')).toBeTruthy();
    expect(screen.queryByText(/Cannot read this unit/)).toBeNull(); // the specific state replaces the generic note
    expect(screen.queryByText('Webcam')).toBeNull();
    expect(screen.queryByText('Test image')).toBeNull();
  });

  it('a remote unit in mock mode still offers no webcam / test image (only local development does)', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    fakeBackend({ ...LOCAL_MOCK_META, host: { raspberryPi: true } });
    renderWizard();
    expect(await screen.findByText(/Backend: Raspberry Pi unit · .* HARDWARE_MODE=mock · connected/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(screen.queryByRole('radiogroup', { name: 'Camera source' })).toBeNull();
  });

  it('local mock development (explicit): labelled as this computer, mock / webcam / test image offered, no unit polling', async () => {
    useDevBackend.setState({ backend: { remote: false, target: 'http://localhost:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({
      loaded: true,
      modes: LOCAL_MOCK_META.modes as never,
      camera: LOCAL_MOCK_META.camera,
      raspberryPiHost: false,
    });
    const be = fakeBackend(LOCAL_MOCK_META);
    renderWizard();
    expect(
      await screen.findByText('Backend: local development (this computer) · localhost:3000 · HARDWARE_MODE=mock · simulated camera, not the Raspberry Pi'),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    const group = screen.getByRole('radiogroup', { name: 'Camera source' });
    expect(group).toHaveTextContent('Unit camera (mock)');
    expect(group).toHaveTextContent('Webcam');
    expect(group).toHaveTextContent('Test image');
    expect(group).not.toHaveTextContent(/IMX219/);
    await new Promise((r) => setTimeout(r, 100));
    expect(be.calls.filter((c) => c.url === '/api/meta')).toEqual([]); // local: no "is the Pi there" probing
    expect(screen.queryByTestId('unit-disconnected')).toBeNull();
  });

  /* ----------------------- Pi down when the session opens, then back --- */

  const sessionLoads = (calls: { method: string; url: string }[]) =>
    calls.filter((c) => c.method === 'GET' && c.url === '/api/screenings/1').length;

  it('Pi down at open: waits (no error page, no retry loop), then loads the session once when the Pi reconnects', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(PI_META, { firstFrameDelayMs: 150 });
    be.state.up = false;
    renderWizard();

    expect(await screen.findByText('Waiting for the Raspberry Pi…')).toBeTruthy();
    expect(await screen.findByTestId('unit-disconnected')).toBeTruthy();
    expect(screen.queryByText('Back to appointments')).toBeNull(); // not the dead-end error page
    expect(screen.queryByText('Webcam')).toBeNull();
    await new Promise((r) => setTimeout(r, 200)); // several monitor probes while down
    expect(sessionLoads(be.calls)).toBe(1); // only the initial attempt: no retry loop while down

    be.state.up = true;
    expect(await screen.findByText('Mode Test')).toBeTruthy(); // session loaded, no browser refresh
    expect(screen.queryByTestId('unit-disconnected')).toBeNull();
    expect(screen.getByText(/Backend: Raspberry Pi unit · raspberry5\.local:3000 · HARDWARE_MODE=pi-camera-only · connected/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 200)); // more probes while connected
    expect(sessionLoads(be.calls)).toBe(2); // exactly one load per reconnect

    // Camera-only, real camera: one stream; Capture stays off until a live picture arrives.
    expect(await screen.findByTestId('camera-only-banner')).toHaveTextContent(/Development \/ Not for clinical use/);
    fireEvent.click(screen.getByRole('button', { name: /Continue to alignment/ }));
    fireEvent.click(screen.getByRole('button', { name: /Alignment confirmed/ }));
    expect(screen.getByRole('button', { name: /Capture \(triple shot\)/ })).toBeDisabled();
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: /Capture \(triple shot\)/ })).toBeEnabled());
    expect(be.streams.filter((st) => !st.aborted)).toHaveLength(1); // no duplicate camera streams
    expect(sessionLoads(be.calls)).toBe(2);
    // Illumination never touched (camera-only, GPIO_MODE=mock): no GPIO writes at all.
    expect(be.calls.filter((c) => c.url.startsWith('/api/gpio') && c.method !== 'GET')).toEqual([]);
  }, 10000);

  it('Pi drops again before the session loads: still waiting, loads on the next reconnect', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(PI_META);
    be.state.up = false;
    renderWizard();
    expect(await screen.findByText('Waiting for the Raspberry Pi…')).toBeTruthy();
    // Up just long enough for a probe, then down again before/while the session loads.
    be.state.up = true;
    await waitFor(() => expect(sessionLoads(be.calls)).toBe(2));
    be.state.up = false;
    await new Promise((r) => setTimeout(r, 150));
    const loadsWhileDown = sessionLoads(be.calls);
    await new Promise((r) => setTimeout(r, 150));
    expect(sessionLoads(be.calls)).toBe(loadsWhileDown); // nothing retried while down
    be.state.up = true;
    expect(await screen.findByText('Mode Test')).toBeTruthy();
  }, 10000);

  it('a real error from the Pi (e.g. 404) is shown, not retried as a disconnection', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(PI_META, { screeningStatus: 404 });
    renderWizard();
    expect(await screen.findByText('Screening not found')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionLoads(be.calls)).toBe(1);
    expect(screen.queryByTestId('unit-disconnected')).toBeNull();
  });

  it('local development backend down: the error page as before, no Pi monitor, no retry', async () => {
    useDevBackend.setState({ backend: { remote: false, target: 'http://localhost:3000' }, connection: 'checking', pollMs: 30 });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(LOCAL_MOCK_META);
    be.state.up = false;
    renderWizard();
    expect(await screen.findByText(/Cannot reach the PeekSee backend/)).toBeTruthy();
    expect(screen.getByText('Back to appointments')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionLoads(be.calls)).toBe(1);
    // Only the existing one-off meta re-read on open; no periodic Pi probing.
    expect(be.calls.filter((c) => c.url === '/api/meta').length).toBeLessThanOrEqual(1);
    expect(screen.queryByText('Waiting for the Raspberry Pi…')).toBeNull();
  });

});

/* ------------------------------------------- illumination fail-safe --- */

const gpioCommands = (calls: { method: string; url: string }[]) =>
  calls.filter((c) => c.method !== 'GET' && (c.url.startsWith('/api/gpio') || c.url.includes('/device/leds')));

describe('illuminationAllowed (fail-safe gate)', () => {
  const base = { cameraOnly: false, remote: false, connection: null, metaSynced: false } as const;
  it('only a known, LED-capable, non-camera-only backend; remote also connected with fresh modes', () => {
    expect(illuminationAllowed({ ...base, hardware: 'raspberrypi' })).toBe(true);
    expect(illuminationAllowed({ ...base, hardware: 'mock' })).toBe(true);
    expect(illuminationAllowed({ ...base, hardware: null })).toBe(false); // unknown
    expect(illuminationAllowed({ ...base, hardware: 'pi-camera-only' })).toBe(false);
    expect(illuminationAllowed({ ...base, hardware: 'raspberrypi', cameraOnly: true })).toBe(false);
    expect(illuminationAllowed({ ...base, hardware: 'future-mode' })).toBe(false);
    const remote = { ...base, remote: true, hardware: 'raspberrypi' };
    expect(illuminationAllowed({ ...remote, connection: 'checking', metaSynced: false })).toBe(false); // initializing
    expect(illuminationAllowed({ ...remote, connection: 'disconnected', metaSynced: false })).toBe(false);
    expect(illuminationAllowed({ ...remote, connection: 'connected', metaSynced: false })).toBe(false); // reconnecting, stale
    expect(illuminationAllowed({ ...remote, connection: 'connected', metaSynced: true })).toBe(true);
  });
});

/** The unit's LED command buttons (only rendered when commands may be sent). */
const unitButton = (label: string) => screen.getByRole('button', { name: `Unit LEDs: ${label}` });
const unitButtons = () => screen.queryAllByRole('button', { name: /^Unit LEDs:/ });
/** The UI-only brightness preview selector. */
const previewButton = (label: string) => screen.getByRole('button', { name: `Preview: ${label}` });
const outputState = () => screen.getByTestId('led-output-state').textContent ?? '';

describe('Screening Session never sends illumination commands unless LED-capable is confirmed', () => {
  it('unknown hardware mode (meta unavailable): no LED command buttons, zero GPIO commands through the whole flow and on leaving', async () => {
    // Production-like (served by the unit), /api/meta unavailable: hardware mode unknown.
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(null);
    const view = renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByTestId('illumination-disabled')).toHaveTextContent(/no LED commands are sent/);
    expect(unitButtons()).toEqual([]);
    expect(outputState()).toMatch(/^Unknown: hardware mode not confirmed/);
    // The preview stays usable and sends nothing.
    fireEvent.click(previewButton('White Capture'));
    fireEvent.click(previewButton('IR Alignment'));
    fireEvent.click(screen.getByRole('button', { name: /Alignment confirmed/ }));
    view.unmount();
    await new Promise((r) => setTimeout(r, 30));
    expect(gpioCommands(be.calls)).toEqual([]);
  });

  it('camera-only Pi: preview, capture and leaving the wizard send zero GPIO commands', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30, metaSynced: false });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(PI_META);
    const view = renderWizard();
    expect(await screen.findByTestId('camera-only-banner')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    expect(screen.getByText('Not used')).toBeTruthy();
    expect(outputState()).toMatch(/^Not used: camera-only unit/);
    expect(unitButtons()).toEqual([]);
    const preview = screen.getByRole('slider', { name: 'IR LED Brightness' });
    const callsBeforeAdjustment = be.calls.length;
    fireEvent.change(preview, { target: { value: '50' } });
    expect(preview).toHaveAttribute('aria-valuetext', '50% preview');
    fireEvent.click(previewButton('White Capture'));
    fireEvent.click(previewButton('IR Alignment'));
    expect(be.calls).toHaveLength(callsBeforeAdjustment);
    fireEvent.click(screen.getByRole('button', { name: /Alignment confirmed/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Capture \(triple shot\)/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /Capture \(triple shot\)/ }));
    await waitFor(() => expect(be.calls.some((c) => c.method === 'POST' && c.url === '/api/screenings/1/capture')).toBe(true));
    view.unmount();
    await new Promise((r) => setTimeout(r, 30));
    expect(gpioCommands(be.calls)).toEqual([]);
  });

  it('camera-only Pi disconnects and reconnects: zero GPIO commands, preview comes back without LEDs', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30, metaSynced: false });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(PI_META);
    const view = renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    be.state.up = false;
    expect(await screen.findByTestId('unit-disconnected')).toBeTruthy();
    be.state.up = true;
    await waitFor(() => expect(screen.queryByTestId('unit-disconnected')).toBeNull());
    expect(await screen.findByAltText('Live fundus camera preview')).toBeTruthy();
    view.unmount();
    await new Promise((r) => setTimeout(r, 30));
    expect(gpioCommands(be.calls)).toEqual([]);
  }, 8000);

  it('LED-capable remote unit: command buttons disappear while disconnected; reconnecting never restores a previous LED state', async () => {
    const LED_META = { ...LOCAL_MOCK_META, host: { raspberryPi: true } }; // simulated GPIO on the unit
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30, metaSynced: false });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(LED_META);
    renderWizard();
    await waitFor(() => expect(useDevBackend.getState().metaSynced).toBe(true));
    // Confirmed LED-capable: the operator's own action switches IR on (one command).
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    await waitFor(() => expect(gpioCommands(be.calls)).toHaveLength(1));
    await waitFor(() => expect(unitButton('IR Alignment')).toHaveAttribute('aria-pressed', 'true'));

    be.state.up = false;
    expect(await screen.findByTestId('unit-disconnected')).toBeTruthy();
    expect(screen.getByTestId('illumination-disabled')).toHaveTextContent(/disconnected: no LED commands are sent/);
    expect(unitButtons()).toEqual([]);
    expect(outputState()).toMatch(/^Unknown: unit disconnected/);
    fireEvent.click(previewButton('White Capture'));
    await Promise.resolve();
    expect(gpioCommands(be.calls)).toHaveLength(1); // zero added while disconnected

    be.state.up = true;
    await waitFor(() => expect(screen.queryByTestId('unit-disconnected')).toBeNull());
    await waitFor(() => expect(unitButtons()).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 100));
    // Disconnect + reconnect added nothing: no "off", no automatic restore of the previous mode.
    expect(gpioCommands(be.calls)).toHaveLength(1);
  }, 8000);

  it('stale modes after reconnect (unit restarted as camera-only): no GPIO command in the window before re-sync', async () => {
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30, metaSynced: false });
    // The store still says LED-capable mock (from before); the unit now answers camera-only.
    useMeta.setState({
      loaded: true,
      modes: LOCAL_MOCK_META.modes as never,
      camera: LOCAL_MOCK_META.camera,
      raspberryPiHost: true,
    });
    const be = fakeBackend(PI_META);
    const view = renderWizard();
    // Click as early as possible, before the unit's modes were re-read.
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByTestId('camera-only-banner')).toBeTruthy();
    view.unmount();
    await new Promise((r) => setTimeout(r, 30));
    expect(gpioCommands(be.calls)).toEqual([]);
  });

  it('a unit reporting physical illumination LOCKED: no command buttons and zero GPIO commands, even on Continue', async () => {
    const PHYSICAL_META = { ...LOCAL_MOCK_META, modes: { ...LOCAL_MOCK_META.modes, hardware: 'raspberrypi', gpio: 'raspberrypi' }, camera: { ...LOCAL_MOCK_META.camera, browserSources: false } };
    useMeta.setState({ loaded: true, modes: PHYSICAL_META.modes as never, camera: PHYSICAL_META.camera, raspberryPiHost: true });
    const be = fakeBackend(PHYSICAL_META, {
      gpioStatus: { provider: 'raspberrypi', mode: 'off', intensity: 0, levels: { ir: 0, white: 0 }, available: false, safety: { physical: true, locked: true, missing: ['optical-safety validation record'] } },
    });
    const view = renderWizard();
    await waitFor(() => expect(be.calls.some((c) => c.url.endsWith('/api/gpio/status'))).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    expect(await screen.findByTestId('illumination-locked')).toHaveTextContent(/have not been validated/);
    expect(screen.getByText('Locked · not validated')).toBeTruthy();
    expect(outputState()).toMatch(/^Off: physical illumination locked/);
    expect(unitButtons()).toEqual([]);
    fireEvent.click(previewButton('White Capture'));
    view.unmount();
    await new Promise((r) => setTimeout(r, 30));
    expect(gpioCommands(be.calls)).toEqual([]);
  });

  it('preview selection never changes or claims the real output; unit buttons follow the unit-reported mode', async () => {
    useDevBackend.setState({ backend: { remote: false, target: 'http://localhost:3000' }, connection: 'checking', pollMs: 30, metaSynced: false });
    useMeta.setState({ loaded: true, modes: LOCAL_MOCK_META.modes as never, camera: LOCAL_MOCK_META.camera, raspberryPiHost: false });
    const be = fakeBackend(LOCAL_MOCK_META);
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    await waitFor(() => expect(gpioCommands(be.calls)).toEqual([{ method: 'POST', url: '/api/gpio/mode' }]));
    await waitFor(() => expect(unitButton('IR Alignment')).toHaveAttribute('aria-pressed', 'true'));
    expect(outputState()).toBe('Simulated (mock GPIO): IR on · no physical LEDs');
    expect(screen.getByText('UI Preview — Hardware integration pending')).toBeInTheDocument();

    // Preview: White — no request, the unit stays IR and says so.
    const before = be.calls.length;
    fireEvent.click(previewButton('White Capture'));
    expect(previewButton('White Capture')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByRole('slider', { name: 'White Superflux LED Brightness' }), { target: { value: '100' } });
    fireEvent.click(previewButton('Off'));
    await new Promise((r) => setTimeout(r, 20));
    expect(be.calls).toHaveLength(before);
    expect(unitButton('IR Alignment')).toHaveAttribute('aria-pressed', 'true');
    expect(unitButton('White Capture')).toHaveAttribute('aria-pressed', 'false');
    expect(outputState()).toMatch(/IR on/);

    // Unit commands: one request each; the pressed state comes from the unit's status.
    fireEvent.click(unitButton('White Capture'));
    await waitFor(() => expect(gpioCommands(be.calls)).toHaveLength(2));
    await waitFor(() => expect(unitButton('White Capture')).toHaveAttribute('aria-pressed', 'true'));
    expect(outputState()).toMatch(/white on/);
    fireEvent.click(unitButton('Off'));
    await waitFor(() => expect(gpioCommands(be.calls)).toHaveLength(3));
    await waitFor(() => expect(unitButton('Off')).toHaveAttribute('aria-pressed', 'true'));
    // The preview selection was not touched by the unit commands.
    expect(previewButton('Off')).toHaveAttribute('aria-pressed', 'true');
  });
});

/* ---------------------------------------- brightness preview (UI only) --- */

describe('Illumination brightness preview: UI only, never sent to the unit', () => {
  async function setupAndGoToAlignment() {
    useDevBackend.setState({ backend: { remote: false, target: 'http://localhost:3000' }, connection: 'checking', pollMs: 30, metaSynced: false });
    useMeta.setState({ loaded: true, modes: LOCAL_MOCK_META.modes as never, camera: LOCAL_MOCK_META.camera, raspberryPiHost: false });
    const be = fakeBackend(LOCAL_MOCK_META);
    renderWizard();
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    // "Continue" switches the (mock) unit to IR; wait until that command is done.
    await waitFor(() => expect(unitButton('IR Alignment')).toHaveAttribute('aria-pressed', 'true'));
    await waitFor(() => expect(unitButton('IR Alignment')).toBeEnabled());
    return be;
  }

  it('is labelled as a preview pending hardware integration, separate from the unit controls', async () => {
    await setupAndGoToAlignment();
    const preview = screen.getByTestId('illumination-preview');
    expect(preview).toHaveTextContent('UI Preview — Hardware integration pending');
    expect(preview).toHaveTextContent(/Not sent to the unit/);
    // The unit buttons are not inside the preview, and the preview buttons are not unit commands.
    expect(preview.querySelector('[aria-label^="Unit LEDs:"]')).toBeNull();
    expect(screen.getByRole('group', { name: 'Unit LED commands' }).querySelector('[aria-label^="Preview:"]')).toBeNull();
  });

  it('defaults to IR: only the IR slider is visible', async () => {
    await setupAndGoToAlignment();
    expect(screen.getByRole('slider', { name: 'IR LED Brightness' })).toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: 'White Superflux LED Brightness' })).not.toBeInTheDocument();
    expect(screen.queryByText('Illumination Off')).not.toBeInTheDocument();
  });

  it('Off hides both sliders; White shows only the White Superflux slider', async () => {
    await setupAndGoToAlignment();
    fireEvent.click(previewButton('Off'));
    expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    expect(screen.getByText('Illumination Off')).toBeInTheDocument();
    fireEvent.click(previewButton('White Capture'));
    expect(screen.queryByRole('slider', { name: 'IR LED Brightness' })).not.toBeInTheDocument();
    expect(screen.getByRole('slider', { name: 'White Superflux LED Brightness' })).toBeInTheDocument();
  });

  it('IR and White sliders each keep their value across preview mode changes', async () => {
    await setupAndGoToAlignment();
    fireEvent.change(screen.getByRole('slider', { name: 'IR LED Brightness' }), { target: { value: '72' } });
    fireEvent.click(previewButton('White Capture'));
    fireEvent.change(screen.getByRole('slider', { name: 'White Superflux LED Brightness' }), { target: { value: '55' } });
    fireEvent.click(previewButton('Off'));
    fireEvent.click(previewButton('White Capture'));
    expect(screen.getByRole('slider', { name: 'White Superflux LED Brightness' })).toHaveValue('55');
    fireEvent.click(previewButton('IR Alignment'));
    expect(screen.getByRole('slider', { name: 'IR LED Brightness' })).toHaveValue('72');
  });

  it('slider moves and preview mode changes send zero requests of any kind', async () => {
    const be = await setupAndGoToAlignment();
    await new Promise((r) => setTimeout(r, 20));
    const before = be.calls.length;
    for (let v = 0; v <= 100; v += 10) {
      fireEvent.change(screen.getByRole('slider', { name: 'IR LED Brightness' }), { target: { value: String(v) } });
    }
    fireEvent.click(previewButton('White Capture'));
    for (let v = 0; v <= 100; v += 25) {
      fireEvent.change(screen.getByRole('slider', { name: 'White Superflux LED Brightness' }), { target: { value: String(v) } });
    }
    fireEvent.click(previewButton('Off'));
    await new Promise((r) => setTimeout(r, 20));
    // Not just GPIO: no request at all (the camera preview stream is already open).
    expect(be.calls.slice(before).filter((c) => !c.url.startsWith('/api/camera/preview') && !c.url.startsWith('/api/camera/pupil'))).toEqual([]);
  });

  it('disconnection: unit buttons go away, the preview keeps working, no GPIO command fires', async () => {
    const LED_META = { ...LOCAL_MOCK_META, host: { raspberryPi: true } };
    useDevBackend.setState({ backend: { remote: true, target: 'http://raspberry5.local:3000' }, connection: 'checking', pollMs: 30, metaSynced: false });
    useMeta.setState({ loaded: true, modes: null, camera: null, raspberryPiHost: null });
    const be = fakeBackend(LED_META);
    renderWizard();
    await waitFor(() => expect(useDevBackend.getState().metaSynced).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: /Continue to alignment/ }));
    await waitFor(() => expect(gpioCommands(be.calls)).toHaveLength(1));

    be.state.up = false;
    expect(await screen.findByTestId('unit-disconnected')).toBeTruthy();
    expect(unitButtons()).toEqual([]);
    fireEvent.click(previewButton('White Capture'));
    expect(previewButton('White Capture')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('slider', { name: 'White Superflux LED Brightness' })).toBeInTheDocument();
    // The preview never claims an output: the real state says unknown / disconnected.
    expect(outputState()).toMatch(/^Unknown: unit disconnected/);
    await Promise.resolve();
    expect(gpioCommands(be.calls)).toHaveLength(1);
  }, 8000);
});
