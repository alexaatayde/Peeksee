import type { AppConfig } from '../../config.js';
import { createMockGpioProvider, type MockGpioOptions } from './mock.js';
import { createRaspberryPiGpioProvider, type RaspberryPiGpioOptions } from './raspberrypi.js';
import {
  checkIlluminationSafetyProfile,
  createLockedGpioProvider,
  loadIlluminationSafetyProfile,
  withIlluminationLimits,
  type IlluminationSafetyStatus,
  type LoadedSafetyProfile,
  type SafetyTimers,
} from './illuminationSafety.js';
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
  /** Physical providers only: locked until validated, limits, last automatic cutoff. */
  safety?: IlluminationSafetyStatus;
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

export interface PhysicalSafetyOptions {
  /** Tests only: an already-parsed profile instead of ILLUMINATION_SAFETY_PROFILE. */
  safetyProfile?: unknown;
  /** Tests only: fake timers for the automatic cutoff. */
  safetyTimers?: SafetyTimers;
}

export type GpioProviderOptions = MockGpioOptions | (RaspberryPiGpioOptions & PhysicalSafetyOptions);

/**
 * Provider factory selected by GPIO_MODE (never faked in production paths).
 * GPIO_MODE=raspberrypi drives physical LEDs, so it is fail-closed: without a
 * complete illumination safety profile the provider is LOCKED and never
 * touches the PWM hardware (services/gpio/illuminationSafety.ts).
 */
export function createGpioService(
  config: Pick<AppConfig, 'GPIO_MODE'> & Partial<Pick<AppConfig, 'PWM_CHIP' | 'PWM_PERIOD_NS' | 'ILLUMINATION_SAFETY_PROFILE'>>,
  options: GpioProviderOptions = {},
): GpioProvider {
  if (config.GPIO_MODE === 'raspberrypi') {
    const { safetyProfile, safetyTimers, ...pwmOptions } = options as RaspberryPiGpioOptions & PhysicalSafetyOptions;
    const loaded: LoadedSafetyProfile =
      safetyProfile !== undefined
        ? checkIlluminationSafetyProfile(safetyProfile)
        : loadIlluminationSafetyProfile(config.ILLUMINATION_SAFETY_PROFILE);
    if (!loaded.profile) return createLockedGpioProvider(loaded.missing);
    // PWM_CHIP / PWM_PERIOD_NS from the environment (docs/hardware.md);
    // explicit options (tests) win.
    const pwm = createRaspberryPiGpioProvider({
      chip: config.PWM_CHIP,
      periodNs: config.PWM_PERIOD_NS,
      ...pwmOptions,
    });
    return withIlluminationLimits(pwm, loaded.profile.limits, safetyTimers);
  }
  return createMockGpioProvider(options as MockGpioOptions);
}
