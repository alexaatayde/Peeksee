import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, makeTestConfig, type TestContext, loginPath } from './helpers.js';
import { parseUnixSocketUrl, sidecarGet } from '../src/services/sidecarClient.js';
import { createInferenceService } from '../src/services/inferenceService.js';
import { createImageProcessingService } from '../src/services/imageProcessingService.js';
import { createFileVault } from '../src/lib/fileVault.js';
import { generateFrame, encodePng } from '../src/services/camera/mockFrames.js';
import { createGpioService } from '../src/services/gpio/index.js';
import { createRaspberryPiGpioProvider } from '../src/services/gpio/raspberrypi.js';
import {
  createRaspberryPiCameraProvider,
  LIBCAMERA_APPS,
  RPICAM_APPS,
  resolveCameraApps,
} from '../src/services/camera/raspberrypi.js';
import { simulationFlags } from '../src/services/reportService.js';
import { syntheticIlluminationProfile } from './fixtures/synthetic-illumination-profile.js';

/* ------------------------------------------------------- fake sidecar --- */

type Handler = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void;

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function startServer(handler: Handler, listenOn: number | string = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) =>
    typeof listenOn === 'string' ? server.listen(listenOn, resolve) : server.listen(listenOn, '127.0.0.1', resolve),
  );
  const address = server.address();
  const url = typeof listenOn === 'string' ? `http://unix:${listenOn}:` : `http://127.0.0.1:${(address as { port: number }).port}`;
  return {
    url,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

const PNG_B64 = encodePng(4, 4, Buffer.alloc(64, 200)).toString('base64');
const REAL_RESULT = {
  classification: 'normal',
  confidence: 0.93,
  inferenceTimeMs: 52,
  modelVersion: 'efficientnet-b0-int8',
  preprocessTimeMs: 80,
  processedImage: { b64: PNG_B64, mime: 'image/png', width: 224, height: 224 },
};

function encryptedTriple(config: ReturnType<typeof makeTestConfig>): string[] {
  const vault = createFileVault(config);
  const dir = path.join(config.DATA_DIR, 'captures');
  fs.mkdirSync(dir, { recursive: true });
  return [0, 1, 2].map((i) => {
    const p = path.join(dir, `shot-${i}.png`);
    vault.write(p, generateFrame({ width: 32, height: 24, frameIndex: i }));
    return p;
  });
}

describe('sidecar client transport', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  it('parses the Pi unix-socket SIDECAR_URL form', () => {
    expect(parseUnixSocketUrl('http://unix:/run/peeksee/sidecar.sock:')).toBe('/run/peeksee/sidecar.sock');
    expect(parseUnixSocketUrl('http://127.0.0.1:8400')).toBeNull();
  });

  it('talks to a sidecar over a Unix socket (the production transport)', async () => {
    const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pk-')), 's.sock');
    const fake = await startServer((req, _b, res) => json(res, 200, { method: req.method, url: req.url }), sock);
    closers.push(fake.close);
    expect(await sidecarGet(fake.url, '/health', 2000)).toEqual({ method: 'GET', url: '/health' });
  });

  it('reports a missing socket as SIDECAR_UNAVAILABLE and a hung sidecar as SIDECAR_TIMEOUT', async () => {
    await expect(sidecarGet('http://unix:/nonexistent/peeksee.sock:', '/health', 500)).rejects.toMatchObject({
      status: 503,
      code: 'SIDECAR_UNAVAILABLE',
    });
    const hung = await startServer(() => undefined); // never answers
    closers.push(hung.close);
    await expect(sidecarGet(hung.url, '/health', 200)).rejects.toMatchObject({ status: 504, code: 'SIDECAR_TIMEOUT' });
  });
});

describe('onnx mode never fabricates', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  it('a sidecar response without the real processed image is an error, not a result', async () => {
    const { processedImage: _omit, ...withoutImage } = REAL_RESULT;
    const fake = await startServer((_req, _b, res) => json(res, 200, withoutImage));
    closers.push(fake.close);
    const config = { ...makeTestConfig(), INFERENCE_MODE: 'onnx' as const, SIDECAR_URL: fake.url };
    await expect(createInferenceService(config).infer({ imagePaths: encryptedTriple(config) })).rejects.toMatchObject({
      code: 'SIDECAR_BAD_RESPONSE',
    });
  });

  it('preprocess and infer share one cache key; the real result passes through unchanged', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fake = await startServer((req, body, res) => {
      bodies.push(JSON.parse(body));
      if (req.url === '/preprocess') {
        json(res, 200, { processedImage: REAL_RESULT.processedImage, elapsedMs: 5, meta: { shape: [1, 3, 224, 224], dtype: 'float32', mean: [], std: [] } });
      } else json(res, 200, REAL_RESULT);
    });
    closers.push(fake.close);
    const config = { ...makeTestConfig(), INFERENCE_MODE: 'onnx' as const, SIDECAR_URL: fake.url };
    const paths = encryptedTriple(config);
    const order = [...paths];
    await createImageProcessingService(config).preprocess(paths);
    const result = await createInferenceService(config).infer({ imagePaths: paths });
    expect(paths).toEqual(order); // inputs are not mutated (shot order kept)
    expect(bodies[0].cacheKey).toBeTruthy();
    expect(bodies[1].cacheKey).toBe(bodies[0].cacheKey);
    expect(result).toMatchObject({ provider: 'onnx', classification: 'normal', confidence: 0.93, modelVersion: 'efficientnet-b0-int8' });
    expect(result.gradCam).toBeUndefined(); // omitted by the sidecar → omitted here (no stand-in)
  });

  it('health uses GET /health and reports a missing model as MODEL_UNAVAILABLE', async () => {
    let loaded = false;
    const fake = await startServer((req, _b, res) =>
      req.method === 'GET' && req.url === '/health' ? json(res, 200, { ok: true, model: { loaded } }) : json(res, 405, {}),
    );
    closers.push(fake.close);
    const service = createInferenceService({ ...makeTestConfig(), INFERENCE_MODE: 'onnx', SIDECAR_URL: fake.url });
    expect(await service.health()).toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    loaded = true;
    expect(await service.health()).toBe('ok');
  });
});

/* ----------------------------------------------------------- GPIO --- */

function makeSysfs(chipName = 'pwmchip2') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-pwm-'));
  const chip = path.join(base, chipName);
  fs.mkdirSync(path.join(chip, 'pwm0'), { recursive: true });
  fs.mkdirSync(path.join(chip, 'pwm1'), { recursive: true });
  return { base, chip };
}

const shot = { id: 'x', path: 'x.jpg', mime: 'image/jpeg', width: 1, height: 1, provider: 'raspberrypi' as const, capturedAt: '' };

describe('raspberrypi LED control', () => {
  it('without a validated safety profile the factory is locked and never touches the PWM tree', async () => {
    const { base, chip } = makeSysfs('pwmchip0');
    const gpio = createGpioService({ GPIO_MODE: 'raspberrypi', PWM_CHIP: 'pwmchip0', PWM_PERIOD_NS: 2_000_000 }, { sysfsBase: base });
    await expect(gpio.setMode('ir')).rejects.toMatchObject({ status: 409, code: 'ILLUMINATION_NOT_VALIDATED' });
    await gpio.setMode('off');
    await gpio.shutdown?.();
    expect(fs.readdirSync(path.join(chip, 'pwm1'))).toEqual([]);
    expect((await gpio.getStatus()).safety).toMatchObject({ physical: true, locked: true });
  });

  it('uses PWM_CHIP and PWM_PERIOD_NS from the configuration (synthetic profile; level capped at its ceiling)', async () => {
    const { base, chip } = makeSysfs('pwmchip0');
    const gpio = createGpioService(
      { GPIO_MODE: 'raspberrypi', PWM_CHIP: 'pwmchip0', PWM_PERIOD_NS: 2_000_000 },
      { sysfsBase: base, safetyProfile: syntheticIlluminationProfile() },
    );
    await gpio.setMode('ir');
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'period'), 'utf8')).toBe('2000000');
    // Stored level 100 % is lowered to the synthetic 50 % ceiling before IR lights.
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'duty_cycle'), 'utf8')).toBe('1000000');
    await gpio.shutdown?.();
  });

  it('a failed LED restore never hides the camera error, and the white LED ends up off', async () => {
    const { base, chip } = makeSysfs();
    const gpio = createRaspberryPiGpioProvider({ sysfsBase: base });
    await gpio.setMode('ir');
    const run = gpio.runCaptureSequence(async () => {
      fs.rmSync(path.join(chip, 'pwm1'), { recursive: true }); // IR channel disappears mid-capture
      throw Object.assign(new Error('camera boom'), { code: 'CAMERA_CAPTURE_FAILED' });
    });
    await expect(run).rejects.toThrow('camera boom');
    expect(fs.readFileSync(path.join(chip, 'pwm0', 'duty_cycle'), 'utf8')).toBe('0');
  });

  it('a successful capture whose restore fails is reported (GPIO_UNAVAILABLE), LEDs off', async () => {
    const { base, chip } = makeSysfs();
    const gpio = createRaspberryPiGpioProvider({ sysfsBase: base });
    await gpio.setMode('ir');
    const run = gpio.runCaptureSequence(async () => {
      fs.rmSync(path.join(chip, 'pwm1'), { recursive: true });
      return shot;
    });
    await expect(run).rejects.toMatchObject({ code: 'GPIO_UNAVAILABLE' });
    expect(fs.readFileSync(path.join(chip, 'pwm0', 'duty_cycle'), 'utf8')).toBe('0');
    expect((await gpio.getStatus()).mode).toBe('off');
  });

  it('shutdown turns both LEDs off', async () => {
    const { base, chip } = makeSysfs();
    const gpio = createRaspberryPiGpioProvider({ sysfsBase: base });
    await gpio.setMode('white');
    await gpio.shutdown!();
    expect(fs.readFileSync(path.join(chip, 'pwm0', 'duty_cycle'), 'utf8')).toBe('0');
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'duty_cycle'), 'utf8')).toBe('0');
  });
});

/* ------------------------------------------------------ Pi camera --- */

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };

function fakeProcess(exitOnKill = true): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    if (exitOnKill) setImmediate(() => child.emit('exit', null));
    return true;
  });
  return child;
}

describe('raspberrypi camera provider', () => {
  it('prefers rpicam-* apps when installed, else libcamera-*', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-bin-'));
    expect(resolveCameraApps(dir)).toEqual(LIBCAMERA_APPS);
    fs.writeFileSync(path.join(dir, 'rpicam-vid'), '');
    fs.writeFileSync(path.join(dir, 'rpicam-still'), '');
    expect(resolveCameraApps(dir)).toEqual(RPICAM_APPS);
  });

  it('shares one preview process between viewers and stops it before a still', async () => {
    const vid = fakeProcess();
    const still = fakeProcess();
    const spawnFn = vi.fn((cmd: string) => (cmd === 'rpicam-vid' ? vid : still));
    const camera = createRaspberryPiCameraProvider({ spawnFn: spawnFn as never, apps: RPICAM_APPS, checkBinary: async () => ({ ok: true }) });

    const a = await camera.startPreview();
    const b = await camera.startPreview();
    expect(spawnFn.mock.calls.filter(([cmd]) => cmd === 'rpicam-vid')).toHaveLength(1);
    const ended = vi.fn();
    a.onEnd!(ended);
    b.onEnd!(ended);

    const pending = camera.captureStill();
    await new Promise((r) => setTimeout(r, 20)); // preview killed and exited
    expect(vid.kill).toHaveBeenCalledWith('SIGTERM');
    expect(ended).toHaveBeenCalledTimes(2); // viewers told to reconnect
    expect(spawnFn.mock.calls.at(-1)![0]).toBe('rpicam-still');
    still.stdout.emit('data', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    still.emit('close', 0);
    expect((await pending).provider).toBe('raspberrypi');
  });

  it('kills a hung still and reports CAMERA_TIMEOUT (503), never a fake image', async () => {
    const still = fakeProcess(false);
    const camera = createRaspberryPiCameraProvider({ spawnFn: vi.fn(() => still) as never, captureTimeoutMs: 50, checkBinary: async () => ({ ok: true }) });
    await expect(camera.captureStill()).rejects.toMatchObject({ status: 503, code: 'CAMERA_TIMEOUT' });
    expect(still.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('a missing camera app is CAMERA_UNAVAILABLE; a camera error carries the app’s error line', async () => {
    const missing = fakeProcess();
    const cam1 = createRaspberryPiCameraProvider({ spawnFn: vi.fn(() => missing) as never, checkBinary: async () => ({ ok: true }) });
    const p1 = cam1.captureStill();
    missing.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    await expect(p1).rejects.toMatchObject({ status: 503, code: 'CAMERA_UNAVAILABLE' });

    const broken = fakeProcess();
    const cam2 = createRaspberryPiCameraProvider({ spawnFn: vi.fn(() => broken) as never, checkBinary: async () => ({ ok: true }) });
    const p2 = cam2.captureStill();
    broken.stderr.emit('data', Buffer.from('[0:00:01] INFO Camera starting\nERROR: failed to acquire camera: Device or resource busy\n'));
    broken.emit('close', 255);
    await expect(p2).rejects.toThrow(/Device or resource busy/);
    expect((await cam2.health()).status).toBe('error');

    // No sensor attached: its own code and an actionable message (ribbon / config.txt).
    const none = fakeProcess();
    const cam3 = createRaspberryPiCameraProvider({ spawnFn: vi.fn(() => none) as never, checkBinary: async () => ({ ok: true }) });
    const p3 = cam3.captureStill();
    none.stderr.emit('data', Buffer.from('ERROR: *** no cameras available ***\n'));
    none.emit('close', 255);
    await expect(p3).rejects.toMatchObject({ status: 503, code: 'CAMERA_NOT_DETECTED', message: expect.stringMatching(/No camera detected.*ribbon/) });
  });
});

/* -------------------------------------------- traceability & release --- */

describe('capture source, labels and release', () => {
  let ctx: TestContext;
  afterEach(() => ctx?.cleanup());

  async function finishedScreening(overrides: Parameters<typeof createTestContext>[0] = {}, viaUpload = false) {
    ctx = await createTestContext(overrides);
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const admin = request.agent(ctx.app);
    await admin.post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
    const patient = (await admin.post('/api/patients').send({ fullName: 'Trace Patient', dob: '1950-01-01', gender: 'male' })).body
      .patient as { id: string };
    const id = (await admin.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' })).body.screening.id as number;
    if (viaUpload) {
      const png = encodePng(8, 8, Buffer.alloc(256, 90)).toString('base64');
      const frames = [0, 1, 2].map(() => ({ mime: 'image/png', data: png }));
      expect((await admin.post(`/api/screenings/${id}/capture-upload`).send({ eye: 'od', source: 'webcam', frames })).status).toBe(201);
    } else {
      expect((await admin.post(`/api/screenings/${id}/capture`).send({ eye: 'od' })).status).toBe(201);
    }
    expect((await admin.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' })).status).toBe(201);
    expect((await admin.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    return { admin, id };
  }

  it('records the capture source per image and exposes why a screening is not clinical', async () => {
    const { admin, id } = await finishedScreening({}, true);
    const rows = ctx.db.prepare(`SELECT capture_source FROM screening_images WHERE screening_id = ?`).all(id);
    expect(rows).toEqual([{ capture_source: 'webcam' }, { capture_source: 'webcam' }, { capture_source: 'webcam' }]);
    const detail = await admin.get(`/api/screenings/${id}`);
    expect(detail.body.nonClinical).toEqual([
      'simulated AI result (INFERENCE_MODE=mock)',
      'development capture source (webcam)',
    ]);
  });

  it('development units may release simulated results (they stay labeled)', async () => {
    const { admin, id } = await finishedScreening();
    const rows = ctx.db.prepare(`SELECT DISTINCT capture_source FROM screening_images WHERE screening_id = ?`).all(id);
    expect(rows).toEqual([{ capture_source: 'mock' }]);
    expect((await admin.post(`/api/screenings/${id}/release`)).status).toBe(200);
  });

  it('a production unit refuses to release simulated or development-capture results', async () => {
    const { admin, id } = await finishedScreening({ NODE_ENV: 'production', COOKIE_SECURE: false });
    const res = await admin.post(`/api/screenings/${id}/release`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_CLINICAL_RESULT');
    const status = ctx.db.prepare(`SELECT status FROM screenings WHERE id = ?`).get(id) as { status: string };
    expect(status.status).toBe('pending_review');
  });

  it('PDF header flags simulated AI and development captures, and nothing for a real screening', () => {
    const eye = (provider: 'mock' | 'onnx', captureSource: string | null) => ({
      captured: true,
      imagePath: 'x',
      captureSource,
      result: { provider } as never,
    });
    const none = { captured: false, imagePath: null, result: null };
    expect(simulationFlags({ eyes: { od: eye('mock', 'webcam'), os: none } })).toEqual([
      'SIMULATED RESULT - MOCK AI, NOT A REAL PREDICTION',
      'DEVELOPMENT CAPTURE - NOT A CLINICAL FUNDUS IMAGE',
    ]);
    expect(simulationFlags({ eyes: { od: eye('onnx', 'raspberrypi'), os: none } })).toEqual([]);
  });
});
