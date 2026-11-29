import type { AppConfig } from '../../config.js';
import { createMockCameraProvider, type MockOptions } from './mock.js';
import { createRaspberryPiCameraProvider, resolveCameraApps, type RaspberryPiOptions } from './raspberrypi.js';

export type CameraStatus = 'ready' | 'unavailable' | 'disconnected' | 'error';

/** HARDWARE_MODE. 'pi-camera-only' = the real IMX219 camera without the
 *  illumination hardware: development only, never a clinical capture. */
export type CameraMode = 'mock' | 'raspberrypi' | 'pi-camera-only';

export interface CameraHealth {
  status: CameraStatus;
  mode: CameraMode;
  details?: string;
  /** Detected sensor (e.g. "imx219"), real camera only. */
  sensor?: string;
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
  /** 'browser' = frames captured in the operator's browser (dev only, see uploaded.ts). */
  provider: 'mock' | 'raspberrypi' | 'browser';
  capturedAt: string;
}

/** A live preview: frames are pushed to onFrame until stop() is called. */
export interface PreviewHandle {
  mime: string;
  onFrame(cb: (frame: Buffer) => void): void;
  /** The stream ended on its own (camera released for a still, unplugged, crashed). */
  onEnd?(cb: () => void): void;
  stop(): Promise<void>;
}

/**
 * The shared capture contract. The screening capture route only needs this,
 * so the mock, Raspberry Pi and browser-upload sources all run the same
 * LED sequence, triple-shot grouping and encrypted storage.
 */
export interface StillSource {
  captureStill(): Promise<CaptureResult>;
}

export interface CameraProvider extends StillSource {
  readonly mode: CameraMode;
  health(): Promise<CameraHealth>;
  startPreview(): Promise<PreviewHandle>;
  /** Releases the camera (preview process, a running still). Process shutdown. */
  shutdown?(): Promise<void>;
}

export interface CameraService extends CameraProvider {}

export type CameraProviderOptions = MockOptions | RaspberryPiOptions;

/**
 * Provider factory. Production code paths are never faked: the mock and the
 * raspberrypi provider are separate, complete implementations of the same
 * interface, selected once at boot by HARDWARE_MODE. The UI labels mock mode
 * via GET /api/meta. 'pi-camera-only' is the SAME real provider under its own
 * mode name: the capture route stores its images as 'pi-camera-only'
 * (non-clinical) and runs no LED sequence. A failing real camera is an error,
 * never a fallback to mock frames.
 */
export function createCameraService(
  config: Pick<AppConfig, 'HARDWARE_MODE'> & Partial<Pick<AppConfig, 'CAMERA_TUNING_FILE' | 'CAMERA_AWB_GAINS'>>,
  options: CameraProviderOptions = {},
): CameraService {
  if (config.HARDWARE_MODE === 'raspberrypi' || config.HARDWARE_MODE === 'pi-camera-only') {
    // rpicam-* on current Raspberry Pi OS, libcamera-* on older images.
    // Tuning is optional (unset = auto tuning file + automatic white balance)
    // and only ever reaches the real camera; the mock ignores it.
    return createRaspberryPiCameraProvider({
      apps: resolveCameraApps(),
      tuning: { tuningFile: config.CAMERA_TUNING_FILE, awbGains: config.CAMERA_AWB_GAINS },
      ...(options as RaspberryPiOptions),
      mode: config.HARDWARE_MODE,
    });
  }
  return createMockCameraProvider(options as MockOptions);
}
