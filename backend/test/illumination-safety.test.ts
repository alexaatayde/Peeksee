import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createGpioService, type GpioProvider, type LedMode } from '../src/services/gpio/index.js';
import { createMockGpioProvider } from '../src/services/gpio/mock.js';
import {
  checkIlluminationSafetyProfile,
  createLockedGpioProvider,
  loadIlluminationSafetyProfile,
  withIlluminationLimits,
  type SafetyTimers,
} from '../src/services/gpio/illuminationSafety.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';
import { syntheticIlluminationProfile } from './fixtures/synthetic-illumination-profile.js';

/**
 * Physical illumination is fail-closed (services/gpio/illuminationSafety.ts):
 * GPIO_MODE=raspberrypi without a complete safety profile is LOCKED and never
 * touches the PWM tree; a mock camera can never drive physical LEDs; with a
 * profile, ceilings and automatic cutoffs apply. No real GPIO: fake sysfs
 * trees, mock providers and SYNTHETIC limits (not validated values).
 */

const shot = { id: 'x', path: 'x.jpg', mime: 'image/jpeg', width: 1, height: 1, provider: 'raspberrypi' as const, capturedAt: '' };

/** A fake PWM sysfs tree; any file written into it shows up here. */
function fakeSysfs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-pwm-'));
  const chip = path.join(base, 'pwmchip2');
  fs.mkdirSync(path.join(chip, 'pwm0'), { recursive: true });
  fs.mkdirSync(path.join(chip, 'pwm1'), { recursive: true });
  const written = () =>
    ['pwm0', 'pwm1', '.'].flatMap((d) => fs.readdirSync(path.join(chip, d)).filter((f) => !f.startsWith('pwm')));
  return { base, chip, written };
}

/** Manual timers: tests fire the cutoff explicitly. */
function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  const timers: SafetyTimers = {
    setTimeout: (fn) => {
      const id = next++;
      pending.set(id, fn);
      return id;
    },
    clearTimeout: (id) => void pending.delete(id as number),
  };
  return {
    timers,
    count: () => pending.size,
    fireAll: async () => {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) fn();
      await new Promise((r) => setTimeout(r, 5));
    },
  };
}

describe('illumination safety profile', () => {
  it('no profile, an unreadable file or an incomplete record leaves physical illumination locked', () => {
    const unset = loadIlluminationSafetyProfile(undefined);
    expect(unset.profile).toBeNull();
    expect(unset.missing[0]).toMatch(/ILLUMINATION_SAFETY_PROFILE is not set/);
    expect(unset.missing.join(' ')).toMatch(/optical-safety validation/);
    expect(unset.missing.join(' ')).toMatch(/independent hardware fail-off/);

    const unreadable = loadIlluminationSafetyProfile(path.join(os.tmpdir(), 'no-such-profile.json'));
    expect(unreadable.profile).toBeNull();
    expect(unreadable.missing[0]).toMatch(/could not be read/);

    const { opticalSafetyValidation: _o, independentHardwareCutoff: _c, ...partial } = syntheticIlluminationProfile();
    void _o;
    void _c;
    const incomplete = checkIlluminationSafetyProfile(partial);
    expect(incomplete.profile).toBeNull();
    expect(incomplete.missing).toEqual([
      expect.stringMatching(/optical-safety validation/),
      expect.stringMatching(/independent hardware fail-off/),
    ]);
  });

  it('limits must be present and positive; no default limits exist', () => {
    const base = syntheticIlluminationProfile();
    for (const limits of [undefined, { ir: base.limits.ir }, { ir: { maxDutyPct: 0, maxOnMs: 100 }, white: base.limits.white }, { ir: base.limits.ir, white: { maxDutyPct: 40, maxOnMs: 0 } }]) {
      const result = checkIlluminationSafetyProfile({ ...base, limits });
      expect(result.profile, JSON.stringify(limits)).toBeNull();
      expect(result.missing.join(' ')).toMatch(/validated per-LED limits/);
    }
    // A bare flag is not a profile.
    expect(checkIlluminationSafetyProfile(true).profile).toBeNull();
    expect(checkIlluminationSafetyProfile({ validated: true }).profile).toBeNull();
    expect(checkIlluminationSafetyProfile(base).profile).not.toBeNull();
  });

  it('reads a complete profile from ILLUMINATION_SAFETY_PROFILE', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-profile-')), 'profile.json');
    fs.writeFileSync(file, JSON.stringify(syntheticIlluminationProfile()));
    expect(loadIlluminationSafetyProfile(file)).toMatchObject({ profile: { limits: { white: { maxDutyPct: 40 } } }, missing: [] });
  });
});

describe('locked physical provider (GPIO_MODE=raspberrypi, not validated)', () => {
  it('refuses every on-command and the capture sequence without writing a single PWM file', async () => {
    const { base, written } = fakeSysfs();
    const gpio = createGpioService({ GPIO_MODE: 'raspberrypi' }, { sysfsBase: base });
    for (const mode of ['ir', 'white'] as const) {
      await expect(gpio.setMode(mode)).rejects.toMatchObject({ status: 409, code: 'ILLUMINATION_NOT_VALIDATED' });
    }
    await expect(gpio.setIntensity(10)).rejects.toMatchObject({ code: 'ILLUMINATION_NOT_VALIDATED' });
    await expect(gpio.setLevel('white', 10)).rejects.toMatchObject({ code: 'ILLUMINATION_NOT_VALIDATED' });
    let captured = false;
    await expect(
      gpio.runCaptureSequence(async () => {
        captured = true;
        return shot;
      }),
    ).rejects.toMatchObject({ code: 'ILLUMINATION_NOT_VALIDATED' });
    expect(captured).toBe(false);
    await gpio.setMode('off'); // accepted: nothing was ever on
    await gpio.shutdown?.();
    expect(written()).toEqual([]);
    expect(await gpio.getStatus()).toMatchObject({
      provider: 'raspberrypi',
      mode: 'off',
      available: false,
      safety: { physical: true, locked: true, missing: expect.arrayContaining([expect.stringMatching(/not set/)]) },
    });
  });
});

describe('hardware mode combinations', () => {
  const base = {
    DB_KEY: 'test-key-0123456789abcdef',
    JWT_SECRET: 'test-secret-0123456789abcdef',
    SUPERADMIN_EMAIL: 'sa@test.local',
    SUPERADMIN_PASSWORD: 'superadmin-pw',
  } as NodeJS.ProcessEnv;
  it('a mock camera can never drive physical LEDs', () => {
    expect(() => loadConfig({ ...base, HARDWARE_MODE: 'mock', GPIO_MODE: 'raspberrypi' })).toThrow(/HARDWARE_MODE=mock .* GPIO_MODE=mock/);
    expect(() => loadConfig({ ...base, HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'raspberrypi' })).toThrow(/GPIO_MODE=mock/);
    expect(loadConfig({ ...base, HARDWARE_MODE: 'mock', GPIO_MODE: 'mock' }).GPIO_MODE).toBe('mock');
    expect(loadConfig({ ...base, HARDWARE_MODE: 'raspberrypi', GPIO_MODE: 'raspberrypi' }).GPIO_MODE).toBe('raspberrypi');
  });
});

describe('LED routes with physical illumination locked', () => {
  let ctx: TestContext;
  let app: ReturnType<typeof createApp>;
  let locked: GpioProvider;
  const agents: Record<string, ReturnType<typeof request.agent>> = {};

  beforeEach(async () => {
    ctx = await createTestContext();
    locked = createLockedGpioProvider(loadIlluminationSafetyProfile(undefined).missing);
    app = createApp({
      db: ctx.db,
      config: ctx.config,
      camera: ctx.camera,
      gpio: locked,
      imageProcessing: ctx.imageProcessing,
      inference: ctx.inference,
      printer: ctx.printer,
      audit: ctx.audit,
      logger: false,
    });
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    await insertActiveUser(ctx.db, 'superadmin', 'sa@test.local');
    await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    for (const [role, email, portal] of [
      ['healthworker', 'hw@test.local', ''],
      ['superadmin', 'sa@test.local', ''],
      ['patient', 'pt@test.local', '/api/auth/patient/login'],
    ] as const) {
      agents[role] = request.agent(app);
      expect((await agents[role].post(portal || loginPath(email)).send({ email, password: 'password-123' })).status).toBe(200);
    }
  });
  afterEach(() => ctx.cleanup());

  const auditCount = (action: string) =>
    (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = ?`).get(action) as { n: number }).n;

  it('every on-command is refused (409 ILLUMINATION_NOT_VALIDATED) and nothing is audit-logged as done', async () => {
    const commands = [
      ['healthworker', 'post', '/api/gpio/mode', { mode: 'ir' }],
      ['healthworker', 'post', '/api/gpio/mode', { mode: 'white' }],
      ['healthworker', 'post', '/api/gpio/intensity', { percent: 10 }],
      ['superadmin', 'put', '/api/system/device/leds', { ir: 10, white: 10 }],
      ['superadmin', 'post', '/api/system/device/leds/flash', { ir: 10, white: 10 }],
    ] as const;
    for (const [role, method, url, body] of commands) {
      const res = await agents[role][method](url).send(body);
      expect(res.status, `${method} ${url} ${JSON.stringify(body)}`).toBe(409);
      expect(res.body.error.code, url).toBe('ILLUMINATION_NOT_VALIDATED');
    }
    expect(auditCount('gpio.mode_changed') + auditCount('gpio.intensity_changed') + auditCount('device.led_flash_test')).toBe(0);
    expect(auditCount('device.led_defaults_saved')).toBe(0);
    // Off is accepted (no-op) and the status says why the LEDs are locked.
    expect((await agents.healthworker.post('/api/gpio/mode').send({ mode: 'off' })).status).toBe(200);
    const status = await agents.healthworker.get('/api/gpio/status');
    expect(status.body).toMatchObject({ mode: 'off', available: false, safety: { locked: true } });
  });

  it('a capture that needs illumination is refused and stores nothing', async () => {
    // Registered by the SuperAdmin (front desk with or without the role split); screened by the operator.
    const patient = (await agents.superadmin.post('/api/patients').send({ fullName: 'Synthetic Target', dob: '1960-01-01', gender: 'male' })).body.patient;
    const id = (await agents.healthworker.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' })).body.screening.id;
    const res = await agents.healthworker.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ILLUMINATION_NOT_VALIDATED');
    expect(ctx.db.prepare(`SELECT count(*) FROM screening_images WHERE screening_id = ?`).pluck().get(id)).toBe(0);
  });

  it('unauthorized callers cannot reach LED control at all', async () => {
    for (const [method, url, body] of [
      ['post', '/api/gpio/mode', { mode: 'ir' }],
      ['post', '/api/gpio/intensity', { percent: 10 }],
      ['get', '/api/gpio/status', undefined],
    ] as const) {
      expect((await request(app)[method](url).send(body)).status, `anonymous ${url}`).toBe(401);
      expect((await agents.patient[method](url).send(body)).status, `patient ${url}`).toBe(403);
    }
    for (const [method, url] of [['put', '/api/system/device/leds'], ['post', '/api/system/device/leds/flash']] as const) {
      expect((await agents.healthworker[method](url).send({ ir: 10, white: 10 })).status, `healthworker ${url}`).toBe(403);
    }
  });
});

describe('validated limits (SYNTHETIC profile): ceilings and automatic cutoff', () => {
  const limits = syntheticIlluminationProfile().limits;

  function setup(inner: GpioProvider = createMockGpioProvider()) {
    const t = manualTimers();
    return { gpio: withIlluminationLimits(inner, limits, t.timers), inner, t };
  }

  it('refuses levels above a LED ceiling and lowers a stored level before that LED lights', async () => {
    const { gpio, inner } = setup();
    await expect(gpio.setLevel('white', 41)).rejects.toMatchObject({ status: 409, code: 'ILLUMINATION_LIMIT_EXCEEDED', details: { led: 'white', maxDutyPct: 40 } });
    await expect(gpio.setIntensity(45)).rejects.toMatchObject({ code: 'ILLUMINATION_LIMIT_EXCEEDED' }); // over white's 40
    await gpio.setLevel('ir', 50);
    expect((await inner.getStatus()).levels).toEqual({ ir: 50, white: 100 }); // mock default 100 untouched until white lights
    await gpio.setMode('white');
    expect((await inner.getStatus()).levels.white).toBe(40);
  });

  it('cuts IR off automatically after its maximum on-time; Off disarms the timer', async () => {
    const { gpio, t } = setup();
    await gpio.setMode('ir');
    expect(t.count()).toBe(1);
    await gpio.setMode('off');
    expect(t.count()).toBe(0);
    await gpio.setMode('ir');
    await t.fireAll();
    const status = await gpio.getStatus();
    expect(status.mode).toBe('off');
    expect(status.safety?.lastCutoff).toMatchObject({ mode: 'ir', reason: 'max-on-time', ledsOff: true });
  });

  it('a capture that outlasts the white limit is aborted with both LEDs off', async () => {
    const { gpio, t } = setup();
    await gpio.setMode('ir');
    // Camera hangs; the outcome is collected at once (no unhandled rejection).
    const run = gpio.runCaptureSequence(() => new Promise(() => undefined)).then(
      () => null,
      (err: unknown) => err,
    );
    await new Promise((r) => setTimeout(r, 5));
    expect((await gpio.getStatus()).mode).toBe('white');
    await t.fireAll();
    expect(await run).toMatchObject({ code: 'ILLUMINATION_TIMEOUT' });
    const status = await gpio.getStatus();
    expect(status.mode).toBe('off');
    expect(status.safety?.lastCutoff).toMatchObject({ mode: 'white', reason: 'capture-timeout', ledsOff: true });
    expect(t.count()).toBe(0); // nothing re-armed: everything is off
  });

  it('a failed capture leaves both LEDs off; a successful one restores IR and re-arms its cutoff', async () => {
    const { gpio, t } = setup();
    await gpio.setMode('ir');
    await expect(gpio.runCaptureSequence(async () => Promise.reject(new Error('camera boom')))).rejects.toThrow('camera boom');
    expect((await gpio.getStatus()).mode).toBe('off');
    expect((await gpio.getStatus()).safety?.lastCutoff).toMatchObject({ reason: 'capture-failed', ledsOff: true });

    await gpio.setMode('ir');
    const out = await gpio.runCaptureSequence(async () => shot);
    expect(out.steps).toEqual(['white on', 'capture done', 'restore ir']);
    expect((await gpio.getStatus()).mode).toBe('ir');
    expect(t.count()).toBe(1);
  });

  it('a failing LED command falls back to shutdown and reports the cutoff', async () => {
    const mock = createMockGpioProvider();
    let shutdowns = 0;
    const flaky: GpioProvider = {
      ...mock,
      mode: 'raspberrypi',
      setMode: async (m: LedMode) => {
        if (m !== 'ir') return mock.setMode(m);
        await mock.setMode('ir'); // partly applied, then the write fails
        throw Object.assign(new Error('write failed'), { code: 'GPIO_UNAVAILABLE' });
      },
      shutdown: async () => {
        shutdowns += 1;
        await mock.setMode('off');
      },
    };
    const { gpio, t } = setup(flaky);
    await expect(gpio.setMode('ir')).rejects.toThrow('write failed');
    expect((await gpio.getStatus()).mode).toBe('off');
    expect((await gpio.getStatus()).safety?.lastCutoff).toMatchObject({ mode: 'ir', reason: 'command-failed', ledsOff: true });
    expect(shutdowns).toBe(0); // setMode('off') worked, no fallback needed
    expect(t.count()).toBe(0);
  });

  it('with a synthetic profile the real PWM provider is capped and cut off on a fake sysfs tree', async () => {
    const { base, chip } = fakeSysfs();
    const t = manualTimers();
    const gpio = createGpioService({ GPIO_MODE: 'raspberrypi', PWM_PERIOD_NS: 1_000_000 }, { sysfsBase: base, safetyProfile: syntheticIlluminationProfile(), safetyTimers: t.timers });
    await gpio.setMode('ir');
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'duty_cycle'), 'utf8')).toBe('500000'); // 50 % synthetic ceiling
    await t.fireAll();
    expect(fs.readFileSync(path.join(chip, 'pwm1', 'duty_cycle'), 'utf8')).toBe('0');
    expect(fs.readFileSync(path.join(chip, 'pwm0', 'duty_cycle'), 'utf8')).toBe('0');
  });
});
