import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, type TestContext, loginPath } from './helpers.js';
import { createMockGpioProvider } from '../src/services/gpio/mock.js';
import { createRaspberryPiGpioProvider } from '../src/services/gpio/raspberrypi.js';

describe('gpio mock provider', () => {
  it('logs the correct IR → white → capture → restore sequence', async () => {
    const log: string[] = [];
    const gpio = createMockGpioProvider({ log: (s) => log.push(s) });

    await gpio.setMode('ir'); // operator aligns in IR
    const { steps, result } = await gpio.runCaptureSequence(async () => ({
      id: 'cap1',
      path: 'cap1.png',
      mime: 'image/png',
      width: 640,
      height: 480,
      provider: 'mock',
      capturedAt: new Date().toISOString(),
    }));

    expect(steps).toEqual(['white on', 'capture done', 'restore ir']);
    expect(result.id).toBe('cap1');
    // Full log proves IR came first, white during the capture, IR restored.
    expect(log).toEqual(['gpio: mode ir', 'gpio: white on', 'gpio: capture done', 'gpio: restore ir']);
    expect((await gpio.getStatus()).mode).toBe('ir');
  });

  it('clamps intensity to 0..100', async () => {
    const gpio = createMockGpioProvider();
    await gpio.setIntensity(250);
    expect((await gpio.getStatus()).intensity).toBe(100);
    await gpio.setIntensity(-10);
    expect((await gpio.getStatus()).intensity).toBe(0);
  });
});

describe('raspberrypi gpio provider (fake sysfs)', () => {
  function makeSysfs() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-pwm-'));
    const chip = path.join(base, 'pwmchip2');
    fs.mkdirSync(path.join(chip, 'pwm0'), { recursive: true });
    fs.mkdirSync(path.join(chip, 'pwm1'), { recursive: true });
    return base;
  }

  it('reports unavailable when the sysfs tree is missing and never crashes', async () => {
    const gpio = createRaspberryPiGpioProvider({ sysfsBase: path.join(os.tmpdir(), 'does-not-exist-pwm') });
    const status = await gpio.getStatus();
    expect(status.available).toBe(false);
    await expect(gpio.setMode('ir')).rejects.toMatchObject({ status: 503, code: 'GPIO_UNAVAILABLE' });
  });

  it('writes duty cycles for the IR/white sequence', async () => {
    const base = makeSysfs();
    const gpio = createRaspberryPiGpioProvider({ sysfsBase: base });
    const chip = path.join(base, 'pwmchip2');

    await gpio.setMode('ir');
    expect(fs.readFileSync(path.join(chip, 'pwm0', 'duty_cycle'), 'utf8')).toBe('0'); // white off
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'duty_cycle'), 'utf8')).toBe('1000000'); // IR full

    await gpio.setIntensity(50);
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'duty_cycle'), 'utf8')).toBe('500000');

    const steps: string[] = [];
    const { steps: seqSteps } = await gpio.runCaptureSequence(async () => {
      expect(fs.readFileSync(path.join(chip, 'pwm0', 'duty_cycle'), 'utf8')).toBe('500000'); // white on during capture
      steps.push('capture');
      return { id: 'x', path: 'x.jpg', mime: 'image/jpeg', width: 3280, height: 2464, provider: 'raspberrypi', capturedAt: '' };
    });
    expect(seqSteps).toEqual(['white on', 'capture done', 'restore ir']);
    expect(steps).toEqual(['capture']);
    // IR restored for the next eye.
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'duty_cycle'), 'utf8')).toBe('500000');
    fs.rmSync(base, { recursive: true, force: true });
  });
});

describe('gpio HTTP endpoints', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    ctx = await createTestContext();
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
  });
  afterEach(() => ctx.cleanup());

  it('mode and intensity endpoints work and are audit-logged', async () => {
    const mode = await hw.post('/api/gpio/mode').send({ mode: 'ir' });
    expect(mode.status).toBe(200);
    expect((await hw.get('/api/gpio/status')).body.mode).toBe('ir');
    expect((await hw.post('/api/gpio/intensity').send({ percent: 40 })).status).toBe(200);

    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map(
      (r) => r.action,
    );
    expect(actions).toContain('gpio.mode_changed');
    expect(actions).toContain('gpio.intensity_changed');

    expect((await hw.post('/api/gpio/mode').send({ mode: 'purple' })).status).toBe(400);
  });

  it('a forced GPIO failure surfaces as a 503 error state and the app keeps serving', async () => {
    // Same app, but replace the gpio provider with an always-unavailable one.
    const { createApp } = await import('../src/app.js');
    const { createRaspberryPiGpioProvider } = await import('../src/services/gpio/raspberrypi.js');
    const failingGpio = createRaspberryPiGpioProvider({ sysfsBase: path.join(os.tmpdir(), 'no-such-pwm-chip') });
    const app = createApp({
      db: ctx.db,
      config: ctx.config,
      camera: ctx.camera,
      gpio: failingGpio,
      imageProcessing: ctx.imageProcessing,
      inference: ctx.inference,
      printer: ctx.printer,
      audit: ctx.audit,
      logger: false,
    });
    const agent = request.agent(app);
    await agent.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });

    const res = await agent.post('/api/gpio/mode').send({ mode: 'white' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('GPIO_UNAVAILABLE');

    // The app itself is healthy — no crash.
    expect((await request(app).get('/api/health')).status).toBe(200);
  });
});
