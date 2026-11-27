import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { applyStoredInferenceMode } from '../src/services/inferenceMode.js';
import { applyStoredDeviceSettings, type HostProbe } from '../src/routes/systemDevice.js';
import { createGpioService } from '../src/services/gpio/index.js';
import { createRaspberryPiGpioProvider } from '../src/services/gpio/raspberrypi.js';
import { createCupsPrinterProvider, createPrinterService } from '../src/services/printerService.js';
import { encodePng } from '../src/services/camera/mockFrames.js';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';

type Agent = ReturnType<typeof request.agent>;

/* ------------------------------------------------------- fake sidecar --- */

const PNG_B64 = encodePng(4, 4, Buffer.alloc(64, 200)).toString('base64');
const VALID_MODEL = Buffer.from('VALID-ONNX-BYTES');

interface FakeSidecar {
  url: string;
  loaded: boolean;
  inferCalls: { imagesB64: string[] }[];
  close: () => Promise<void>;
}

async function startFakeSidecar(): Promise<FakeSidecar> {
  const state: FakeSidecar = { url: '', loaded: false, inferCalls: [], close: async () => undefined };
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/health') {
        return send(res, 200, {
          ok: true,
          model: state.loaded
            ? { loaded: true, version: 'effnet-b0-int8-v1', path: '/opt/peeksee/sidecar/models/efficientnet/model_int8.onnx', inputLayout: 'NCHW', outputs: 2, outputType: 'logits', gradCam: true }
            : { loaded: false, error: 'Model file not found', path: '/opt/peeksee/sidecar/models/efficientnet/model_int8.onnx' },
        });
      }
      if (req.url === '/model') {
        const data = Buffer.from(JSON.parse(body).modelB64, 'base64');
        if (!data.equals(VALID_MODEL)) return send(res, 422, { error: { code: 'MODEL_INVALID', message: 'Failed to load model: protobuf parsing failed' } });
        state.loaded = true;
        return send(res, 200, {
          installed: true,
          sha256: 'a'.repeat(64),
          sizeBytes: data.length,
          model: { version: 'effnet-b0-int8-v1', path: '/x/model_int8.onnx', inputLayout: 'NCHW', outputs: 2, outputType: 'logits', gradCam: true },
          dryRunMs: 41.2,
        });
      }
      if (req.url === '/infer') {
        state.inferCalls.push(JSON.parse(body));
        return send(res, 200, {
          classification: 'referral', confidence: 0.71, inferenceTimeMs: 52, modelVersion: 'effnet-b0-int8-v1', preprocessTimeMs: 80,
          processedImage: { b64: PNG_B64, mime: 'image/png', width: 224, height: 224 },
          gradCam: { b64: PNG_B64, mime: 'image/png', width: 224, height: 224 },
        });
      }
      send(res, 404, { error: { code: 'NOT_FOUND' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  state.close = () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  return state;
}

const PI_HOST: HostProbe = {
  boardModel: () => 'Raspberry Pi 5 Model B Rev 1.0',
  cpuTemperatureC: () => 48.2,
  serviceState: async (unit) => (unit === 'peeksee-sidecar' ? 'failed' : 'active'),
  sleep: async () => undefined,
};

async function signedIn(ctx: TestContext, email: string, password: string): Promise<Agent> {
  const agent = request.agent(ctx.app);
  expect((await agent.post(loginPath(email)).send({ email, password })).status).toBe(200);
  return agent;
}

function audits(ctx: TestContext, action: string) {
  return ctx.db.prepare(`SELECT * FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as { actor_id: number; details: string }[];
}

async function setup(overrides: Parameters<typeof createTestContext>[0] = {}, host: HostProbe = PI_HOST) {
  const ctx = await createTestContext(overrides, { host });
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  return {
    ctx,
    sa: await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD),
    admin: await signedIn(ctx, 'admin@test.local', 'password-123'),
    hw: await signedIn(ctx, 'hw@test.local', 'password-123'),
  };
}

function uploadModel(agent: Agent, data: Buffer, query = 'versionLabel=v1.0-effnet-b0&notes=5-fold%20CV') {
  return agent.post(`/api/system/ai/model?${query}`).set('Content-Type', 'application/octet-stream').send(data);
}

/* ------------------------------------------------------------- AI model --- */

describe('AI Model (/api/system/ai)', () => {
  let sidecar: FakeSidecar;
  let t: Awaited<ReturnType<typeof setup>>;

  beforeEach(async () => {
    sidecar = await startFakeSidecar();
    t = await setup({ SIDECAR_URL: sidecar.url });
  });
  afterEach(async () => {
    t.ctx.cleanup();
    await sidecar.close();
  });

  it('reports the mode and the model state exactly as the sidecar reports it', async () => {
    const res = await t.sa.get('/api/system/ai');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: 'mock', modeSource: 'env', envMode: 'mock', sidecar: { reachable: true }, installed: null, lastTest: null });
    expect(res.body.model).toMatchObject({ loaded: false, fileName: 'model_int8.onnx' });
    expect(res.body).not.toHaveProperty('accuracy');
  });

  it('reports an unreachable sidecar instead of failing', async () => {
    await sidecar.close();
    const res = await t.sa.get('/api/system/ai');
    expect(res.status).toBe(200);
    expect(res.body.sidecar.reachable).toBe(false);
    expect(res.body.model).toBeNull();
  });

  it('ONNX mode is refused until the sidecar has a loaded model', async () => {
    const res = await t.sa.put('/api/system/ai/mode').send({ mode: 'onnx' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('MODEL_UNAVAILABLE');
    expect(t.ctx.config.INFERENCE_MODE).toBe('mock');
    await sidecar.close();
    expect((await t.sa.put('/api/system/ai/mode').send({ mode: 'onnx' })).body.error.code).toBe('SIDECAR_UNAVAILABLE');
  });

  it('upload → sidecar validates and installs → ONNX mode switches the live pipeline (audit-logged)', async () => {
    const up = await uploadModel(t.sa, VALID_MODEL);
    expect(up.status).toBe(201);
    expect(up.body.installed).toMatchObject({ versionLabel: 'v1.0-effnet-b0', notes: '5-fold CV', sha256: 'a'.repeat(64), sizeBytes: VALID_MODEL.length, modelVersion: 'effnet-b0-int8-v1', uploadedBy: 'Super Admin' });
    expect(up.body.model).toMatchObject({ loaded: true, version: 'effnet-b0-int8-v1', gradCam: true });
    expect(JSON.parse(audits(t.ctx, 'ai.model_uploaded')[0].details)).toMatchObject({ versionLabel: 'v1.0-effnet-b0', sha256: 'a'.repeat(64) });

    const on = await t.sa.put('/api/system/ai/mode').send({ mode: 'onnx' });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ mode: 'onnx', modeSource: 'setting', envMode: 'mock' });
    // The providers the screening flow uses follow the switch, and so does /api/meta.
    expect(t.ctx.inference.mode).toBe('onnx');
    expect(t.ctx.imageProcessing.mode).toBe('onnx');
    expect((await t.hw.get('/api/meta')).body.modes.inference).toBe('onnx');
    expect(JSON.parse(audits(t.ctx, 'ai.mode_changed')[0].details)).toEqual({ from: 'mock', to: 'onnx' });

    // Back to mock needs no model check.
    expect((await t.sa.put('/api/system/ai/mode').send({ mode: 'mock' })).status).toBe(200);
    expect(t.ctx.inference.mode).toBe('mock');
  });

  it('a stored choice wins over the environment on the next start', () => {
    t.ctx.db.prepare(`INSERT INTO system_settings (key, value) VALUES ('inference_mode', 'onnx')`).run();
    const cfg = { INFERENCE_MODE: 'mock' as 'mock' | 'onnx' };
    expect(applyStoredInferenceMode(t.ctx.db, cfg)).toBe('setting');
    expect(cfg.INFERENCE_MODE).toBe('onnx');
  });

  it('an invalid model is rejected by the sidecar; nothing is recorded as installed', async () => {
    const res = await uploadModel(t.sa, Buffer.from('not a model'));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MODEL_INVALID');
    expect((await t.sa.get('/api/system/ai')).body.installed).toBeNull();
    expect(JSON.parse(audits(t.ctx, 'ai.model_rejected')[0].details)).toMatchObject({ code: 'MODEL_INVALID', versionLabel: 'v1.0-effnet-b0' });
  });

  it('validates the upload (version label, raw body)', async () => {
    expect((await uploadModel(t.sa, VALID_MODEL, '')).status).toBe(400);
    expect((await uploadModel(t.sa, VALID_MODEL, 'versionLabel=v1&extra=1')).status).toBe(400);
    expect((await uploadModel(t.sa, Buffer.alloc(0))).status).toBe(400);
    const asJson = await t.sa.post('/api/system/ai/model?versionLabel=v1').send({ modelB64: 'x' });
    expect(asJson.status).toBe(400);
    expect(sidecar.loaded).toBe(false);
  });

  it('mode switch validates with zod', async () => {
    expect((await t.sa.put('/api/system/ai/mode').send({ mode: 'tflite' })).status).toBe(400);
    expect((await t.sa.put('/api/system/ai/mode').send({ mode: 'mock', force: true })).status).toBe(400);
  });

  it('test run in mock mode: labelled mock, nothing saved to a patient', async () => {
    const res = await t.sa.post('/api/system/ai/test').send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'mock', modelVersion: 'mock-1.0.0' });
    expect(res.body.sample.mime).toBe('image/png');
    expect(res.body.gradCamImage).not.toBeNull();
    expect(t.ctx.db.prepare(`SELECT count(*) AS n FROM ai_results`).get()).toEqual({ n: 0 });
    expect(t.ctx.db.prepare(`SELECT count(*) AS n FROM screenings`).get()).toEqual({ n: 0 });
    expect((await t.sa.get('/api/system/ai')).body.lastTest).toMatchObject({ provider: 'mock' });
    expect(audits(t.ctx, 'ai.test_run')).toHaveLength(1);
  });

  it('test run in ONNX mode goes through the sidecar with the three exposures', async () => {
    await uploadModel(t.sa, VALID_MODEL);
    await t.sa.put('/api/system/ai/mode').send({ mode: 'onnx' });
    const res = await t.sa.post('/api/system/ai/test').send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'onnx', classification: 'referral', confidence: 0.71, modelVersion: 'effnet-b0-int8-v1', gradCam: true });
    expect(sidecar.inferCalls).toHaveLength(1);
    expect(sidecar.inferCalls[0].imagesB64).toHaveLength(3);
    expect(t.ctx.db.prepare(`SELECT count(*) AS n FROM ai_results`).get()).toEqual({ n: 0 });
  });

  it('rejects cross-origin mode switches (CSRF guard)', async () => {
    expect((await t.sa.put('/api/system/ai/mode').set('Origin', 'https://evil.example').send({ mode: 'mock' })).status).toBe(403);
    expect(audits(t.ctx, 'ai.mode_changed')).toHaveLength(0);
  });

  it('403 for admin and healthworker, 401 signed out', async () => {
    for (const agent of [t.admin, t.hw]) {
      expect((await agent.get('/api/system/ai')).status).toBe(403);
      expect((await agent.put('/api/system/ai/mode').send({ mode: 'mock' })).status).toBe(403);
      expect((await uploadModel(agent, VALID_MODEL)).status).toBe(403);
      expect((await agent.post('/api/system/ai/test').send({})).status).toBe(403);
    }
    expect((await request(t.ctx.app).get('/api/system/ai')).status).toBe(401);
    expect(sidecar.loaded).toBe(false);
  });
});

/* ------------------------------------------------------ device/hardware --- */

describe('Device & Hardware (/api/system/device)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup();
  });
  afterEach(() => t.ctx.cleanup());

  function startLiveScreening() {
    const userId = (t.ctx.db.prepare(`SELECT id FROM users WHERE email = 'hw@test.local'`).get() as { id: number }).id;
    const patient = t.ctx.db.prepare(`INSERT INTO patients (full_name, dob, gender) VALUES ('Live Patient', '1950-01-01', 'male')`).run();
    t.ctx.db.prepare(`INSERT INTO screenings (patient_id, operator_id, status) VALUES (?, ?, 'in_progress')`).run(patient.lastInsertRowid, userId);
  }

  it('reports camera, LEDs, printer and Pi state, with mocks marked as mock', async () => {
    // Test clients connect over loopback; make them look like LAN devices (no browser on the Pi itself).
    t.ctx.db.prepare(`UPDATE sessions SET ip = '192.168.1.20'`).run();
    const res = await t.sa.get('/api/system/device');
    expect(res.status).toBe(200);
    expect(res.body.camera).toMatchObject({ mode: 'mock' });
    expect(res.body.leds).toMatchObject({ provider: 'mock', levels: { ir: 100, white: 100 }, defaults: null });
    expect(res.body.printer).toMatchObject({ mode: 'mock', printers: ['mock-printer'], jobsToday: 0, failedToday: 0, lastTest: null });
    expect(res.body.pi).toMatchObject({
      board: 'Raspberry Pi 5 Model B Rev 1.0',
      cpuTemperatureC: 48.2,
      services: { backend: 'active', sidecar: 'failed' },
      kiosk: 'not_detected',
    });
    const done = Object.fromEntries(res.body.pi.checklist.map((c: { key: string; done: boolean }) => [c.key, c.done]));
    // Mocks never count as set up.
    expect(done).toEqual({ board: true, camera: false, leds: false, printer: false, model: false });
    expect(res.body.busy).toBe(false);
  });

  it('off the Pi: no board, no temperature, services unavailable — still 200', async () => {
    const off = await setup({}, { boardModel: () => null, cpuTemperatureC: () => null, serviceState: async () => 'unavailable', sleep: async () => undefined });
    const res = await off.sa.get('/api/system/device');
    expect(res.status).toBe(200);
    expect(res.body.pi).toMatchObject({ board: null, cpuTemperatureC: null, services: { backend: 'unavailable', sidecar: 'unavailable' } });
    off.ctx.cleanup();
  });

  it('the kiosk shows as active while the Pi’s own browser has a live session', async () => {
    t.ctx.db.prepare(`UPDATE sessions SET ip = '127.0.0.1', last_seen_at = ? WHERE user_id = (SELECT id FROM users WHERE email = 'hw@test.local')`).run(new Date().toISOString());
    expect((await t.sa.get('/api/system/device')).body.pi.kiosk).toBe('active');
  });

  it('test frame: returned inline from the camera provider, never written to disk', async () => {
    const res = await t.sa.post('/api/system/device/camera/test-frame').send({});
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ provider: 'mock', image: { mime: 'image/png' } });
    expect(Buffer.from(res.body.image.b64, 'base64').subarray(1, 4).toString()).toBe('PNG');
    expect(fs.existsSync(path.join(t.ctx.config.DATA_DIR, 'captures'))).toBe(false);
    expect(audits(t.ctx, 'device.camera_test')).toHaveLength(1);
  });

  it('a failing camera surfaces its real error', async () => {
    const failing = await setup({ MOCK_CAMERA_FAIL: true });
    const res = await failing.sa.post('/api/system/device/camera/test-frame').send({});
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('CAMERA_UNAVAILABLE');
    failing.ctx.cleanup();
  });

  it('saves per-LED defaults: applied to the provider now and on the next start', async () => {
    const res = await t.sa.put('/api/system/device/leds').send({ ir: 60, white: 30 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ provider: 'mock', levels: { ir: 60, white: 30 } });
    expect((await t.ctx.gpio.getStatus()).levels).toEqual({ ir: 60, white: 30 });
    expect(JSON.parse(audits(t.ctx, 'device.led_defaults_saved')[0].details)).toEqual({ ir: 60, white: 30, provider: 'mock' });

    const fresh = createGpioService({ GPIO_MODE: 'mock' });
    applyStoredDeviceSettings(t.ctx.db, fresh, createPrinterService({ PRINTER_MODE: 'mock', PRINTER_NAME: '', MOCK_PRINTER_FAIL: false }));
    await new Promise((r) => setTimeout(r, 0));
    expect((await fresh.getStatus()).levels).toEqual({ ir: 60, white: 30 });

    expect((await t.sa.put('/api/system/device/leds').send({ ir: 101, white: 30 })).status).toBe(400);
    expect((await t.sa.put('/api/system/device/leds').send({ ir: 50.5, white: 30 })).status).toBe(400);
  });

  it('flash test runs IR then white and restores the previous state', async () => {
    await t.ctx.gpio.setLevel('ir', 40);
    const res = await t.sa.post('/api/system/device/leds/flash').send({ ir: 80, white: 20 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ provider: 'mock', steps: ['ir 80%', 'white 20%', 'restore off'] });
    const status = await t.ctx.gpio.getStatus();
    expect(status.mode).toBe('off');
    expect(status.levels).toEqual({ ir: 40, white: 100 });
    expect(audits(t.ctx, 'device.led_flash_test')).toHaveLength(1);
  });

  it('flash and test frame wait while a screening is in progress', async () => {
    startLiveScreening();
    expect((await t.sa.get('/api/system/device')).body.busy).toBe(true);
    for (const url of ['/api/system/device/leds/flash', '/api/system/device/camera/test-frame']) {
      const res = await t.sa.post(url).send(url.endsWith('flash') ? { ir: 50, white: 50 } : {});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SCREENING_IN_PROGRESS');
    }
  });

  it('printer test page: real provider result recorded; a failing printer is recorded as failed', async () => {
    const ok = await t.sa.post('/api/system/device/printer/test').send({});
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, provider: 'mock', printer: 'mock-printer' });
    expect((await t.sa.get('/api/system/overview')).body.health.printer.lastTest).toMatchObject({ ok: true });

    const failing = await setup({ MOCK_PRINTER_FAIL: true });
    const res = await failing.sa.post('/api/system/device/printer/test').send({});
    expect(res.status).toBe(503);
    expect((await failing.sa.get('/api/system/device')).body.printer.lastTest).toMatchObject({ ok: false, provider: 'mock' });
    expect(JSON.parse(audits(failing.ctx, 'device.printer_test')[0].details)).toMatchObject({ ok: false });
    failing.ctx.cleanup();
  });

  it('choosing a default printer needs CUPS', async () => {
    const res = await t.sa.put('/api/system/device/printer').send({ printer: 'mock-printer' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PRINTER_MOCK');
    expect((await t.sa.put('/api/system/device/printer').send({ printer: '' })).status).toBe(400);
  });

  it('rejects cross-origin writes (CSRF guard)', async () => {
    expect((await t.sa.put('/api/system/device/leds').set('Origin', 'https://evil.example').send({ ir: 1, white: 1 })).status).toBe(403);
    expect((await t.ctx.gpio.getStatus()).levels).toEqual({ ir: 100, white: 100 });
  });

  it('403 for admin and healthworker, 401 signed out', async () => {
    for (const agent of [t.admin, t.hw]) {
      expect((await agent.get('/api/system/device')).status).toBe(403);
      expect((await agent.post('/api/system/device/camera/test-frame').send({})).status).toBe(403);
      expect((await agent.put('/api/system/device/leds').send({ ir: 1, white: 1 })).status).toBe(403);
      expect((await agent.post('/api/system/device/leds/flash').send({ ir: 1, white: 1 })).status).toBe(403);
      expect((await agent.put('/api/system/device/printer').send({ printer: 'x' })).status).toBe(403);
      expect((await agent.post('/api/system/device/printer/test').send({})).status).toBe(403);
    }
    expect((await request(t.ctx.app).get('/api/system/device')).status).toBe(401);
    expect(audits(t.ctx, 'device.printer_test')).toHaveLength(0);
  });
});

/* ------------------------------------------------ provider-level changes --- */

describe('providers', () => {
  it('CUPS: lists destinations and uses the chosen default for jobs', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const cups = createCupsPrinterProvider({
      exec: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'lpstat') return { stdout: 'Brother_HL\nEpson_L3110\n', stderr: '' };
        return { stdout: 'request id is Epson_L3110-7 (1 file(s))', stderr: '' };
      },
    });
    expect(await cups.listPrinters()).toEqual(['Brother_HL', 'Epson_L3110']);
    cups.setDefaultPrinter('Epson_L3110');
    const job = await cups.print({ pdfData: Buffer.from('%PDF'), jobName: 'test' });
    expect(job).toEqual({ jobId: 'Epson_L3110-7', printer: 'Epson_L3110' });
    expect(calls.at(-1)!.args).toEqual(['-d', 'Epson_L3110', '-t', 'test']);
  });

  it('CUPS missing: listing fails with PRINTER_UNAVAILABLE (no fake list)', async () => {
    const cups = createCupsPrinterProvider({ exec: async () => { throw Object.assign(new Error('spawn lpstat ENOENT'), { code: 'ENOENT' }); } });
    await expect(cups.listPrinters()).rejects.toMatchObject({ status: 503, code: 'PRINTER_UNAVAILABLE' });
  });

  it('Pi GPIO: per-LED levels drive the right PWM channel', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pwm-'));
    const chip = path.join(base, 'pwmchip2');
    for (const ch of ['pwm0', 'pwm1']) {
      fs.mkdirSync(path.join(chip, ch), { recursive: true });
      for (const f of ['duty_cycle', 'period', 'enable']) fs.writeFileSync(path.join(chip, ch, f), '0');
    }
    fs.writeFileSync(path.join(chip, 'export'), '');
    const gpio = createRaspberryPiGpioProvider({ sysfsBase: base });
    const duty = (ch: string) => fs.readFileSync(path.join(chip, ch, 'duty_cycle'), 'utf8');

    await gpio.setMode('ir');
    await gpio.setLevel('white', 30); // white is off: nothing written to it yet
    expect(duty('pwm0')).toBe('0');
    await gpio.setLevel('ir', 60); // IR is lit: applied at once
    expect(duty('pwm1')).toBe('600000');
    await gpio.runCaptureSequence(async () => {
      expect(duty('pwm0')).toBe('300000'); // white at its own level during capture
      expect(duty('pwm1')).toBe('0');
      return { id: 'x', path: 'x.jpg', mime: 'image/jpeg', width: 1, height: 1, provider: 'raspberrypi', capturedAt: '' };
    });
    expect(duty('pwm1')).toBe('600000'); // IR restored at its level
    expect((await gpio.getStatus()).levels).toEqual({ ir: 60, white: 30 });
    fs.rmSync(base, { recursive: true, force: true });
  });
});
