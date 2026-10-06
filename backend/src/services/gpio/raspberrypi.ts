import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from '../../lib/ApiError.js';
import type { GpioProvider, GpioStatus, LedMode } from './index.js';
import type { CaptureResult } from '../camera/index.js';

export interface RaspberryPiGpioOptions {
  /** Base of the kernel PWM chip sysfs tree (tests inject a temp dir). */
  sysfsBase?: string;
  /** pwmchip device name on the Pi 5 RP1. */
  chip?: string;
  /** Channel (pwm0/pwm1) per LED. pwm0 = GPIO 18 (white), pwm1 = GPIO 19 (IR). */
  whiteChannel?: string;
  irChannel?: string;
  /** PWM period in ns (1 kHz default). */
  periodNs?: number;
  now?: () => string;
}

const DEFAULTS = {
  sysfsBase: '/sys/class/pwm',
  chip: 'pwmchip2',
  whiteChannel: 'pwm0',
  irChannel: 'pwm1',
  periodNs: 1_000_000,
};

/**
 * Raspberry Pi 5 LED controller via the kernel PWM overlay (sysfs interface).
 *
 * IMPORTANT: legacy pigpio does NOT support the Pi 5. This provider writes the
 * kernel PWM sysfs tree directly (see docs/hardware.md for the overlay lines
 * and wiring). It has NEVER been tested on the device — flagged UNVERIFIED.
 *
 * Failure behavior: any unavailable GPIO surfaces as a structured
 * GPIO_UNAVAILABLE error (503); it never crashes the process.
 */
export function createRaspberryPiGpioProvider(options: RaspberryPiGpioOptions = {}): GpioProvider {
  const sysfsBase = options.sysfsBase ?? DEFAULTS.sysfsBase;
  const chip = options.chip ?? DEFAULTS.chip;
  const whiteChannel = options.whiteChannel ?? DEFAULTS.whiteChannel;
  const irChannel = options.irChannel ?? DEFAULTS.irChannel;
  const periodNs = options.periodNs ?? DEFAULTS.periodNs;

  let mode: LedMode = 'off';
  let intensity = 100;
  let lastError: string | undefined;

  function chipDir(): string {
    return path.join(sysfsBase, chip);
  }

  function unavailable(details?: string): ApiError {
    lastError = details;
    return new ApiError(503, 'GPIO_UNAVAILABLE', `LED control unavailable${details ? ` (${details})` : ''}`);
  }

  function isAvailable(): boolean {
    return fs.existsSync(chipDir());
  }

  function write(channel: string, file: string, value: string): void {
    if (!isAvailable()) throw unavailable('PWM sysfs not present');
    const p = path.join(chipDir(), channel, file);
    try {
      fs.writeFileSync(p, value, 'utf8');
    } catch (err) {
      throw unavailable(`write ${file}: ${(err as Error).message}`);
    }
  }

  /** Export both PWM channels; EEXIST means already exported (fine). */
  function ensureExported(channel: string): void {
    if (!isAvailable()) throw unavailable('PWM sysfs not present');
    try {
      fs.writeFileSync(path.join(chipDir(), 'export'), channel.replace('pwm', ''), 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EBUSY') {
        throw unavailable(`export ${channel}: ${(err as Error).message}`);
      }
    }
    write(channel, 'period', String(periodNs));
    write(channel, 'duty_cycle', '0');
    write(channel, 'enable', '1');
  }

  function dutyFor(percent: number): number {
    return Math.round((periodNs * Math.max(0, Math.min(100, percent))) / 100);
  }

  return {
    mode: 'raspberrypi',

    async getStatus(): Promise<GpioStatus> {
      return {
        provider: 'raspberrypi',
        mode,
        intensity,
        available: isAvailable(),
        details: isAvailable() ? undefined : (lastError ?? 'PWM sysfs not present'),
      };
    },

    async setMode(next: LedMode): Promise<void> {
      if (!isAvailable()) throw unavailable();
      ensureExported(whiteChannel);
      ensureExported(irChannel);
      const white = next === 'white' ? dutyFor(intensity) : 0;
      const ir = next === 'ir' ? dutyFor(intensity) : 0;
      write(whiteChannel, 'duty_cycle', String(white));
      write(irChannel, 'duty_cycle', String(ir));
      mode = next;
    },

    async setIntensity(percent: number): Promise<void> {
      intensity = Math.max(0, Math.min(100, Math.round(percent)));
      // Re-apply on whichever LED is currently lit.
      if (mode === 'off') return;
      await this.setMode(mode);
    },

    async runCaptureSequence(capture) {
      const steps: string[] = [];
      const previous = mode;
      if (!isAvailable()) throw unavailable();
      steps.push('white on');
      await this.setMode('white');
      let result: CaptureResult;
      try {
        result = await capture();
        steps.push('capture done');
      } finally {
        // Restore IR so the operator can align the next eye without fumbling
        // in the dark; 'off' stays off.
        const restore: LedMode = previous === 'off' ? 'off' : 'ir';
        await this.setMode(restore);
        steps.push(`restore ${restore}`);
      }
      return { steps, result: result! };
    },
  };
}
