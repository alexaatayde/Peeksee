import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext, insertActiveUser, loginCookie, type TestContext } from './helpers.js';

/** Minimal JPEG-looking body (SOI marker + filler); the fake sidecar never decodes it. */
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1), Buffer.from([0xff, 0xd9])]);

const DETECTION = {
  detected: true,
  confidence: 0.91,
  center: { x: 0.42, y: 0.55 },
  ellipse: { cx: 268.8, cy: 264, major: 60, minor: 56, angle: 12 },
  frame: { width: 640, height: 480 },
  metrics: { fill: 0.98, roundness: 0.93, contrast: 55, truncated: false, thresholdOffset: 15 },
  elapsedMs: 11.5,
  secret: 'must not pass through',
};

function startFakeSidecar(delayMs = 0) {
  const received: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push(`${req.method} ${req.url} ${(JSON.parse(raw) as { imageB64: string }).imageB64}`);
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(DETECTION));
      }, delayMs);
    });
  });
  return new Promise<{ url: string; received: string[]; close: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${port}`, received, close: () => server.close() });
    });
  });
}

describe('POST /api/camera/pupil (alignment guidance)', () => {
  let ctx: TestContext;
  let sidecar: Awaited<ReturnType<typeof startFakeSidecar>>;
  let hw: string;

  async function setup(delayMs = 0) {
    sidecar = await startFakeSidecar(delayMs);
    ctx = await createTestContext({ HARDWARE_MODE: 'pi-camera-only', SIDECAR_URL: sidecar.url });
    await insertActiveUser(ctx.db, 'healthworker', 'hw.pupil@peeksee.local');
    hw = await loginCookie(ctx.app, 'hw.pupil@peeksee.local', 'password-123');
  }
  const post = (cookie: string | null, body: Buffer = JPEG, type = 'image/jpeg') => {
    const r = request(ctx.app).post('/api/camera/pupil').set('Content-Type', type);
    if (cookie) r.set('Cookie', cookie);
    return r.send(body);
  };

  afterEach(() => {
    sidecar?.close();
    ctx?.cleanup();
  });

  it('forwards the frame to the sidecar in memory and returns only the guidance fields', async () => {
    await setup();
    const res = await post(hw);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ detected: true, confidence: 0.91, center: { x: 0.42, y: 0.55 }, detectMs: 11.5 });
    expect(res.body.secret).toBeUndefined();
    expect(sidecar.received).toEqual([`POST /pupil ${JPEG.toString('base64')}`]);
  });

  it('is operator-only: anonymous 401, patient-portal 403', async () => {
    await setup();
    await insertActiveUser(ctx.db, 'patient', 'pt.pupil@peeksee.local');
    const patient = await loginCookie(ctx.app, 'pt.pupil@peeksee.local', 'password-123');
    expect((await post(null)).status).toBe(401);
    expect((await post(patient)).status).toBe(403);
    expect(sidecar.received).toHaveLength(0);
  });

  it('rejects anything that is not one JPEG frame', async () => {
    await setup();
    expect((await post(hw, Buffer.from('hello'), 'image/jpeg')).status).toBe(400);
    expect((await post(hw, JPEG, 'application/octet-stream')).status).toBe(400);
    expect((await post(hw, Buffer.alloc(1_100_000, 0xff), 'image/jpeg')).status).toBe(413);
    expect(sidecar.received).toHaveLength(0);
  });

  it('caps concurrent sidecar calls (excess frames are skipped with 429)', async () => {
    await setup(300);
    const statuses = (await Promise.all([post(hw), post(hw), post(hw)])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 429]);
  });

  it('reports PUPIL_UNAVAILABLE when the sidecar is down', async () => {
    await setup();
    sidecar.close();
    ctx.config.SIDECAR_URL = 'http://127.0.0.1:9';
    const res = await post(hw);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PUPIL_UNAVAILABLE');
  });
});
