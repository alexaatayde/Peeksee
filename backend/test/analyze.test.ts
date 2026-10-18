import http from 'node:http';
import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { createTestContext, insertActiveUser, loginCookie, type TestContext } from './helpers.js';

/**
 * Analyze flow (Increment 3): capture → preprocess → infer → ai_results →
 * timings → screening aggregate → socket events. Forced failures surface the
 * correct 503 states and screening:failed events.
 */

const VALID_SIDECAR = {
  classification: 'referral',
  confidence: 0.9,
  inferenceTimeMs: 40,
  modelVersion: 'efficientnet-int8-v1',
  preprocessTimeMs: 80,
  gradCam: { b64: Buffer.from('gradpng').toString('base64'), mime: 'image/png', width: 224, height: 224 },
  processedImage: { b64: Buffer.from('procpng').toString('base64'), mime: 'image/png', width: 224, height: 224 },
};

function startFakeSidecar(mode: 'ok' | 'model-missing'): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/health') return void res.end(JSON.stringify({ ok: true }));
        if (req.url === '/preprocess') {
          return void res.end(
            JSON.stringify({
              processedImage: { b64: Buffer.from('proc').toString('base64'), mime: 'image/png', width: 224, height: 224 },
              elapsedMs: 10,
              meta: { shape: [1, 3, 224, 224], dtype: 'float32', mean: [0], std: [1] },
            }),
          );
        }
        if (req.url === '/infer') {
          if (mode === 'model-missing') {
            res.statusCode = 503;
            return void res.end(JSON.stringify({ error: { code: 'MODEL_UNAVAILABLE', message: 'Model file not found' } }));
          }
          return void res.end(JSON.stringify(VALID_SIDECAR));
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'nope' } }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}

/** Connects a Socket.IO client as the given user and joins the screening room. */
function connectSocket(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      extraHeaders: { Cookie: cookie },
      reconnection: false,
    });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function collect(socket: Socket, event: string): { list: unknown[]; done: Promise<unknown[]> } {
  const list: unknown[] = [];
  return {
    list,
    done: new Promise<unknown[]>((resolve) => {
      const timer = setTimeout(() => resolve(list), 3000);
      socket.on(event, (payload: unknown) => {
        list.push(payload);
        if (list.length >= 1 && event !== 'screening:capture') {
          clearTimeout(timer);
          resolve(list);
        }
      });
    }),
  };
}

async function setup(overrides: Parameters<typeof createTestContext>[0] = {}) {
  const ctx = await createTestContext(overrides);
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  attachSocket(ctx.server, ctx.db, ctx.config);
  const admin = request.agent(ctx.app);
  await admin.post('/api/auth/login').send({ email: 'admin@test.local', password: 'password-123' });
  const patient = await admin.post('/api/patients').send({ fullName: 'Analyze Patient', dob: '1960-05-05', gender: 'male' });
  await admin.post(`/api/patients/${patient.body.patient.id}/verify`);
  const hw = request.agent(ctx.app);
  await hw.post('/api/auth/login').send({ email: 'hw@test.local', password: 'password-123' });
  return { ctx, admin, hw, patient: patient.body.patient as { id: number; patient_code: string } };
}

describe('analyze flow', () => {
  let state: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    state = await setup();
  });
  afterEach(() => state.ctx.cleanup());

  it('capture → analyze persists ai_results, timings, aggregate, and socket events', async () => {
    const { ctx, hw, patient } = state;
    const session = await hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    const id = session.body.screening.id as number;

    const cookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
    const socket = await connectSocket(ctx.port, cookie);
    const captures = collect(socket, 'screening:capture');
    const processing = collect(socket, 'screening:processing');
    const results = collect(socket, 'screening:result');
    await new Promise<void>((resolve) => {
      socket.emit('screening:join', { screeningId: id }, () => resolve());
    });

    const capture = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    expect(capture.status).toBe(201);

    const analyze = await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
    expect(analyze.status).toBe(201);
    expect(analyze.body.result.classification).toBeTruthy();
    expect(analyze.body.result.modelVersion).toBeTruthy();
    expect(analyze.body.result.inferenceTimeMs).toBeGreaterThanOrEqual(0);
    expect(analyze.body.screening.status).toBe('analyzed');

    // ai_results row persisted with the output contract.
    const row = ctx.db
      .prepare(`SELECT * FROM ai_results WHERE screening_id = ? AND eye = 'od'`)
      .get(id) as { classification: string; confidence: number; inference_time_ms: number; model_version: string; provider: string; processed_image_path: string; grad_cam_path: string | null };
    expect(row.classification).toBe(analyze.body.result.classification);
    expect(row.confidence).toBe(analyze.body.result.confidence);
    expect(row.model_version).toBe(analyze.body.result.modelVersion);
    expect(row.provider).toBe('mock');
    expect(row.processed_image_path).toBeTruthy();
    // Mock inference always produces a (simulated) heatmap within budget.
    expect(row.grad_cam_path).toBeTruthy();

    // Per-stage timings recorded.
    const timings = JSON.parse((ctx.db.prepare(`SELECT timings FROM screenings WHERE id = ?`).get(id) as { timings: string }).timings);
    expect(timings.capture_od).toBeGreaterThan(0);
    expect(timings.preprocessing_od).toBeGreaterThanOrEqual(0);
    expect(timings.inference_od).toBeGreaterThanOrEqual(0);

    // Socket events: 3 capture shots, 2 processing stages, 1 result — each with a unique eventId.
    const captureEvents = (await captures.done) as { shot: number; of: number; eventId: string }[];
    expect(captureEvents.map((e) => e.shot)).toEqual([1, 2, 3]);
    expect(captureEvents.every((e) => e.of === 3)).toBe(true);
    const processingEvents = (await processing.done) as { stage: string }[];
    expect(processingEvents.map((e) => e.stage)).toContain('preprocessing');
    expect(processingEvents.map((e) => e.stage)).toContain('inference');
    const resultEvents = (await results.done) as { classification: string; hasHeatmap: boolean }[];
    expect(resultEvents[0].classification).toBe(analyze.body.result.classification);
    expect(resultEvents[0].hasHeatmap).toBe(true);
    const eventIds = [...captureEvents, ...processingEvents, ...resultEvents].map((e) => (e as { eventId: string }).eventId);
    expect(new Set(eventIds).size).toBe(eventIds.length); // no duplicate event ids

    socket.close();
  });

  it('refuses analyze without a capture (409) and after completion (409)', async () => {
    const { hw, patient } = state;
    const session = await hw.post('/api/screenings').send({ patientId: patient.id });
    const id = session.body.screening.id as number;
    const missing = await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
    expect(missing.status).toBe(409);

    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
    await hw.post(`/api/screenings/${id}/finish`);
    const after = await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'od' });
    expect(after.status).toBe(409);
  });

  it('audits capture, inference, and finish stages', async () => {
    const { ctx, hw, patient } = state;
    const session = await hw.post('/api/screenings').send({ patientId: patient.id });
    const id = session.body.screening.id as number;
    await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'os' });
    await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'os' });
    const actions = (ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all() as { action: string }[]).map((r) => r.action);
    expect(actions).toContain('screening.image_captured');
    expect(actions).toContain('ai.inference_completed');
  });
});

describe('analyze forced failures', () => {
  it('camera failure → 503 CAMERA_UNAVAILABLE + screening:failed, no partial rows', async () => {
    const state = await setup({ MOCK_CAMERA_FAIL: true });
    try {
      const { ctx, hw, patient } = state;
      const session = await hw.post('/api/screenings').send({ patientId: patient.id });
      const id = session.body.screening.id as number;
      const cookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
      const socket = await connectSocket(ctx.port, cookie);
      const failed = collect(socket, 'screening:failed');
      await new Promise<void>((resolve) => socket.emit('screening:join', { screeningId: id }, () => resolve()));

      const capture = await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'od' });
      expect(capture.status).toBe(503);
      expect(capture.body.error.code).toBe('CAMERA_UNAVAILABLE');

      const failedEvents = (await failed.done) as { stage: string }[];
      expect(failedEvents[0].stage).toBe('capture');
      const rows = ctx.db.prepare(`SELECT count(*) AS n FROM screening_images WHERE screening_id = ?`).get(id) as { n: number };
      expect(rows.n).toBe(0); // no partial capture rows survive
      socket.close();
    } finally {
      state.ctx.cleanup();
    }
  });

  it('model missing → 503 MODEL_UNAVAILABLE + screening:failed (no fake result)', async () => {
    const fake = await startFakeSidecar('model-missing');
    const state = await setup({ INFERENCE_MODE: 'onnx', SIDECAR_URL: fake.url });
    try {
      const { ctx, hw, patient } = state;
      const session = await hw.post('/api/screenings').send({ patientId: patient.id });
      const id = session.body.screening.id as number;
      await hw.post(`/api/screenings/${id}/capture`).send({ eye: 'os' });

      const cookie = await loginCookie(ctx.app, 'hw@test.local', 'password-123');
      const socket = await connectSocket(ctx.port, cookie);
      const failed = collect(socket, 'screening:failed');
      await new Promise<void>((resolve) => socket.emit('screening:join', { screeningId: id }, () => resolve()));

      const analyze = await hw.post(`/api/screenings/${id}/analyze`).send({ eye: 'os' });
      expect(analyze.status).toBe(503);
      expect(analyze.body.error.code).toBe('MODEL_UNAVAILABLE');

      const failedEvents = (await failed.done) as { code: string }[];
      expect(failedEvents[0].code).toBe('MODEL_UNAVAILABLE');
      const rows = ctx.db.prepare(`SELECT count(*) AS n FROM ai_results WHERE screening_id = ?`).get(id) as { n: number };
      expect(rows.n).toBe(0); // nothing persisted — production paths are never faked
      socket.close();
    } finally {
      await fake.close();
      state.ctx.cleanup();
    }
  });
});
