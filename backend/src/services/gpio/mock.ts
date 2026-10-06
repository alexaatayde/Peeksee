import type { GpioProvider, GpioStatus, LedMode } from './index.js';
import type { CaptureResult } from '../camera/index.js';

export interface MockGpioOptions {
  /** Receives every state transition (tests assert the IR→white sequence). */
  log?: (step: string) => void;
}

/**
 * Mock LED controller: records the illumination sequence and never fails.
 * The UI labels this provider as mock via GET /api/meta.
 */
export function createMockGpioProvider(options: MockGpioOptions = {}): GpioProvider {
  const log = options.log ?? (() => undefined);
  let mode: LedMode = 'off';
  let intensity = 100;

  return {
    mode: 'mock',

    async getStatus(): Promise<GpioStatus> {
      return { provider: 'mock', mode, intensity, available: true };
    },

    async setMode(next: LedMode): Promise<void> {
      mode = next;
      log(`gpio: mode ${next}`);
    },

    async setIntensity(percent: number): Promise<void> {
      intensity = Math.max(0, Math.min(100, Math.round(percent)));
      log(`gpio: intensity ${intensity}%`);
    },

    async runCaptureSequence(capture) {
      const steps: string[] = [];
      const previous = mode;
      steps.push('white on');
      log('gpio: white on');
      mode = 'white';
      let result: CaptureResult;
      try {
        result = await capture();
        steps.push('capture done');
        log('gpio: capture done');
      } finally {
        mode = previous;
        steps.push(`restore ${previous}`);
        log(`gpio: restore ${previous}`);
      }
      return { steps, result: result! };
    },
  };
}
