import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createInferenceService, inferenceResultSchema } from '../src/services/inferenceService.js';
import { generateFrame } from '../src/services/camera/mockFrames.js';
import { createImageProcessingService as createPreprocessing } from '../src/services/imageProcessingService.js';
import { createFileVault } from '../src/lib/fileVault.js';

const TEST_CONFIG = {
  INFERENCE_MODE: 'mock' as const,
  DB_KEY: 'inference-test-key-0123456789',
  SIDECAR_URL: 'http://127.0.0.1:8400',
  SIDECAR_TIMEOUT_MS: 2000,
  GRADCAM_BUDGET_MS: 500,
};

/** Writes 3 synthetic capture PNGs (the triple-shot input). */
function makeTriple(dir: string): string[] {
  const paths: string[] = [];
  for (let i = 0; i < 3; i++) {
    const p = path.join(dir, `shot${i}.png`);
    fs.writeFileSync(p, generateFrame({ width: 640, height: 480, frameIndex: i }));
    paths.push(p);
  }
  return paths;
}

describe('mock inference provider (exit criterion: determinism + schema)', () => {
  it('returns the identical schema the sidecar contract defines', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
    const service = createInferenceService(TEST_CONFIG);
    const result = await service.infer({ imagePaths: makeTriple(dir) });
    expect(inferenceResultSchema.safeParse(result).success).toBe(true);
    expect(result.provider).toBe('mock');
    expect(result.modelVersion).toMatch(/^mock-/);
    expect(result.inferenceTimeMs).toBeGreaterThanOrEqual(0);
    expect(result.confidence).toBeGreaterThanOrEqual(0);
    expect(result.confidence).toBeLessThanOrEqual(1);
    // The mock also produces the derived visuals the results page needs.
    expect(result.processedImage.b64.length).toBeGreaterThan(1000);
    expect(result.gradCam?.b64.length).toBeGreaterThan(1000);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('100 repeated runs on the same image return the same class and confidence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
    const service = createInferenceService(TEST_CONFIG);
    const imagePaths = makeTriple(dir);
    const first = await service.infer({ imagePaths });
    for (let i = 0; i < 100; i++) {
      const again = await service.infer({ imagePaths });
      expect(again.classification).toBe(first.classification);
      expect(again.confidence).toBe(first.confidence);
      expect(again.inferenceTimeMs).toBe(first.inferenceTimeMs);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is seedable: an explicit seed overrides the image-derived seed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
    const service = createInferenceService(TEST_CONFIG);
    const imagePaths = makeTriple(dir);
    const a = await service.infer({ imagePaths, seed: 'seed-a' });
    const a2 = await service.infer({ imagePaths, seed: 'seed-a' });
    expect(a2).toEqual(a);
    expect(a2.seed).toBe('seed-a');
    // A different seed produces a (deterministically) different result stream.
    const b = await service.infer({ imagePaths, seed: 'seed-b' });
    expect(b.seed).toBe('seed-b');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('mock image preprocessing provider', () => {
  it('produces a deterministic 224x224 processed visual with pipeline meta', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
    const service = createPreprocessing(TEST_CONFIG);
    const imagePaths = makeTriple(dir);
    const a = await service.preprocess(imagePaths);
    const b = await service.preprocess(imagePaths);
    expect(a.processedImage.b64).toBe(b.processedImage.b64); // deterministic
    expect(a.processedImage.width).toBe(224);
    expect(a.processedImage.height).toBe(224);
    expect(a.meta.shape).toEqual([1, 3, 224, 224]);
    expect(a.meta.dtype).toBe('float32');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/* ------------------------------------------- onnx provider (fake sidecar) --- */

const VALID_SIDECAR_RESULT = {
  classification: 'referral',
  confidence: 0.91,
  inferenceTimeMs: 41.2,
  modelVersion: 'efficientnet-int8-v1',
  preprocessTimeMs: 88.4,
  gradCam: { b64: Buffer.from('fake-png-bytes').toString('base64'), mime: 'image/png', width: 224, height: 224 },
  processedImage: { b64: Buffer.from('fake-png-bytes').toString('base64'), mime: 'image/png', width: 224, height: 224 },
};

function startFakeSidecar(
  mode: 'ok' | 'model-missing',
): Promise<{ url: string; close: () => Promise<void>; bodies: Record<string, unknown>[] }> {
  const bodies: Record<string, unknown>[] = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (body) bodies.push(JSON.parse(body) as Record<string, unknown>);
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === '/preprocess' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              processedImage: { b64: Buffer.from('processed').toString('base64'), mime: 'image/png', width: 224, height: 224 },
              elapsedMs: 12,
              meta: { shape: [1, 3, 224, 224], dtype: 'float32', mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] },
            }),
          );
          return;
        }
        if (req.url === '/infer' && req.method === 'POST') {
          if (mode === 'model-missing') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'MODEL_UNAVAILABLE', message: 'Model file not found: models/efficientnet/model_int8.onnx' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(VALID_SIDECAR_RESULT));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'nope' } }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
        bodies,
      });
    });
  });
}

describe('onnx inference provider (fake sidecar, identical schema)', () => {
  it('sends encrypted captures to the sidecar as decrypted bytes, never as file paths', async () => {
    const fake = await startFakeSidecar('ok');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
    try {
      const config = { ...TEST_CONFIG, INFERENCE_MODE: 'onnx' as const, SIDECAR_URL: fake.url };
      const vault = createFileVault(config);
      const frames = [0, 1, 2].map((i) => generateFrame({ width: 64, height: 48, frameIndex: i }));
      const paths = frames.map((f, i) => {
        const p = path.join(dir, `shot${i}.png`);
        vault.write(p, f); // encrypted at rest, as the capture route writes them
        return p;
      });
      await createPreprocessing(config).preprocess(paths, { seed: 's' });
      await createInferenceService(config).infer({ imagePaths: paths });
      expect(fake.bodies).toHaveLength(2);
      for (const body of fake.bodies) {
        expect(body.images).toBeUndefined();
        const sent = (body.imagesB64 as string[]).map((b) => Buffer.from(b, 'base64'));
        expect(sent).toEqual(frames);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await fake.close();
    }
  });

  it('maps the sidecar /infer response onto the identical result schema', async () => {
    const fake = await startFakeSidecar('ok');
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
      const service = createInferenceService({ ...TEST_CONFIG, INFERENCE_MODE: 'onnx', SIDECAR_URL: fake.url });
      const result = await service.infer({ imagePaths: makeTriple(dir) });
      expect(inferenceResultSchema.safeParse(result).success).toBe(true);
      expect(result.classification).toBe('referral');
      expect(result.confidence).toBe(0.91);
      expect(result.modelVersion).toBe('efficientnet-int8-v1');
      expect(result.inferenceTimeMs).toBe(41.2);
      expect(result.provider).toBe('onnx');
      expect(result.gradCam?.b64).toBeTruthy();
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      await fake.close();
    }
  });

  it('surfaces a missing model as MODEL_UNAVAILABLE (never a fake result)', async () => {
    const fake = await startFakeSidecar('model-missing');
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
      const service = createInferenceService({ ...TEST_CONFIG, INFERENCE_MODE: 'onnx', SIDECAR_URL: fake.url });
      await expect(service.infer({ imagePaths: makeTriple(dir) })).rejects.toMatchObject({
        status: 503,
        code: 'MODEL_UNAVAILABLE',
      });
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      await fake.close();
    }
  });

  it('surfaces an unreachable sidecar as SIDECAR_UNAVAILABLE', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peeksee-inf-'));
    const service = createInferenceService({
      ...TEST_CONFIG,
      INFERENCE_MODE: 'onnx',
      SIDECAR_URL: 'http://127.0.0.1:1',
      SIDECAR_TIMEOUT_MS: 500,
    });
    await expect(service.infer({ imagePaths: makeTriple(dir) })).rejects.toMatchObject({
      status: 503,
      code: 'SIDECAR_UNAVAILABLE',
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
