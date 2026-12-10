import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, type TestContext } from './helpers.js';
import { detectRaspberryPi, isRaspberryPiHost } from '../src/services/hostInfo.js';

describe('detectRaspberryPi (where the backend really runs)', () => {
  it('is true only when the device tree names a Raspberry Pi', () => {
    expect(detectRaspberryPi(() => 'Raspberry Pi 5 Model B Rev 1.0\0')).toBe(true);
    expect(detectRaspberryPi(() => 'Some Other Board\0')).toBe(false);
  });

  it('is false without a device tree (a development Mac)', () => {
    expect(
      detectRaspberryPi(() => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }),
    ).toBe(false);
  });
});

describe('/api/meta host report', () => {
  let ctx: TestContext;
  afterEach(() => ctx.cleanup());

  it('reports the real host separately from the configured HARDWARE_MODE', async () => {
    // Configured like the Pi unit, but this test process is not on a Pi
    // unless the device tree says so: the configuration alone never claims it.
    ctx = await createTestContext({ HARDWARE_MODE: 'pi-camera-only', GPIO_MODE: 'mock' });
    const meta = (await request(ctx.app).get('/api/meta')).body;
    expect(meta.modes.hardware).toBe('pi-camera-only');
    expect(meta.host).toEqual({ raspberryPi: isRaspberryPiHost() });
    expect(meta.host.raspberryPi).toBe(detectRaspberryPi());
  });
});
