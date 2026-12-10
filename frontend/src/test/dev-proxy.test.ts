// @vitest-environment node
/**
 * Dev proxy: MacBook Vite frontend → configurable target → PeekSee backend.
 *
 * SIMULATED: the "unit" here is an in-process fake backend (Express + Socket.IO)
 * that uses the REAL CSRF guard (backend/src/middleware/sameOrigin.ts) and the
 * same cookie-on-handshake auth as backend/src/socket.ts. A real Vite dev server
 * runs the proxy built by devProxy.ts. No Raspberry Pi, camera, sidecar or GPIO
 * is involved — these tests prove the transport, not the hardware.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Server as SocketServer } from 'socket.io';
import { io as ioClient, type Socket } from 'socket.io-client';
import { createServer as createViteServer, resolveConfig, type ViteDevServer } from 'vite';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSameOriginGuard } from '../../../backend/src/middleware/sameOrigin';
import {
  BACKEND_URL_ENV,
  DEFAULT_API_TARGET,
  DEFAULT_SOCKET_TARGET,
  buildDevProxy,
  handleProxyError,
  resolveBackendTarget,
} from '../../devProxy';
import { readMultipartStream, type MultipartFrame } from '../lib/cameraStream';

const COOKIE = 'peeksee_token';
const TOKEN = 'valid-session';
const frontendDir = fileURLToPath(new URL('../..', import.meta.url));

/* ----------------------------------------------------------- unit tests --- */

describe('resolveBackendTarget', () => {
  it('defaults to the local backend when PEEKSEE_BACKEND_URL is unset or blank', () => {
    for (const env of [{}, { [BACKEND_URL_ENV]: '' }, { [BACKEND_URL_ENV]: '   ' }]) {
      expect(resolveBackendTarget(env)).toEqual({ remote: false, api: DEFAULT_API_TARGET, socket: DEFAULT_SOCKET_TARGET });
    }
    expect(DEFAULT_API_TARGET).toBe('http://localhost:3000');
    expect(DEFAULT_SOCKET_TARGET).toBe('http://127.0.0.1:3000');
  });

  it('routes /api and /socket.io to the configured unit', () => {
    expect(resolveBackendTarget({ [BACKEND_URL_ENV]: 'http://raspberry5.local:3000' })).toEqual({
      remote: true,
      api: 'http://raspberry5.local:3000',
      socket: 'http://raspberry5.local:3000',
    });
    // trailing slash is only the origin
    expect(resolveBackendTarget({ [BACKEND_URL_ENV]: 'https://10.0.0.5:3443/' }).api).toBe('https://10.0.0.5:3443');
  });

  it('rejects values that would proxy somewhere unexpected', () => {
    for (const bad of ['raspberry5.local:3000', 'ftp://pi:3000', 'http://pi:3000/api', 'http://u:p@pi:3000', 'http://pi:3000/?x=1', 'not a url']) {
      expect(() => resolveBackendTarget({ [BACKEND_URL_ENV]: bad }), bad).toThrow(BACKEND_URL_ENV);
    }
  });
});

describe('buildDevProxy', () => {
  it('keeps Host (CSRF guard + host-only cookie), enables WebSocket upgrades for Socket.IO', () => {
    const proxy = buildDevProxy(resolveBackendTarget({ [BACKEND_URL_ENV]: 'http://pi.example:3000' }));
    expect(proxy['/api']).toMatchObject({ target: 'http://pi.example:3000', changeOrigin: false });
    expect(proxy['/api'].ws).toBeFalsy();
    expect(proxy['/socket.io']).toMatchObject({ target: 'http://pi.example:3000', changeOrigin: false, ws: true });
  });
});

describe('handleProxyError', () => {
  function fakeRes(headersSent = false) {
    const out = { status: 0, headers: {} as Record<string, string>, body: '', ended: false, headersSent, writableEnded: false };
    return Object.assign(out, {
      writeHead(status: number, headers: Record<string, string>) {
        out.status = status;
        out.headers = headers;
        return out;
      },
      end(body?: string) {
        out.body = body ?? '';
        out.ended = true;
      },
    });
  }

  it('answers 502 JSON the frontend can show', () => {
    const res = fakeRes();
    handleProxyError('http://pi:3000', Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), res);
    expect(res.status).toBe(502);
    expect(JSON.parse(res.body).error).toMatchObject({ code: 'BACKEND_UNREACHABLE', details: { target: 'http://pi:3000', cause: 'ECONNREFUSED' } });
  });

  it('only ends a response that already started (e.g. the live preview stream)', () => {
    const res = fakeRes(true);
    handleProxyError('http://pi:3000', new Error('socket hang up'), res);
    expect(res.status).toBe(0);
    expect(res.ended).toBe(true);
  });

  it('ignores WebSocket sockets (Vite closes them)', () => {
    expect(() => handleProxyError('http://pi:3000', new Error('x'), { destroy() {} })).not.toThrow();
  });
});

describe('vite.config.ts', () => {
  const saved = process.env[BACKEND_URL_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[BACKEND_URL_ENV];
    else process.env[BACKEND_URL_ENV] = saved;
  });

  async function proxyOf() {
    const cfg = await resolveConfig({ configFile: `${frontendDir}vite.config.ts`, root: frontendDir, logLevel: 'silent' }, 'serve', 'development');
    return cfg.server.proxy!;
  }

  it('uses the localhost backend by default', async () => {
    delete process.env[BACKEND_URL_ENV];
    const proxy = (await proxyOf()) as Record<string, { target: string; ws?: boolean }>;
    expect(proxy['/api'].target).toBe('http://localhost:3000');
    expect(proxy['/socket.io']).toMatchObject({ target: 'http://127.0.0.1:3000', ws: true });
  });

  it('tells the app which backend it proxies to (remote unit / local), nothing in a build or test run', async () => {
    const savedVitest = process.env.VITEST;
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      delete process.env.VITEST; // as when a developer runs the dev server
      const defined = async (command: 'serve' | 'build') => {
        const cfg = await resolveConfig(
          { configFile: `${frontendDir}vite.config.ts`, root: frontendDir, logLevel: 'silent' },
          command,
          command === 'serve' ? 'development' : 'production',
        );
        return JSON.parse(String(cfg.define?.__PEEKSEE_DEV_BACKEND__));
      };
      process.env[BACKEND_URL_ENV] = 'http://raspberry5.local:3000';
      expect(await defined('serve')).toEqual({ remote: true, target: 'http://raspberry5.local:3000' });
      delete process.env[BACKEND_URL_ENV];
      expect(await defined('serve')).toEqual({ remote: false, target: 'http://localhost:3000' });
      expect(await defined('build')).toBeNull();
    } finally {
      process.env.VITEST = savedVitest;
      log.mockRestore();
    }
  });

  it('uses PEEKSEE_BACKEND_URL for both /api and /socket.io', async () => {
    process.env[BACKEND_URL_ENV] = 'http://raspberry5.local:3000';
    const proxy = (await proxyOf()) as Record<string, { target: string; ws?: boolean }>;
    expect(proxy['/api'].target).toBe('http://raspberry5.local:3000');
    expect(proxy['/socket.io']).toMatchObject({ target: 'http://raspberry5.local:3000', ws: true });
  });
});

/* ---------------------------------------------- proxied integration tests --- */

async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

const JPEG_A = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
const JPEG_B = Buffer.from([0xff, 0xd8, 0x03, 0x04, 0x05, 0xff, 0xd9]);

/** Fake unit: just enough of the backend contract to exercise the proxy. */
function startFakeUnit(port: number) {
  const app = express();
  const hostsSeen: string[] = [];
  const state = { releaseSecondFrame: () => {}, previewClosed: false };
  app.use((req, _res, next) => {
    hostsSeen.push(req.headers.host ?? '');
    next();
  });
  app.use(createSameOriginGuard({ skip: (req) => req.method === 'GET' || req.method === 'HEAD' }));
  const authed = (req: express.Request) => (req.headers.cookie ?? '').includes(`${COOKIE}=${TOKEN}`);

  app.get('/api/meta', (_req, res) => {
    res.json({ modes: { hardware: 'pi-camera-only', gpio: 'mock' }, camera: { browserSources: false, captureShots: 3, cameraOnly: true } });
  });
  app.post('/api/auth/login', (_req, res) => {
    res.cookie(COOKIE, TOKEN, { httpOnly: true, sameSite: 'strict', path: '/' }).json({ ok: true });
  });
  app.get('/api/auth/me', (req, res) => {
    if (!authed(req)) return void res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in' } });
    res.json({ user: { id: 3 } });
  });
  app.get('/api/camera/preview', (req, res) => {
    if (!authed(req)) return void res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in' } });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
    const part = (b: Buffer) => res.write(Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${b.length}\r\n\r\n`), b, Buffer.from('\r\n')]));
    part(JPEG_A);
    state.releaseSecondFrame = () => {
      part(JPEG_B);
      res.end();
    };
    req.on('close', () => {
      state.previewClosed = true;
    });
  });
  app.post('/api/camera/pupil', express.raw({ type: 'image/jpeg', limit: '2mb' }), (req, res) => {
    if (!authed(req)) return void res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in' } });
    res.json({ found: true, bytes: (req.body as Buffer).length, source: 'sidecar' });
  });
  app.post('/api/screenings/:id/capture', express.json(), (req, res) => {
    if (!authed(req)) return void res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in' } });
    res.json({ shots: 3, group: 'g1', steps: [], captureMs: 900, illumination: 'none', clinical: false, eye: req.body.eye });
  });

  const server: Server = createHttpServer(app);
  const io = new SocketServer(server, { serveClient: false });
  io.use((socket, next) => {
    const cookie = socket.handshake.headers.cookie ?? '';
    if (!cookie.includes(`${COOKIE}=${TOKEN}`)) return next(new Error('unauthorized'));
    next();
  });
  io.on('connection', (socket) => {
    socket.on('ping-unit', (ack: (r: unknown) => void) => ack({ ok: true, transport: socket.conn.transport.name }));
  });

  return new Promise<{ server: Server; io: SocketServer; hostsSeen: string[]; state: typeof state; close: () => Promise<void> }>((resolve) => {
    server.listen(port, '127.0.0.1', () =>
      resolve({
        server,
        io,
        hostsSeen,
        state,
        close: () =>
          new Promise<void>((r) => {
            io.close();
            server.closeAllConnections();
            server.close(() => r());
          }),
      }),
    );
  });
}

describe('Vite proxy → remote unit (simulated)', () => {
  let unitPort: number;
  let unit: Awaited<ReturnType<typeof startFakeUnit>>;
  let vite: ViteDevServer;
  let base: string;
  let viteHost: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    unitPort = await freePort();
    unit = await startFakeUnit(unitPort);
    const vitePort = await freePort();
    vite = await createViteServer({
      configFile: false,
      root: frontendDir,
      logLevel: 'silent',
      server: {
        host: '127.0.0.1',
        port: vitePort,
        strictPort: true,
        hmr: false,
        proxy: buildDevProxy(resolveBackendTarget({ [BACKEND_URL_ENV]: `http://127.0.0.1:${unitPort}` })),
      },
    });
    await vite.listen();
    viteHost = `127.0.0.1:${vitePort}`;
    base = `http://${viteHost}`;
  });

  afterAll(async () => {
    sockets.forEach((s) => s.close());
    await unit?.close().catch(() => undefined);
    // fetch keeps idle keep-alive sockets open; drop them so close() returns.
    vite?.httpServer && (vite.httpServer as Server).closeAllConnections?.();
    await vite?.close();
  });

  async function login(): Promise<string> {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${COOKIE}=${TOKEN}`);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).not.toMatch(/Domain=/i); // host-only: stays on the Vite origin
    return `${COOKIE}=${TOKEN}`;
  }

  it('GET /api/meta goes through the proxy and reports the unit mode', async () => {
    const res = await fetch(`${base}/api/meta`);
    expect(res.status).toBe(200);
    expect((await res.json()).camera).toMatchObject({ cameraOnly: true, browserSources: false });
    expect(unit.hostsSeen.at(-1)).toBe(viteHost); // Host preserved (changeOrigin: false)
  });

  it('a browser POST from the Vite origin passes the real same-origin guard; a foreign origin is rejected', async () => {
    await login();
    const foreign = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { Origin: 'http://evil.example' }, body: '' });
    expect(foreign.status).toBe(403);
  });

  it('session cookie authenticates later requests; no cookie → 401 from the unit', async () => {
    const cookie = await login();
    expect((await fetch(`${base}/api/auth/me`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/auth/me`)).status).toBe(401);
  });

  it('live preview streams frame by frame (not buffered) and closing it releases the unit stream', async () => {
    const cookie = await login();
    const frames: MultipartFrame[] = [];
    const controller = new AbortController();
    const cookieFetch: typeof fetch = (url, init) => fetch(`${base}${url as string}`, { ...init, headers: { cookie } });
    let gotFirst!: () => void;
    const first = new Promise<void>((r) => (gotFirst = r));
    const done = readMultipartStream(
      '/api/camera/preview?transport=fetch',
      (f) => {
        frames.push(f);
        if (frames.length === 1) gotFirst();
      },
      controller.signal,
      cookieFetch,
    );
    await first; // frame 1 arrived while the unit is still holding frame 2
    expect(Buffer.from(frames[0].bytes)).toEqual(JPEG_A);
    unit.state.releaseSecondFrame();
    await expect(done).resolves.toBe('ended');
    expect(Buffer.from(frames[1].bytes)).toEqual(JPEG_B);
    expect(frames.map((f) => f.mime)).toEqual(['image/jpeg', 'image/jpeg']);
  });

  it('pupil requests carry the JPEG body to the unit and return its answer', async () => {
    const cookie = await login();
    const res = await fetch(`${base}/api/camera/pupil`, {
      method: 'POST',
      headers: { cookie, Origin: base, 'Content-Type': 'image/jpeg' },
      body: JPEG_B,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ found: true, bytes: JPEG_B.length, source: 'sidecar' });
  });

  it('capture POST reaches the unit (camera-only: no illumination, not clinical)', async () => {
    const cookie = await login();
    const res = await fetch(`${base}/api/screenings/1/capture`, {
      method: 'POST',
      headers: { cookie, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eye: 'od' }),
    });
    expect(await res.json()).toMatchObject({ shots: 3, illumination: 'none', clinical: false, eye: 'od' });
  });

  it('Socket.IO connects over a WebSocket upgrade with the session cookie; without it the unit refuses', async () => {
    const cookie = await login();
    const s = ioClient(base, { transports: ['websocket'], extraHeaders: { cookie, origin: base }, reconnection: false });
    sockets.push(s);
    const ack = await new Promise<{ ok: boolean; transport: string }>((resolve, reject) => {
      s.on('connect', () => s.emit('ping-unit', resolve));
      s.on('connect_error', reject);
    });
    expect(ack).toEqual({ ok: true, transport: 'websocket' });

    const anon = ioClient(base, { transports: ['websocket'], reconnection: false });
    sockets.push(anon);
    const err = await new Promise<Error>((resolve) => anon.on('connect_error', resolve));
    expect(err.message).toBe('unauthorized');
  });

  it('unit offline: HTTP answers 502 BACKEND_UNREACHABLE, then everything recovers when it is back', async () => {
    const cookie = await login();
    const s = ioClient(base, {
      transports: ['websocket'],
      extraHeaders: { cookie, origin: base },
      reconnectionDelay: 50,
      reconnectionDelayMax: 100,
    });
    sockets.push(s);
    await new Promise<void>((r) => s.once('connect', () => r()));

    const dropped = new Promise<void>((r) => s.once('disconnect', () => r()));
    await unit.close();
    await dropped;

    for (const path of ['/api/meta', '/api/camera/preview?transport=fetch']) {
      const res = await fetch(`${base}${path}`, { headers: { cookie } });
      expect(res.status, path).toBe(502);
      const body = await res.json();
      expect(body.error.code).toBe('BACKEND_UNREACHABLE');
      expect(body.error.message).toContain(`127.0.0.1:${unitPort}`);
    }
    const post = await fetch(`${base}/api/camera/pupil`, { method: 'POST', headers: { cookie, Origin: base, 'Content-Type': 'image/jpeg' }, body: JPEG_A });
    expect(post.status).toBe(502);

    // Unit comes back on the same address: HTTP and the socket recover by themselves.
    const reconnected = new Promise<void>((r) => s.once('connect', () => r()));
    unit = await startFakeUnit(unitPort);
    await reconnected;
    expect((await fetch(`${base}/api/meta`)).status).toBe(200);
    const ack = await new Promise<{ ok: boolean }>((r) => s.emit('ping-unit', r));
    expect(ack.ok).toBe(true);
  }, 15_000);
});
