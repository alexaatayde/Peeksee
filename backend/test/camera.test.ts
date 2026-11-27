import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { EventEmitter } from 'node:events';
import { createTestContext, fetchStream, loginCookie, type TestContext, loginPath } from './helpers.js';
import { createMockCameraProvider } from '../src/services/camera/mock.js';
import { createRaspberryPiCameraProvider } from '../src/services/camera/raspberrypi.js';
import type { CameraProvider } from '../src/services/camera/index.js';

/** Minimal fake child process for the raspberrypi provider unit tests. */
function fakeProcess(): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> } {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  return child;
}

describe('mock camera provider', () => {
  it('reports ready and produces frames on a timer', async () => {
    const provider = createMockCameraProvider({ fps: 30, width: 64, height: 48 });
    expect((await provider.health()).status).toBe('ready');

    const frames: Buffer[] = [];
    const handle = await provider.startPreview();
    handle.onFrame((f) => frames.push(f));
    await new Promise((r) => setTimeout(r, 120));
    await handle.stop();

    expect(frames.length).toBeGreaterThanOrEqual(2);
    // PNG magic bytes.
    expect(frames[0].subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });

  it('captureStill returns frame bytes with metadata', async () => {
    const provider = createMockCameraProvider({ width: 128, height: 96 });
    const result = await provider.captureStill();
    expect(result.provider).toBe('mock');
    expect(result.width).toBe(128);
    expect(result.height).toBe(96);
    expect(result.data).toBeInstanceOf(Buffer);
    expect(result.data!.length).toBeGreaterThan(100);
  });
});

describe('raspberrypi camera provider (mocked process)', () => {
  it('reports unavailable when the binary is missing', async () => {
    const provider = createRaspberryPiCameraProvider({
      checkBinary: async () => ({ ok: false, details: 'libcamera-vid not found' }),
    });
    expect(await provider.health()).toMatchObject({ status: 'unavailable', mode: 'raspberrypi' });
  });

  it('spawns libcamera-vid with MJPEG args and parses frames from stdout', async () => {
    const child = fakeProcess();
    const spawnFn = vi.fn((_cmd: string, _args: string[]) => child);
    const provider: CameraProvider = createRaspberryPiCameraProvider({
      spawnFn: spawnFn as never,
      checkBinary: async () => ({ ok: true }),
    });

    const frames: Buffer[] = [];
    const handle = await provider.startPreview();
    handle.onFrame((f) => frames.push(f));

    // Simulate libcamera-vid emitting two MJPEG frames (FFD8..FFD9).
    const frame1 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('jpegdata1'), Buffer.from([0xff, 0xd9])]);
    const frame2 = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('jpegdata2'), Buffer.from([0xff, 0xd9])]);
    child.stdout.emit('data', frame1);
    child.stdout.emit('data', Buffer.concat([frame2.subarray(0, 5), frame2.subarray(5)]));
    await new Promise((r) => setTimeout(r, 10));

    expect(frames).toHaveLength(2);
    expect(frames[0].subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(frames[0].includes(Buffer.from('jpegdata1'))).toBe(true);

    const spawnCall = spawnFn.mock.calls[0];
    expect(spawnCall[0]).toBe('libcamera-vid');
    const args = spawnCall[1] as string[];
    expect(args).toContain('--codec');
    expect(args).toContain('mjpeg');
    expect(args).toContain('--output');
    expect(args[args.indexOf('--output') + 1]).toBe('-');

    await handle.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it('marks health disconnected when the preview process exits', async () => {
    const child = fakeProcess();
    const provider = createRaspberryPiCameraProvider({
      spawnFn: vi.fn(() => child) as never,
      checkBinary: async () => ({ ok: true }),
    });
    await provider.startPreview();
    child.emit('exit', 0);
    expect((await provider.health()).status).toBe('disconnected');
  });

  it('captures via libcamera-still to stdout (never a file) at 3280x2464 and rejects on failure', async () => {
    const child = fakeProcess();
    const spawn = vi.fn(() => child);
    const provider = createRaspberryPiCameraProvider({
      spawnFn: spawn as never,
      checkBinary: async () => ({ ok: true }),
    });
    const pending = provider.captureStill();
    expect(child.stdout).toBeDefined();
    child.stdout.emit('data', Buffer.from([0xff, 0xd8, 0xff]));
    child.emit('close', 0);
    const result = await pending;
    expect(spawn.mock.calls[0][1].slice(0, 2)).toEqual(['-o', '-']);
    expect(result.data).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(result.width).toBe(3280);
    expect(result.height).toBe(2464);
    expect(result.mime).toBe('image/jpeg');

    const failProvider = createRaspberryPiCameraProvider({
      spawnFn: vi.fn(() => child) as never,
      checkBinary: async () => ({ ok: true }),
    });
    const failing = failProvider.captureStill();
    child.emit('close', 1);
    await expect(failing).rejects.toThrow(/exited with code 1/);
    expect((await failProvider.health()).status).toBe('error');
  });
});

describe('camera HTTP endpoints (mock mode)', () => {
  let ctx: TestContext;
  let agent: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    ctx = await createTestContext();
    agent = request.agent(ctx.app);
    await agent
      .post(loginPath(ctx.config.SUPERADMIN_EMAIL))
      .send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
  });
  afterEach(() => ctx.cleanup());

  it('GET /api/camera/preview streams multipart frames', async () => {
    const cookie = await loginCookie(ctx.app, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
    const res = await fetchStream(ctx.port, '/api/camera/preview', cookie, 12000);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('multipart/x-mixed-replace');
    expect(res.body.includes(Buffer.from('--peeksee-frame'))).toBe(true);
    expect(res.body.includes(Buffer.from('image/png'))).toBe(true);
  });

  it('GET /api/camera/preview?transport=fetch streams the same framed parts as an opaque byte stream (Safari fetch)', async () => {
    const cookie = await loginCookie(ctx.app, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
    const res = await fetchStream(ctx.port, '/api/camera/preview?transport=fetch', cookie, 12000);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body.includes(Buffer.from('--peeksee-frame'))).toBe(true);
    expect(/Content-Length: \d+\r\n\r\n/.test(res.body.toString('latin1'))).toBe(true);
  });

  it('POST /api/camera/capture writes the image + meta sidecar and audits it', async () => {
    const res = await agent.post('/api/camera/capture');
    expect(res.status).toBe(201);
    const meta = res.body as {
      id: string;
      path: string;
      provider: string;
      width: number;
      height: number;
      mime: string;
    };
    expect(meta.provider).toBe('mock');

    const imagePath = path.resolve(meta.path);
    const metaPath = `${imagePath}.meta.json`;
    expect(fs.existsSync(imagePath)).toBe(true);
    // Encrypted at rest: no PNG signature on disk...
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(fs.readFileSync(imagePath).subarray(0, 5).toString('ascii')).toBe('PKENC');
    expect(fs.readFileSync(imagePath).includes(PNG)).toBe(false);
    // ...and the API serves the original image, decrypted in memory.
    const served = await agent.get(`/api/camera/captures/${path.basename(imagePath)}`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(served.status).toBe(200);
    expect((served.body as Buffer).subarray(0, 8)).toEqual(PNG);
    const sidecar = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    expect(sidecar.id).toBe(meta.id ?? undefined);
    expect(sidecar.provider).toBe('mock');

    const auditRow = ctx.db.prepare(`SELECT action FROM audit_logs WHERE action = 'camera.capture'`).get() as
      | { action: string }
      | undefined;
    expect(auditRow).toBeDefined();
  });
});
