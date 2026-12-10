import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';
import type { AppConfig } from '../src/config.js';
import { assertIlluminationAllowed } from '../src/services/gpio/illuminationPolicy.js';

/**
 * Safety: in camera-only development mode PeekSee never issues an
 * illumination command, whoever asks. Every LED route is refused with 409
 * ILLUMINATION_DISABLED before the GPIO provider is touched; auth, role,
 * CSRF and the other hardware modes behave exactly as before.
 */

const LED_COMMANDS = [
  { role: 'healthworker', method: 'post', url: '/api/gpio/mode', body: { mode: 'ir' } },
  { role: 'healthworker', method: 'post', url: '/api/gpio/intensity', body: { percent: 80 } },
  { role: 'superadmin', method: 'put', url: '/api/system/device/leds', body: { ir: 80, white: 20 } },
  { role: 'superadmin', method: 'post', url: '/api/system/device/leds/flash', body: { ir: 80, white: 20 } },
] as const;

describe('assertIlluminationAllowed', () => {
  it('refuses only HARDWARE_MODE=pi-camera-only', () => {
    expect(() => assertIlluminationAllowed({ HARDWARE_MODE: 'pi-camera-only' })).toThrow(
      expect.objectContaining({ status: 409, code: 'ILLUMINATION_DISABLED' }),
    );
    expect(() => assertIlluminationAllowed({ HARDWARE_MODE: 'mock' })).not.toThrow();
    expect(() => assertIlluminationAllowed({ HARDWARE_MODE: 'raspberrypi' })).not.toThrow();
  });
});

describe('LED / GPIO routes by hardware mode', () => {
  let ctx: TestContext;
  afterEach(() => ctx?.cleanup());

  async function setup(overrides: Partial<AppConfig>) {
    ctx = await createTestContext(overrides);
    await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
    await insertActiveUser(ctx.db, 'superadmin', 'sa@test.local');
    const agents: Record<string, ReturnType<typeof request.agent>> = {
      healthworker: request.agent(ctx.app),
      superadmin: request.agent(ctx.app),
    };
    await agents.healthworker.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' });
    await agents.superadmin.post(loginPath('sa@test.local')).send({ email: 'sa@test.local', password: 'password-123' });
    const spies = {
      setMode: vi.spyOn(ctx.gpio, 'setMode'),
      setIntensity: vi.spyOn(ctx.gpio, 'setIntensity'),
      setLevel: vi.spyOn(ctx.gpio, 'setLevel'),
      getStatus: vi.spyOn(ctx.gpio, 'getStatus'),
      runCaptureSequence: vi.spyOn(ctx.gpio, 'runCaptureSequence'),
    };
    return { agents, spies };
  }

  it('camera-only: every illumination command is refused with 409, no GPIO driver call, no state change, no audit entry', async () => {
    const { agents, spies } = await setup({ HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'mock' });
    const before = await ctx.gpio.getStatus();
    spies.getStatus.mockClear();
    const auditBefore = (ctx.db.prepare(`SELECT COUNT(*) AS n FROM audit_logs`).get() as { n: number }).n;

    for (const c of LED_COMMANDS) {
      const res = await agents[c.role][c.method](c.url).send(c.body);
      expect(res.status, c.url).toBe(409);
      expect(res.body.error, c.url).toMatchObject({ code: 'ILLUMINATION_DISABLED', details: { hardwareMode: 'pi-camera-only' } });
      expect(res.body.error.message).toMatch(/No LED or GPIO command was sent/);
    }
    // Even an invalid body gets the same answer: the mode check comes first.
    expect((await agents.healthworker.post('/api/gpio/mode').send({ mode: 'strobe' })).status).toBe(409);

    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
    expect(await ctx.gpio.getStatus()).toEqual(before);
    expect((await ctx.gpio.getStatus()).mode).toBe('off');
    const auditAfter = (ctx.db.prepare(`SELECT COUNT(*) AS n FROM audit_logs`).get() as { n: number }).n;
    expect(auditAfter).toBe(auditBefore);
  });

  it('camera-only: reading the status stays allowed (read-only)', async () => {
    const { agents } = await setup({ HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'mock' });
    const res = await agents.healthworker.get('/api/gpio/status');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'mock', mode: 'off' });
  });

  it('camera-only: authentication, role and CSRF checks still come first', async () => {
    const { agents } = await setup({ HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'mock' });
    expect((await request(ctx.app).post('/api/gpio/mode').send({ mode: 'ir' })).status).toBe(401);
    // A health worker may not use the SuperAdmin device LED routes.
    expect((await agents.healthworker.put('/api/system/device/leds').send({ ir: 1, white: 1 })).status).toBe(403);
    // Foreign origin: the CSRF guard answers before anything else.
    const csrf = await agents.healthworker.post('/api/gpio/mode').set('Origin', 'https://evil.example').send({ mode: 'ir' });
    expect(csrf.status).toBe(403);
  });

  it('mock development mode: commands still work (simulated GPIO) and are audited', async () => {
    const { agents, spies } = await setup({ HARDWARE_MODE: 'mock', GPIO_MODE: 'mock' });
    const res = await agents.healthworker.post('/api/gpio/mode').send({ mode: 'ir' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mode: 'ir' });
    expect(spies.setMode).toHaveBeenCalledWith('ir');
    expect((await agents.healthworker.post('/api/gpio/intensity').send({ percent: 50 })).status).toBe(200);
    expect(spies.setIntensity).toHaveBeenCalledWith(50);
    const audit = ctx.db.prepare(`SELECT action FROM audit_logs WHERE action = 'gpio.mode_changed'`).all();
    expect(audit).toHaveLength(1);
  });
});
