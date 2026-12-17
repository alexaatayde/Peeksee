import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SidecarError } from '../src/services/sidecarClient.js';
import {
  checkSidecarAtStartup,
  classifyPupilFailure,
  createPupilStateLogger,
  describeSidecarTransport,
} from '../src/services/sidecarDiagnostics.js';
import { closedPort } from './helpers.js';

describe('describeSidecarTransport', () => {
  it('names the unix socket or the TCP host:port', () => {
    expect(describeSidecarTransport('http://unix:/run/peeksee/sidecar.sock:')).toEqual({ transport: 'unix-socket', target: '/run/peeksee/sidecar.sock' });
    expect(describeSidecarTransport('http://127.0.0.1:8400')).toEqual({ transport: 'tcp', target: '127.0.0.1:8400' });
    expect(describeSidecarTransport('http://localhost')).toEqual({ transport: 'tcp', target: 'localhost:80' });
  });

  it('never carries credentials, a path or a query', () => {
    const d = describeSidecarTransport('http://user:s3cret@10.0.0.5:8400/base?token=abc');
    expect(d).toEqual({ transport: 'tcp', target: '10.0.0.5:8400' });
    expect(JSON.stringify(d)).not.toMatch(/s3cret|user|token|abc/);
  });
});

describe('classifyPupilFailure', () => {
  it('separates refused, timeout, unsupported and processing failures', () => {
    expect(classifyPupilFailure(new SidecarError(503, 'SIDECAR_UNAVAILABLE', 'x', 'ECONNREFUSED'))).toEqual({ kind: 'unreachable', sidecarStatus: null, reason: 'ECONNREFUSED' });
    expect(classifyPupilFailure(new SidecarError(504, 'SIDECAR_TIMEOUT', 'x'))).toMatchObject({ kind: 'timeout' });
    expect(classifyPupilFailure(new SidecarError(404, 'SIDECAR_ERROR', 'x'))).toMatchObject({ kind: 'unsupported', sidecarStatus: 404 });
    expect(classifyPupilFailure(new SidecarError(405, 'SIDECAR_ERROR', 'x'))).toMatchObject({ kind: 'unsupported', sidecarStatus: 405 });
    expect(classifyPupilFailure(new SidecarError(500, 'INFERENCE_FAILED', 'x'))).toMatchObject({ kind: 'failed', sidecarStatus: 500 });
    // A 503 the sidecar itself sent (e.g. MODEL_UNAVAILABLE) is an answer, not a refused connection.
    expect(classifyPupilFailure(new SidecarError(503, 'MODEL_UNAVAILABLE', 'x'))).toMatchObject({ kind: 'failed', sidecarStatus: 503 });
    expect(classifyPupilFailure(new TypeError('boom'))).toMatchObject({ kind: 'failed', sidecarStatus: null });
  });
});

describe('createPupilStateLogger', () => {
  it('logs state changes only', () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const state = createPupilStateLogger(log, () => 'http://127.0.0.1:8400');
    state.ok();
    expect(log.info).not.toHaveBeenCalled(); // already ok: nothing to say
    for (let i = 0; i < 5; i++) state.failure({ kind: 'timeout', sidecarStatus: null, reason: null });
    expect(log.warn).toHaveBeenCalledTimes(1);
    state.failure({ kind: 'unreachable', sidecarStatus: null, reason: 'ECONNREFUSED' });
    expect(log.warn).toHaveBeenCalledTimes(2); // a different kind is a new state
    state.ok();
    state.ok();
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(state.state).toBe('ok');
  });
});

describe('checkSidecarAtStartup', () => {
  const servers: http.Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });

  function fakeSidecar(routes: Record<string, { status: number; body: unknown }>, listenOn?: string) {
    const server = http.createServer((req, res) => {
      const r = routes[req.url ?? ''] ?? { status: 404, body: { detail: 'Not Found' } };
      res.writeHead(r.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
    servers.push(server);
    return new Promise<string>((resolve) => {
      if (listenOn) server.listen(listenOn, () => resolve(`http://unix:${listenOn}:`));
      else server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
    });
  }

  it('reports a reachable sidecar with /pupil over a unix socket, without needing the model', async () => {
    const socketPath = path.join(os.tmpdir(), `peeksee-diag-${process.pid}-${Date.now()}.sock`);
    const url = await fakeSidecar(
      {
        '/health': { status: 200, body: { ok: true, model: { loaded: false, error: 'missing' } } },
        '/openapi.json': { status: 200, body: { paths: { '/health': {}, '/pupil': {} } } },
      },
      socketPath,
    );
    const log = { info: vi.fn(), warn: vi.fn() };
    try {
      const report = await checkSidecarAtStartup(url, log);
      expect(report).toEqual({
        transport: 'unix-socket',
        target: socketPath,
        reachable: true,
        kind: null,
        reason: null,
        modelLoaded: false,
        pupilSupported: true,
      });
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(socketPath, { force: true });
    }
  });

  it('warns when the sidecar has no /pupil', async () => {
    const url = await fakeSidecar({
      '/health': { status: 200, body: { ok: true, model: { loaded: true } } },
      '/openapi.json': { status: 200, body: { paths: { '/health': {}, '/infer': {} } } },
    });
    const log = { info: vi.fn(), warn: vi.fn() };
    const report = await checkSidecarAtStartup(url, log);
    expect(report).toMatchObject({ reachable: true, pupilSupported: false, modelLoaded: true });
    expect(log.warn.mock.calls[0][1]).toMatch(/no \/pupil endpoint/);
  });

  it('pupil support is unknown (null) when the OpenAPI schema cannot be read', async () => {
    const url = await fakeSidecar({ '/health': { status: 200, body: { ok: true } } });
    const log = { info: vi.fn(), warn: vi.fn() };
    expect(await checkSidecarAtStartup(url, log)).toMatchObject({ reachable: true, pupilSupported: null, modelLoaded: null });
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('the exact Pi mismatch: TCP default with nothing listening → unreachable, ECONNREFUSED, never throws', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const port = await closedPort();
    const report = await checkSidecarAtStartup(`http://127.0.0.1:${port}`, log, 1_000);
    expect(report).toMatchObject({ transport: 'tcp', target: `127.0.0.1:${port}`, reachable: false, kind: 'unreachable', reason: 'ECONNREFUSED' });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][1]).toMatch(/SIDECAR_URL/);
  });
});
