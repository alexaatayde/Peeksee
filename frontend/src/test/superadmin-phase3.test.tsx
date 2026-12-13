import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import type { AiTestResult, DeviceStatus, SystemAi } from '../lib/types';
import { useAuth, type Role } from '../stores/auth';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const err = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

const PNG = { b64: 'iVBORw0KGgo=', mime: 'image/png', width: 4, height: 4 };

const AI_NO_MODEL: SystemAi = {
  mode: 'mock',
  modeSource: 'env',
  envMode: 'mock',
  sidecar: { reachable: true, error: null, url: 'http://127.0.0.1:8400' },
  model: { loaded: false, error: 'Model file not found', path: '/opt/x/model_int8.onnx', fileName: 'model_int8.onnx' },
  installed: null,
  lastTest: null,
  maxUploadBytes: 50 * 1024 * 1024,
};
const AI_LOADED: SystemAi = {
  ...AI_NO_MODEL,
  model: { loaded: true, version: 'effnet-b0-int8-v1', path: '/opt/x/model_int8.onnx', fileName: 'model_int8.onnx', inputLayout: 'NCHW', outputs: 2, outputType: 'logits', gradCam: true },
  installed: { versionLabel: 'v1.0-effnet-b0', notes: null, sha256: 'a'.repeat(64), sizeBytes: 5_000_000, modelVersion: 'effnet-b0-int8-v1', uploadedAt: '2026-11-02T05:00:00.000Z', uploadedBy: 'System Admin' },
};

const DEVICE: DeviceStatus = {
  busy: false,
  camera: { mode: 'mock', status: 'ready' },
  leds: { provider: 'mock', mode: 'off', levels: { ir: 100, white: 100 }, available: true, defaults: { ir: 60, white: 30 } },
  printer: { mode: 'mock', available: true, printers: ['mock-printer'], listError: null, defaultPrinter: 'mock-printer', jobsToday: 4, failedToday: 1, lastTest: null },
  pi: {
    board: null,
    cpuTemperatureC: null,
    services: { backend: 'unavailable', sidecar: 'unavailable' },
    kiosk: 'not_detected',
    checklist: [
      { key: 'board', label: 'Running on a Raspberry Pi', done: false },
      { key: 'camera', label: 'IR camera connected', done: false },
      { key: 'leds', label: 'LED PWM available', done: false },
      { key: 'printer', label: 'Test page printed', done: false },
      { key: 'model', label: 'AI model loaded (ONNX mode)', done: false },
    ],
  },
};
const DEVICE_PI: DeviceStatus = {
  ...DEVICE,
  camera: { mode: 'raspberrypi', status: 'disconnected', details: 'rpicam-still not found' },
  leds: { ...DEVICE.leds, provider: 'raspberrypi', available: false, details: 'PWM sysfs not present' },
  printer: { ...DEVICE.printer, mode: 'cups', printers: ['Brother_HL', 'Epson_L3110'], defaultPrinter: null, lastTest: { ok: true, provider: 'cups', printer: 'Epson_L3110', jobId: 'Epson-7', error: null, at: '2026-11-02T05:00:00.000Z' } },
  pi: { ...DEVICE.pi, board: 'Raspberry Pi 5 Model B Rev 1.0', cpuTemperatureC: 51.3, services: { backend: 'active', sidecar: 'failed' }, kiosk: 'active' },
};

type Call = { url: string; method: string; body: unknown; headers: Headers };
let calls: Call[] = [];

function stubApi(routes: Record<string, (call: Call) => Response>) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      let body: unknown = init?.body;
      if (typeof body === 'string') body = JSON.parse(body);
      const call = { url, method, body, headers: new Headers(init?.headers) };
      calls.push(call);
      const handler = routes[`${method} ${url.split('?')[0]}`];
      return Promise.resolve(handler ? handler(call) : json({}, 404));
    }),
  );
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderAt(path: string, role: Role = 'superadmin') {
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: `${role}@x.y`, fullName: 'System Admin', phone: null, role, status: 'active', facilityCode: null, lastLoginAt: null, subrole: role === 'healthworker' ? 'doctor' : null },
    portal: role === 'healthworker' ? 'healthworker' : 'admin',
    patientId: null,
  });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('access', () => {
  beforeEach(() => stubApi({}));
  it.each([
    ['admin', '/admin/ai-model'],
    ['healthworker', '/admin/device'],
  ] as const)('%s opening %s is sent to /dashboard without calling SuperAdmin APIs', (role, path) => {
    renderAt(path, role);
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
    expect(calls.some((c) => c.url.startsWith('/api/system/'))).toBe(false);
  });
});

describe('AI Model', () => {
  it('no model installed: mock warning, nothing invented about the model', async () => {
    stubApi({ 'GET /api/system/ai': () => json(AI_NO_MODEL) });
    renderAt('/admin/ai-model');
    expect(await screen.findByText(/No \.onnx model is installed/)).toBeInTheDocument();
    const current = screen.getByRole('region', { name: 'Current model' });
    expect(within(current).getByText('Model file').nextSibling).toHaveTextContent('—');
    expect(within(current).getByText('Model version').nextSibling).toHaveTextContent('—');
    expect(within(current).getByText('Unverified')).toHaveClass('bd', 'b-neu');
    expect(within(current).getByText('≥ 75% (target, not measured here)')).toBeInTheDocument();
    expect(within(current).getByRole('button', { name: 'Mock' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('loaded model: shows what the sidecar reports', async () => {
    stubApi({ 'GET /api/system/ai': () => json(AI_LOADED) });
    renderAt('/admin/ai-model');
    const current = await screen.findByRole('region', { name: 'Current model' });
    expect(await within(current).findByText('effnet-b0-int8-v1')).toBeInTheDocument();
    expect(within(current).getByText('model_int8.onnx')).toHaveClass('mono');
    expect(within(current).getByText('NCHW · 224 × 224 · RGB')).toBeInTheDocument();
    expect(within(current).getByText('Normal · Referral Needed')).toBeInTheDocument();
    expect(within(current).getByText('Supported · unverified')).toBeInTheDocument();
    expect(screen.getByText(/A model is installed but not in use/)).toBeInTheDocument();
  });

  it('ONNX is refused with the server message when there is no model', async () => {
    stubApi({
      'GET /api/system/ai': () => json(AI_NO_MODEL),
      'PUT /api/system/ai/mode': () => err(409, 'MODEL_UNAVAILABLE', 'Upload a model first — ONNX mode needs a .onnx file.'),
    });
    renderAt('/admin/ai-model');
    fireEvent.click(await screen.findByRole('button', { name: 'ONNX' }));
    expect(await screen.findByText('Upload a model first — ONNX mode needs a .onnx file.')).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ mode: 'onnx' });
    expect(screen.getByRole('button', { name: 'Mock' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('switches to ONNX when the model is loaded, and refreshes the app-wide mode labels', async () => {
    stubApi({
      'GET /api/system/ai': () => json(AI_LOADED),
      'PUT /api/system/ai/mode': () => json({ ...AI_LOADED, mode: 'onnx', modeSource: 'setting' }),
      'GET /api/meta': () => json({ modes: { inference: 'onnx', hardware: 'mock', printer: 'mock' } }),
    });
    renderAt('/admin/ai-model');
    fireEvent.click(await screen.findByRole('button', { name: 'ONNX' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'ONNX' })).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.queryByText(/Running in/)).not.toBeInTheDocument();
    expect(screen.getByText('Set here; overrides INFERENCE_MODE=mock from the environment.')).toBeInTheDocument();
    expect(calls.filter((c) => c.url === '/api/meta').length).toBeGreaterThan(1);
  });

  it('uploads the .onnx file as the raw body with the version label', async () => {
    stubApi({
      'GET /api/system/ai': () => json(AI_NO_MODEL),
      'POST /api/system/ai/model': () => json({ ...AI_LOADED, dryRunMs: 41.2 }, 201),
    });
    renderAt('/admin/ai-model');
    const panel = await screen.findByRole('region', { name: 'Upload new model' });
    const input = panel.querySelector('input[type=file]') as HTMLInputElement;

    fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt')] } });
    expect(within(panel).getByRole('alert')).toHaveTextContent('Choose an .onnx file.');

    const model = new File([new Uint8Array([1, 2, 3])], 'model_int8.onnx');
    fireEvent.change(input, { target: { files: [model] } });
    expect(within(panel).getByText('model_int8.onnx')).toBeInTheDocument();
    fireEvent.change(within(panel).getByLabelText('Version label'), { target: { value: 'v1.0-effnet-b0' } });
    fireEvent.change(within(panel).getByLabelText('Release notes'), { target: { value: '5-fold CV' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Upload & validate' }));

    expect(await within(panel).findByText(/Installed effnet-b0-int8-v1 — it loaded and completed a test run \(41.2 ms\)/)).toBeInTheDocument();
    const call = calls.find((c) => c.method === 'POST')!;
    expect(call.url).toBe('/api/system/ai/model?versionLabel=v1.0-effnet-b0&notes=5-fold+CV');
    expect(call.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(call.body).toBe(model);
  });

  it('shows the sidecar rejection for an invalid model', async () => {
    stubApi({
      'GET /api/system/ai': () => json(AI_NO_MODEL),
      'POST /api/system/ai/model': () => err(422, 'MODEL_INVALID', 'Failed to load model: protobuf parsing failed'),
    });
    renderAt('/admin/ai-model');
    const panel = await screen.findByRole('region', { name: 'Upload new model' });
    fireEvent.change(panel.querySelector('input[type=file]')!, { target: { files: [new File(['x'], 'bad.onnx')] } });
    fireEvent.change(within(panel).getByLabelText('Version label'), { target: { value: 'v2' } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Upload & validate' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('protobuf parsing failed');
  });

  it('test run: shows the real output and labels a mock result as simulated', async () => {
    const result: AiTestResult = {
      provider: 'mock', classification: 'referral', confidence: 0.87, inferenceTimeMs: 21, modelVersion: 'mock-1.0.0', gradCam: true,
      at: '2026-11-02T05:00:00.000Z', preprocessTimeMs: 30, sample: PNG, processedImage: PNG, gradCamImage: PNG,
    };
    stubApi({ 'GET /api/system/ai': () => json(AI_NO_MODEL), 'POST /api/system/ai/test': () => json(result) });
    renderAt('/admin/ai-model');
    const panel = await screen.findByRole('region', { name: 'Test inference' });
    expect(within(panel).getByText('Run a test to see output')).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Run on sample image' }));
    expect(await within(panel).findByText('Referral Needed')).toBeInTheDocument();
    expect(within(panel).getByText('Confidence 0.87 · 21 ms · mock')).toBeInTheDocument();
    expect(within(panel).getByText('Simulated result')).toHaveClass('b-warn');
    expect(within(panel).getByAltText('Synthetic test frame')).toHaveAttribute('src', `data:image/png;base64,${PNG.b64}`);
    expect(within(panel).getByAltText('Grad-CAM overlay')).toBeInTheDocument();
    expect(calls.find((c) => c.url === '/api/system/ai/test')!.body).toEqual({});
  });
});

describe('Device & Hardware', () => {
  it('mock hardware is labelled mock everywhere', async () => {
    stubApi({ 'GET /api/system/device': () => json(DEVICE) });
    renderAt('/admin/device');
    expect(await screen.findByText('Mock camera')).toHaveClass('b-warn');
    expect(screen.getByText('Mock LEDs')).toHaveClass('b-warn');
    expect(screen.getByText('Mock printer')).toHaveClass('b-warn');
    expect(screen.getByText(/Simulated LEDs \(GPIO_MODE=mock\)/)).toBeInTheDocument();
    expect(screen.getByLabelText('Default printer')).toBeDisabled();
    // Saved defaults pre-fill the sliders.
    expect(screen.getByLabelText('IR LED brightness · 60%')).toHaveValue('60');
    expect(screen.getByLabelText('White LED (fixation) · 30%')).toHaveValue('30');
    const pi = screen.getByRole('region', { name: 'Raspberry Pi 5' });
    expect(within(pi).getByText('Not a Raspberry Pi')).toBeInTheDocument();
    expect(within(pi).getAllByText('Not available (no systemd)')).toHaveLength(2);
    expect(within(pi).getByText('0 of 5 done')).toBeInTheDocument();
  });

  it('on the Pi: real states, disconnected hardware marked, CUPS printers selectable', async () => {
    stubApi({ 'GET /api/system/device': () => json(DEVICE_PI), 'PUT /api/system/device/printer': () => json({ defaultPrinter: 'Epson_L3110' }) });
    renderAt('/admin/device');
    const cam = await screen.findByRole('region', { name: 'IR camera' });
    expect(within(cam).getByText('Not connected')).toHaveClass('b-off');
    expect(within(cam).getByText('rpicam-still not found')).toBeInTheDocument();
    const led = screen.getByRole('region', { name: 'LED illumination (GPIO PWM)' });
    expect(within(led).getByText('Not connected')).toHaveClass('b-off');
    expect(within(led).getByRole('button', { name: 'Flash test' })).toBeDisabled();
    const pi = screen.getByRole('region', { name: 'Raspberry Pi 5' });
    expect(within(pi).getByText('Running')).toHaveClass('b-on');
    expect(within(pi).getByText('Failed')).toHaveClass('b-off');
    expect(within(pi).getByText('51.3 °C')).toBeInTheDocument();
    expect(within(pi).getByText('Pi browser signed in')).toBeInTheDocument();
    const prt = screen.getByRole('region', { name: 'Printer (CUPS)' });
    expect(within(prt).getByText('Test page printed')).toHaveClass('b-on');
    fireEvent.change(within(prt).getByLabelText('Default printer'), { target: { value: 'Epson_L3110' } });
    await waitFor(() => expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ printer: 'Epson_L3110' }));
  });

  it('save and flash send the slider levels', async () => {
    stubApi({
      'GET /api/system/device': () => json(DEVICE),
      'PUT /api/system/device/leds': () => json({ provider: 'mock', levels: { ir: 75, white: 30 } }),
      'POST /api/system/device/leds/flash': () => json({ provider: 'mock', steps: [] }),
    });
    renderAt('/admin/device');
    fireEvent.change(await screen.findByLabelText(/IR LED brightness/), { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Flash test' }));
    expect(await screen.findByText('Flash sequence ran on the mock LEDs — no light turned on.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save as default' }));
    expect(await screen.findByText('Saved. Captures use these levels from now on.')).toBeInTheDocument();
    expect(calls.find((c) => c.url.endsWith('/flash'))!.body).toEqual({ ir: 75, white: 30 });
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ ir: 75, white: 30 });
  });

  it('test frame and test page show real outcomes (including failures)', async () => {
    stubApi({
      'GET /api/system/device': () => json(DEVICE),
      'POST /api/system/device/camera/test-frame': () => json({ provider: 'mock', capturedAt: '', image: PNG }),
      'POST /api/system/device/printer/test': () => err(503, 'PRINTER_UNAVAILABLE', 'Mock printer is configured to fail (MOCK_PRINTER_FAIL=true)'),
    });
    renderAt('/admin/device');
    fireEvent.click(await screen.findByRole('button', { name: 'Capture test frame' }));
    expect(await screen.findByAltText('Camera test frame')).toBeInTheDocument();
    expect(screen.getByText('Test frame · simulated · not saved')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Print test page' }));
    const prt = screen.getByRole('region', { name: 'Printer (CUPS)' });
    expect(await within(prt).findByRole('alert')).toHaveTextContent('MOCK_PRINTER_FAIL=true');
  });

  it('preview uses the existing camera stream', async () => {
    stubApi({ 'GET /api/system/device': () => json(DEVICE) });
    renderAt('/admin/device');
    fireEvent.click(await screen.findByRole('button', { name: 'Start preview' }));
    expect(screen.getByAltText('Live camera preview')).toHaveAttribute('src', '/api/camera/preview');
    expect(screen.getByText('Simulated preview (HARDWARE_MODE=mock)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop preview' }));
    expect(screen.queryByAltText('Live camera preview')).not.toBeInTheDocument();
  });

  it('pauses hardware tests while a screening is in progress', async () => {
    stubApi({ 'GET /api/system/device': () => json({ ...DEVICE, busy: true }) });
    renderAt('/admin/device');
    expect(await screen.findByText(/A screening is in progress on this unit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Flash test' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Capture test frame' })).toBeDisabled();
  });
});
