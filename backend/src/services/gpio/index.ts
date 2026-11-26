import type { AppConfig } from '../../config.js';
import { createMockGpioProvider, type MockGpioOptions } from './mock.js';
import { createRaspberryPiGpioProvider, type RaspberryPiGpioOptions } from './raspberrypi.js';
import type { CaptureResult } from '../camera/index.js';

export type LedMode = 'off' | 'ir' | 'white';
export type Led = 'ir' | 'white';

export interface GpioStatus {
  provider: 'mock' | 'raspberrypi';
  mode: LedMode;
  /** Brightness of the lit LED (the IR level while both are off), 0..100. */
  intensity: number;
  /** Per-LED brightness used whenever that LED is switched on, 0..100. */
  levels: Record<Led, number>;
  available: boolean;
  details?: string;
}

export interface GpioProvider {
  readonly mode: 'mock' | 'raspberrypi';
  getStatus(): Promise<GpioStatus>;
  setMode(mode: LedMode): Promise<void>;
  /** Sets BOTH LEDs' brightness (the original single-level control). */
  setIntensity(percent: number): Promise<void>;
  /** Sets one LED's brightness; re-applied at once if that LED is lit. */
  setLevel(led: Led, percent: number): Promise<void>;
  /**
   * Capture illumination sequence: white on → capture callback → restore the
   * previous mode (IR for the next eye). The operator confirms alignment
   * while IR is on BEFORE calling this.
   */
  runCaptureSequence(capture: () => Promise<CaptureResult>): Promise<{ steps: string[]; result: CaptureResult }>;
  /** Both LEDs off (process start/shutdown). Best-effort; never throws. */
  shutdown?(): Promise<void>;
}

export type GpioProviderOptions = MockGpioOptions | RaspberryPiGpioOptions;

/** Provider factory selected by GPIO_MODE (never faked in production paths). */
export function createGpioService(
  config: Pick<AppConfig, 'GPIO_MODE'> & Partial<Pick<AppConfig, 'PWM_CHIP' | 'PWM_PERIOD_NS'>>,
  options: GpioProviderOptions = {},
): GpioProvider {
  if (config.GPIO_MODE === 'raspberrypi') {
    // PWM_CHIP / PWM_PERIOD_NS from the environment (docs/hardware.md);
    // explicit options (tests) win.
    return createRaspberryPiGpioProvider({
      chip: config.PWM_CHIP,
      periodNs: config.PWM_PERIOD_NS,
      ...(options as RaspberryPiGpioOptions),
    });
  }
  return createMockGpioProvider(options as MockGpioOptions);
}
