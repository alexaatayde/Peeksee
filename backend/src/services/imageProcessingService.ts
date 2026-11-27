import { createHash } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { createFileVault } from '../lib/fileVault.js';
import { encodePng } from './camera/mockFrames.js';
import { sidecarPost } from './sidecarClient.js';
import { ApiError } from '../lib/ApiError.js';
import { captureCacheKey, sidecarModelHealth } from './inferenceService.js';

/**
 * Image preprocessing provider pair (INFERENCE_MODE selects):
 *  - mock: deterministic synthetic "processed" visual (clearly simulated —
 *    the results page labels it), no sidecar involved.
 *  - onnx: calls the Python sidecar /preprocess, which runs the exact
 *    preprocessing pipeline the training code uses
 *    (temporal average → CLAHE → bilateral → artifact suppression →
 *    resize 224 → normalize).
 *
 * The same interface shape is returned by both providers.
 */

export interface PreprocessResult {
  provider: 'mock' | 'onnx';
  /** Saved processed-image visual (PNG) for the results page. */
  processedImage: { path: string; mime: string; width: number; height: number; b64?: string };
  elapsedMs: number;
  meta: {
    shape: number[];
    dtype: string;
    mean: number[];
    std: number[];
    /** Determinism seed actually used (mock) or content hash (onnx). */
    seed: string;
  };
}

export interface ImageProcessingProvider {
  readonly mode: 'mock' | 'onnx';
  preprocess(imagePaths: string[], opts?: { seed?: string }): Promise<PreprocessResult>;
  health(): Promise<'ok' | { error: string; code?: string }>;
}

/* ---------------------------------------------------------------- mock --- */

/** Small deterministic PRNG (mulberry32) — same seed, same sequence. */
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

/**
 * Renders a deterministic "contrast-enhanced fundus" 224×224 PNG — the mock
 * stand-in for the CLAHE/bilateral-processed image. Parameters derive from
 * the seed, so the same capture always produces the same visual.
 */
export function generateMockProcessedImage(seed: string): Buffer {
  const rand = seededRandom(seed);
  const size = 224;
  const cx = 112;
  const cy = 112;
  const radius = 86;
  const contrast = 1.15 + rand() * 0.3;
  const vesselStrength = 0.5 + rand() * 0.35;
  const px = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const dx = x - cx;
      const dy = y - cy;
      const d = Math.sqrt(dx * dx + dy * dy) / radius;

      let r = 20, g = 22, b = 28;
      if (d < 1) {
        const falloff = 1 - d * d;
        // Enhanced contrast: steeper falloff + stronger vessels than the raw frame.
        r = Math.round(40 + 180 * Math.pow(falloff, 1.25) * contrast);
        g = Math.round(14 + 44 * falloff * contrast);
        b = Math.round(10 + 24 * falloff * contrast);
        const angle = Math.atan2(dy, dx);
        const streak = Math.abs(Math.sin(angle * 7 + d * 16));
        const vessel = 1 - Math.pow(streak, 10) * vesselStrength * falloff;
        r = Math.round(r * vessel);
        g = Math.round(g * vessel);
        b = Math.round(b * vessel);
        // Optic disc highlight (sharpened).
        const odx = x - (cx - radius * 0.38);
        const ody = y - (cy + radius * 0.18);
        const od = Math.sqrt(odx * odx + ody * ody) / (radius * 0.26);
        if (od < 1) {
          const w = 1 - od;
          r = Math.round(r + (255 - r) * w * 0.9);
          g = Math.round(g + (240 - g) * w * 0.9);
          b = Math.round(b + (200 - b) * w * 0.9);
        }
      }
      // Processing marker: thin cyan ring so the processed visual is
      // unmistakably synthetic and distinct from the raw capture.
      if (Math.abs(Math.hypot(dx, dy) - radius) < 1.5) {
        r = 34; g = 211; b = 238;
      }
      px[i] = Math.max(0, Math.min(255, r));
      px[i + 1] = Math.max(0, Math.min(255, g));
      px[i + 2] = Math.max(0, Math.min(255, b));
      px[i + 3] = 255;
    }
  }
  return encodePng(size, size, px);
}

/* ---------------------------------------------------------------- onnx --- */

/** Follows `config.INFERENCE_MODE` on every call (runtime switch, see inferenceService). */
export function createImageProcessingService(
  config: Pick<AppConfig, 'INFERENCE_MODE' | 'SIDECAR_URL' | 'SIDECAR_TIMEOUT_MS' | 'DB_KEY' | 'NODE_ENV'>,
): ImageProcessingProvider {
  let onnx: ImageProcessingProvider | null = null;
  const mock = createMockImageProcessing();
  const active = (): ImageProcessingProvider => {
    if (config.INFERENCE_MODE !== 'onnx') return mock;
    onnx ??= createOnnxImageProcessing(config);
    return onnx;
  };
  return {
    get mode() {
      return active().mode;
    },
    preprocess: (paths, opts) => active().preprocess(paths, opts),
    health: () => active().health(),
  };
}

function createOnnxImageProcessing(
  config: Pick<AppConfig, 'SIDECAR_URL' | 'SIDECAR_TIMEOUT_MS' | 'DB_KEY' | 'NODE_ENV'>,
): ImageProcessingProvider {
  // Captures are encrypted at rest: decrypt in memory and send the bytes,
  // so the sidecar never needs the key or a plaintext file.
  const vault = createFileVault(config);
  return {
    mode: 'onnx',
    async preprocess(imagePaths) {
      const started = Date.now();
      // Shared with the /infer call that follows (sidecar in-memory hand-off).
      const cacheKey = captureCacheKey(imagePaths);
      const res = await sidecarPost<{
        processedImage: { b64: string; mime: string; width: number; height: number };
        elapsedMs: number;
        meta: { shape: number[]; dtype: string; mean: number[]; std: number[] };
      }>(
        config.SIDECAR_URL,
        '/preprocess',
        { imagesB64: imagePaths.map((p) => vault.read(p).toString('base64')), cacheKey },
        config.SIDECAR_TIMEOUT_MS,
      );
      if (!res?.processedImage?.b64 || !res.meta) {
        throw new ApiError(502, 'SIDECAR_BAD_RESPONSE', 'Vision sidecar returned an unexpected response');
      }
      return {
        provider: 'onnx' as const,
        processedImage: {
          path: '', // caller persists the b64 PNG and fills the path
          mime: res.processedImage.mime,
          width: res.processedImage.width,
          height: res.processedImage.height,
          b64: res.processedImage.b64,
        },
        elapsedMs: Math.round(Date.now() - started),
        meta: { ...res.meta, seed: cacheKey },
      };
    },
    async health() {
      return sidecarModelHealth(config);
    },
  };
}

function createMockImageProcessing(): ImageProcessingProvider {
  return {
    mode: 'mock',
    async preprocess(imagePaths, opts = {}) {
      const started = Date.now();
      const seed = opts.seed ?? captureCacheKey(imagePaths);
      const png = generateMockProcessedImage(seed);
      return {
        provider: 'mock' as const,
        processedImage: { path: '', mime: 'image/png', width: 224, height: 224, b64: png.toString('base64') },
        elapsedMs: Math.round(Date.now() - started),
        meta: {
          shape: [1, 3, 224, 224],
          dtype: 'float32',
          mean: [0.485, 0.456, 0.406],
          std: [0.229, 0.224, 0.225],
          seed,
        },
      };
    },
    async health() {
      return 'ok' as const;
    },
  };
}
