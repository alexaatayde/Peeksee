import type { AppConfig } from '../../config.js';
import { createMockCameraProvider, type MockOptions } from './mock.js';
import { createRaspberryPiCameraProvider, type RaspberryPiOptions } from './raspberrypi.js';

export type CameraStatus = 'ready' | 'unavailable' | 'disconnected' | 'error';

export interface CameraHealth {
  status: CameraStatus;
  mode: 'mock' | 'raspberrypi';
  details?: string;
}

export interface CaptureResult {
  id: string;
  /** Suggested filename. */
  path: string;
  /** Frame bytes (mock). When absent, the provider wrote `path` itself (libcamera-still). */
  data?: Buffer;
  mime: string;
  width: number;
  height: number;
  provider: 'mock' | 'raspberrypi';
  capturedAt: string;
}

/** A live preview: frames are pushed to onFrame until stop() is called. */
export interface PreviewHandle {
  mime: string;
  onFrame(cb: (frame: Buffer) => void): void;
  stop(): Promise<void>;
}

export interface CameraProvider {
  readonly mode: 'mock' | 'raspberrypi';
  health(): Promise<CameraHealth>;
  startPreview(): Promise<PreviewHandle>;
  captureStill(): Promise<CaptureResult>;
}

export interface CameraService extends CameraProvider {}

export type CameraProviderOptions = MockOptions | RaspberryPiOptions;

/**
 * Provider factory. Production code paths are never faked: the mock and the
 * raspberrypi provider are separate, complete implementations of the same
 * interface, selected once at boot by HARDWARE_MODE. The UI labels mock mode
 * via GET /api/meta.
 */
export function createCameraService(config: Pick<AppConfig, 'HARDWARE_MODE'>, options: CameraProviderOptions = {}): CameraService {
  if (config.HARDWARE_MODE === 'raspberrypi') {
    return createRaspberryPiCameraProvider(options as RaspberryPiOptions);
  }
  return createMockCameraProvider(options as MockOptions);
}
