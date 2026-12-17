import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { closedPort, createTestContext, insertActiveUser, loginCookie, type TestContext } from './helpers.js';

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

/** What the fake sidecar answers: status + body (a string is sent as-is). */
type Reply = { status: number; body: unknown };
let reply: Reply = { status: 200, body: DETECTION };

function startFakeSidecar(delayMs = 0) {
  const received: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push(`${req.method} ${req.url} ${(JSON.parse(raw) as { imageB64: string }).imageB64}`);
      setTimeout(() => {
        const current = reply;
        res.writeHead(current.status, { 'Content-Type': 'application/json' });
        res.end(typeof current.body === 'string' ? current.body : JSON.stringify(current.body));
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

  const sidecarLog = { info: vi.fn(), warn: vi.fn() };

  async function setup(delayMs = 0) {
    reply = { status: 200, body: DETECTION };
    sidecarLog.info.mockReset();
    sidecarLog.warn.mockReset();
    sidecar = await startFakeSidecar(delayMs);
    ctx = await createTestContext({ HARDWARE_MODE: 'pi-camera-only', SIDECAR_URL: sidecar.url }, { sidecarLog });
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

  it('connection refused (TCP, nothing listening) → 503 PUPIL_SIDECAR_UNREACHABLE, logged once with transport + errno', async () => {
    await setup();
    sidecar.close();
    const port = await closedPort();
    ctx.config.SIDECAR_URL = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 3; i++) {
      const res = await post(hw);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('PUPIL_SIDECAR_UNREACHABLE');
    }
    // Three failing frames, one log line: only the state change is logged.
    expect(sidecarLog.warn).toHaveBeenCalledTimes(1);
    expect(sidecarLog.warn.mock.calls[0][0]).toEqual({
      sidecar: { transport: 'tcp', target: `127.0.0.1:${port}` },
      kind: 'unreachable',
      sidecarStatus: null,
      reason: 'ECONNREFUSED',
    });
  });

  it('missing unix socket (SIDECAR_URL socket, sidecar elsewhere) → 503 PUPIL_SIDECAR_UNREACHABLE naming the socket', async () => {
    await setup();
    const socketPath = path.join(os.tmpdir(), `peeksee-missing-${process.pid}.sock`);
    ctx.config.SIDECAR_URL = `http://unix:${socketPath}:`;
    const res = await post(hw);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('PUPIL_SIDECAR_UNREACHABLE');
    expect(sidecarLog.warn.mock.calls[0][0]).toMatchObject({
      sidecar: { transport: 'unix-socket', target: socketPath },
      kind: 'unreachable',
      reason: 'ENOENT',
    });
  });

  it('no answer within 2 s → 504 PUPIL_TIMEOUT (not "not running")', async () => {
    await setup(2_300);
    const res = await post(hw);
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('PUPIL_TIMEOUT');
    expect(sidecarLog.warn.mock.calls[0][0]).toMatchObject({ kind: 'timeout', reason: null });
  }, 10_000);

  it('sidecar without /pupil (404 from an older build) → 501 PUPIL_UNSUPPORTED', async () => {
    await setup();
    reply = { status: 404, body: { detail: 'Not Found' } };
    const res = await post(hw);
    expect(res.status).toBe(501);
    expect(res.body.error.code).toBe('PUPIL_UNSUPPORTED');
    expect(sidecarLog.warn.mock.calls[0][0]).toMatchObject({ kind: 'unsupported', sidecarStatus: 404 });
  });

  it('sidecar processing errors (500, 400 BAD_IMAGE) → 502 PUPIL_FAILED, sidecar message not passed on or logged', async () => {
    await setup();
    reply = { status: 500, body: { error: { code: 'BOOM', message: 'internal detail' } } };
    let res = await post(hw);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('PUPIL_FAILED');
    expect(JSON.stringify(res.body)).not.toContain('internal detail');
    reply = { status: 400, body: { error: { code: 'BAD_IMAGE', message: 'frame is not a decodable image' } } };
    res = await post(hw);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('PUPIL_FAILED');
    expect(sidecarLog.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sidecarLog.warn.mock.calls)).not.toContain('internal detail');
    expect(JSON.stringify(sidecarLog.warn.mock.calls)).not.toContain(JPEG.toString('base64'));
  });

  it('an unusable 200 reply is never turned into a detection', async () => {
    await setup();
    for (const body of [
      'not json',
      { ...DETECTION, detected: 'yes' },
      { ...DETECTION, detected: 1 },
      { ...DETECTION, detected: true, center: null },
      { ...DETECTION, center: { x: 'left', y: 0.5 } },
    ]) {
      reply = { status: 200, body };
      const res = await post(hw);
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('PUPIL_FAILED');
      expect(res.body.detected).toBeUndefined();
    }
  });

  it('a below-threshold candidate stays detected:false (centre passed on for display only)', async () => {
    await setup();
    reply = { status: 200, body: { ...DETECTION, detected: false, confidence: 0.31 } };
    const res = await post(hw);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ detected: false, confidence: 0.31 });
  });

  it('logs the recovery once when the sidecar answers again', async () => {
    await setup();
    const goodUrl = ctx.config.SIDECAR_URL;
    ctx.config.SIDECAR_URL = `http://127.0.0.1:${await closedPort()}`;
    expect((await post(hw)).status).toBe(503);
    ctx.config.SIDECAR_URL = goodUrl;
    expect((await post(hw)).status).toBe(200);
    expect((await post(hw)).status).toBe(200);
    expect(sidecarLog.warn).toHaveBeenCalledTimes(1);
    expect(sidecarLog.info).toHaveBeenCalledTimes(1);
    expect(sidecarLog.info.mock.calls[0][0]).toMatchObject({ previous: 'unreachable' });
  });
});
