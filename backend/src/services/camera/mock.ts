import { randomUUID } from 'node:crypto';
import { ApiError } from '../../lib/ApiError.js';
import { generateFrame } from './mockFrames.js';
import type { CameraHealth, CameraProvider, CaptureResult, PreviewHandle } from './index.js';

export interface MockOptions {
  fps?: number;
  width?: number;
  height?: number;
  /** Force capture failures (MOCK_CAMERA_FAIL=true) so error states can be
   *  exercised. Mock provider only — production paths are unaffected. */
  fail?: boolean;
}

const DEFAULTS = { fps: 15, width: 640, height: 480 };

/**
 * Mock camera: generates deterministic synthetic test frames in pure Node
 * (no camera hardware involved). The UI must label this provider as "Mock".
 */
export function createMockCameraProvider(options: MockOptions = {}): CameraProvider {
  const fps = options.fps ?? DEFAULTS.fps;
  const width = options.width ?? DEFAULTS.width;
  const height = options.height ?? DEFAULTS.height;
  const fail = options.fail ?? false;
  let frameIndex = 0;

  return {
    mode: 'mock',

    async health(): Promise<CameraHealth> {
      return fail
        ? { status: 'unavailable', mode: 'mock', details: 'Mock camera configured to fail' }
        : { status: 'ready', mode: 'mock' };
    },

    async startPreview(): Promise<PreviewHandle> {
      let cb: ((frame: Buffer) => void) | null = null;
      let stopped = false;
      const interval = setInterval(() => {
        if (stopped || !cb) return;
        cb(generateFrame({ width, height, frameIndex: frameIndex++ }));
      }, Math.round(1000 / fps));
      interval.unref?.();

      return {
        mime: 'image/png',
        onFrame(handler) {
          cb = handler;
          // Push one frame immediately so the client is never staring at nothing.
          cb(generateFrame({ width, height, frameIndex: frameIndex++ }));
        },
        async stop() {
          stopped = true;
          clearInterval(interval);
        },
      };
    },

    async captureStill(): Promise<CaptureResult> {
      if (fail) {
        throw new ApiError(503, 'CAMERA_UNAVAILABLE', 'Mock camera is configured to fail (MOCK_CAMERA_FAIL=true)');
      }
      const id = randomUUID();
      const capturedAt = new Date().toISOString();
      const data = generateFrame({ width, height, frameIndex: frameIndex++ });
      return { id, path: `${id}.png`, data, mime: 'image/png', width, height, provider: 'mock', capturedAt };
    },
  };
}
