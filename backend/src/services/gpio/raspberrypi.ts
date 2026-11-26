import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from '../../lib/ApiError.js';
import type { GpioProvider, GpioStatus, Led, LedMode } from './index.js';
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
  const levels: Record<Led, number> = { ir: 100, white: 100 };
  const clamp = (p: number) => Math.max(0, Math.min(100, Math.round(p)));
  let lastError: string | undefined;
  /** Channels already exported + configured (export once, not on every change). */
  const ready = new Set<string>();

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

  /** Export a PWM channel once; EEXIST/EBUSY means already exported (fine).
   *  After a fresh export udev may need a moment to fix the new files'
   *  permissions, so the first configuration write is retried briefly. */
  async function ensureExported(channel: string): Promise<void> {
    if (ready.has(channel)) return;
    if (!isAvailable()) throw unavailable('PWM sysfs not present');
    try {
      fs.writeFileSync(path.join(chipDir(), 'export'), channel.replace('pwm', ''), 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EBUSY') {
        throw unavailable(`export ${channel}: ${(err as Error).message}`);
      }
    }
    for (let attempt = 0; ; attempt++) {
      try {
        // duty 0 first: a period shorter than the current duty is rejected.
        write(channel, 'duty_cycle', '0');
        write(channel, 'period', String(periodNs));
        write(channel, 'enable', '1');
        break;
      } catch (err) {
        if (attempt >= 10) throw err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    ready.add(channel);
  }

  /** Both LEDs off; never throws (used on failure paths and shutdown). */
  function forceOff(): boolean {
    let ok = true;
    for (const channel of [whiteChannel, irChannel]) {
      try {
        fs.writeFileSync(path.join(chipDir(), channel, 'duty_cycle'), '0', 'utf8');
      } catch {
        ok = false;
      }
    }
    mode = 'off';
    return ok;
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
        intensity: levels[mode === 'white' ? 'white' : 'ir'],
        levels: { ...levels },
        available: isAvailable(),
        details: isAvailable() ? undefined : (lastError ?? 'PWM sysfs not present'),
      };
    },

    async setMode(next: LedMode): Promise<void> {
      if (!isAvailable()) throw unavailable();
      await ensureExported(whiteChannel);
      await ensureExported(irChannel);
      const white = next === 'white' ? dutyFor(levels.white) : 0;
      const ir = next === 'ir' ? dutyFor(levels.ir) : 0;
      // Turn the outgoing LED off first so white and IR are never both lit.
      if (white === 0) write(whiteChannel, 'duty_cycle', '0');
      if (ir === 0) write(irChannel, 'duty_cycle', '0');
      if (white > 0) write(whiteChannel, 'duty_cycle', String(white));
      if (ir > 0) write(irChannel, 'duty_cycle', String(ir));
      mode = next;
    },

    async setIntensity(percent: number): Promise<void> {
      levels.ir = levels.white = clamp(percent);
      // Re-apply on whichever LED is currently lit.
      if (mode === 'off') return;
      await this.setMode(mode);
    },

    async setLevel(led: Led, percent: number): Promise<void> {
      levels[led] = clamp(percent);
      // Only the lit LED needs a new duty cycle; the other picks it up when switched on.
      if (mode === led) await this.setMode(mode);
    },

    async runCaptureSequence(capture) {
      const steps: string[] = [];
      const previous = mode;
      if (!isAvailable()) throw unavailable();
      try {
        await this.setMode('white');
      } catch (err) {
        forceOff();
        throw err; // no capture without the white illumination
      }
      steps.push('white on');
      let result: CaptureResult | undefined;
      let captureError: unknown;
      try {
        result = await capture();
        steps.push('capture done');
      } catch (err) {
        captureError = err;
      }
      // Restore IR so the operator can align the next eye without fumbling
      // in the dark; 'off' stays off. Best-effort: a restore failure must
      // never hide the capture error, and the white LED never stays lit.
      const restore: LedMode = previous === 'off' ? 'off' : 'ir';
      try {
        await this.setMode(restore);
        steps.push(`restore ${restore}`);
      } catch {
        forceOff();
        steps.push('restore failed (LEDs off)');
        if (!captureError) captureError = unavailable('could not restore illumination after capture');
      }
      if (captureError) throw captureError;
      return { steps, result: result! };
    },

    async shutdown() {
      if (isAvailable()) forceOff();
    },
  };
}
