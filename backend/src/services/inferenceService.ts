import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { createFileVault } from '../lib/fileVault.js';
import { ApiError } from '../lib/ApiError.js';
import { encodePng } from './camera/mockFrames.js';
import { generateMockProcessedImage } from './imageProcessingService.js';
import { sidecarGet, sidecarPost } from './sidecarClient.js';

/**
 * Inference provider pair (INFERENCE_MODE selects):
 *  - mock: deterministic and seedable — the same capture always yields the
 *    same class and confidence (derived from the image bytes, overridable
 *    seed). Output is clearly labeled SIMULATED by the UI.
 *  - onnx: calls the Python sidecar /infer, which runs the INT8 ONNX model.
 *    A missing model surfaces as MODEL_UNAVAILABLE (never a fake result).
 *
 * Both providers return the exact `InferenceResult` contract, enforced by
 * `inferenceResultSchema` (exit criterion: identical schema across modes).
 */

export const CLASSIFICATIONS = ['normal', 'referral', 'inconclusive'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

/** The output contract shared by mock and onnx — also what the sidecar returns. */
export const inferenceResultSchema = z.object({
  classification: z.enum(CLASSIFICATIONS),
  confidence: z.number().min(0).max(1),
  inferenceTimeMs: z.number().nonnegative(),
  modelVersion: z.string().min(1),
  preprocessTimeMs: z.number().nonnegative(),
});

const imagePayloadSchema = z.object({
  b64: z.string().min(1),
  mime: z.literal('image/png'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

/** What the real sidecar must return from /infer (processed image required). */
const sidecarInferSchema = inferenceResultSchema.extend({
  processedImage: imagePayloadSchema,
  gradCam: imagePayloadSchema.optional(),
});

/** One key per capture group, shared by /preprocess and /infer (never mutates the input). */
export function captureCacheKey(imagePaths: string[]): string {
  return createHash('sha256').update([...imagePaths].sort().join('|')).digest('hex');
}

/**
 * Sidecar + model readiness for INFERENCE_MODE=onnx. The sidecar answers
 * GET /health with the model state; a missing or incompatible model is
 * reported as MODEL_UNAVAILABLE so the UI can say so before a screening.
 */
export async function sidecarModelHealth(
  config: Pick<AppConfig, 'SIDECAR_URL' | 'SIDECAR_TIMEOUT_MS'>,
): Promise<'ok' | { error: string; code?: string; modelVersion?: string }> {
  try {
    const body = await sidecarGet<{ model?: { loaded?: boolean; version?: string; error?: string } }>(
      config.SIDECAR_URL,
      '/health',
      Math.min(config.SIDECAR_TIMEOUT_MS, 5000),
    );
    if (body?.model?.loaded) return 'ok';
    return { error: 'AI model unavailable — the trained model is not installed or cannot be loaded', code: 'MODEL_UNAVAILABLE' };
  } catch (err) {
    const code = (err as { code?: string }).code;
    return { error: err instanceof Error ? err.message : 'sidecar unreachable', code: code ?? 'SIDECAR_UNAVAILABLE' };
  }
}

export interface InferenceResult {
  classification: Classification;
  confidence: number;
  inferenceTimeMs: number;
  modelVersion: string;
  provider: 'mock' | 'onnx';
  preprocessTimeMs: number;
  /** PNG bytes of the Grad-CAM overlay (optional — omitted when it would
   *  exceed the latency budget or the model shape does not support it). */
  gradCam?: { b64: string; mime: string; width: number; height: number };
  /** PNG bytes of the processed-image visual (224×224). */
  processedImage: { b64: string; mime: string; width: number; height: number };
  /** Determinism seed actually used. */
  seed: string;
}

export interface InferOptions {
  imagePaths: string[];
  seed?: string;
  gradCam?: boolean;
  budgetMs?: number;
}

export interface InferenceProvider {
  readonly mode: 'mock' | 'onnx';
  infer(opts: InferOptions): Promise<InferenceResult>;
  health(): Promise<'ok' | { error: string; code?: string }>;
}

/* ---------------------------------------------------------------- mock --- */

function seededRandom(seed: string): () => number {
  const hash = createHash('sha256').update(seed).digest();
  let a = hash.readUInt32LE(0) >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Renders the synthetic Grad-CAM overlay (mock): a hot blob over the disc,
 *  deterministic from the seed. Labeled "Simulated overlay" by the UI. */
export function generateMockGradCam(seed: string): Buffer {
  const rand = seededRandom(`${seed}:gradcam`);
  const size = 224;
  const px = Buffer.alloc(size * size * 4);
  const cx = 90 + rand() * 44;
  const cy = 90 + rand() * 44;
  const radius = 40 + rand() * 25;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const d = Math.hypot(x - cx, y - cy) / radius;
      if (d < 1) {
        // JET-ish ramp: dark red → orange → yellow hot core.
        const t = 1 - d;
        px[i] = Math.round(180 * t);
        px[i + 1] = Math.round(90 * t + 40 * t * t);
        px[i + 2] = Math.round(30 * t + 120 * t * t);
        px[i + 3] = Math.round(90 + 165 * t);
      } else {
        px[i + 3] = 0; // transparent background
      }
    }
  }
  return px;
}

/** Encodes the mock Grad-CAM RGBA buffer as PNG via the shared encoder. */
export function encodeMockGradCamPng(seed: string): Buffer {
  return encodePng(224, 224, generateMockGradCam(seed));
}

function mockInfer(opts: InferOptions): InferenceResult {
  const seed = opts.seed ?? captureCacheKey(opts.imagePaths);
  const rand = seededRandom(seed);
  const roll = rand();
  const classification: Classification =
    roll < 0.05 ? 'inconclusive' : roll < 0.4 ? 'referral' : 'normal';
  const confidence = 0.78 + rand() * 0.19;
  const inferenceTimeMs = Math.round(8 + rand() * 22);
  const preprocessTimeMs = Math.round(12 + rand() * 30);
  return {
    classification,
    confidence: Math.round(confidence * 1000) / 1000,
    inferenceTimeMs,
    modelVersion: 'mock-1.0.0',
    provider: 'mock',
    preprocessTimeMs,
    gradCam: opts.gradCam === false ? undefined : { b64: encodeMockGradCamPng(seed).toString('base64'), mime: 'image/png', width: 224, height: 224 },
    processedImage: { b64: generateMockProcessedImage(seed).toString('base64'), mime: 'image/png', width: 224, height: 224 },
    seed,
  };
}

/* ---------------------------------------------------------------- onnx --- */

/**
 * The provider follows `config.INFERENCE_MODE` on every call, so the
 * SuperAdmin AI Model screen can switch modes without a restart
 * (services/inferenceMode.ts). Each result records the provider that made it.
 */
export function createInferenceService(
  config: Pick<AppConfig, 'INFERENCE_MODE' | 'SIDECAR_URL' | 'SIDECAR_TIMEOUT_MS' | 'GRADCAM_BUDGET_MS' | 'DB_KEY' | 'NODE_ENV'>,
): InferenceProvider {
  let onnx: InferenceProvider | null = null;
  const mock = createMockInference();
  const active = (): InferenceProvider => {
    if (config.INFERENCE_MODE !== 'onnx') return mock;
    onnx ??= createOnnxInference(config);
    return onnx;
  };
  return {
    get mode() {
      return active().mode;
    },
    infer: (opts) => active().infer(opts),
    health: () => active().health(),
  };
}

/** Sidecar /infer contract (also used by the AI Model test run). */
export { sidecarInferSchema };

function createOnnxInference(
  config: Pick<AppConfig, 'SIDECAR_URL' | 'SIDECAR_TIMEOUT_MS' | 'GRADCAM_BUDGET_MS' | 'DB_KEY' | 'NODE_ENV'>,
): InferenceProvider {
  // Encrypted captures: decrypted in memory and sent as bytes (see imageProcessingService).
  const vault = createFileVault(config);
  return {
    mode: 'onnx',
    async infer(opts) {
      // Same key as the preceding /preprocess call, so the sidecar reuses
      // that pipeline run instead of repeating it.
      const cacheKey = captureCacheKey(opts.imagePaths);
      const raw = await sidecarPost<unknown>(
        config.SIDECAR_URL,
        '/infer',
        {
          imagesB64: opts.imagePaths.map((p) => vault.read(p).toString('base64')),
          gradCam: opts.gradCam !== false,
          budgetMs: opts.budgetMs ?? config.GRADCAM_BUDGET_MS,
          cacheKey,
        },
        config.SIDECAR_TIMEOUT_MS,
      );
      // Real mode never fills gaps: a response without the real processed
      // image (or with a malformed heatmap) is an error, not a result.
      const parsed = sidecarInferSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ApiError(502, 'SIDECAR_BAD_RESPONSE', 'Vision sidecar returned an unexpected response');
      }
      const { gradCam, processedImage, ...contract } = parsed.data;
      return { ...contract, provider: 'onnx', gradCam, processedImage, seed: cacheKey };
    },
    async health() {
      return sidecarModelHealth(config);
    },
  };
}

function createMockInference(): InferenceProvider {
  return {
    mode: 'mock',
    async infer(opts) {
      return mockInfer(opts);
    },
    async health() {
      return 'ok' as const;
    },
  };
}
