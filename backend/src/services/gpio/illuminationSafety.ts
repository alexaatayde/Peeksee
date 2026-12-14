import fs from 'node:fs';
import { z } from 'zod';
import { ApiError } from '../../lib/ApiError.js';
import type { CaptureResult } from '../camera/index.js';
import type { GpioProvider, GpioStatus, Led, LedMode } from './index.js';

/**
 * Physical illumination is LOCKED until the hardware is validated.
 *
 * PeekSee's LED path (Interface PCB, IR + white Superflux LEDs, kernel PWM)
 * has not been electrically or optically validated, and no safe output
 * levels or exposure durations have been measured. So the software never
 * drives physical LEDs on its own judgement:
 *
 *  - GPIO_MODE=raspberrypi without a complete illumination safety profile
 *    gets a LOCKED provider. It never opens the PWM sysfs tree and refuses
 *    every on-command (409 ILLUMINATION_NOT_VALIDATED, listing what is
 *    missing). "Off" is accepted as a no-op: nothing was ever switched on.
 *  - The profile (ILLUMINATION_SAFETY_PROFILE, a JSON file) must record the
 *    electrical validation, the optical-safety validation, an INDEPENDENT
 *    hardware fail-off mechanism and per-LED limits (duty ceiling, maximum
 *    on-time) taken from those measurements. Nothing here ships default
 *    limits: no "safe" percentage or duration is assumed.
 *  - With a complete profile the provider is wrapped by
 *    withIlluminationLimits: duty ceilings, automatic cutoff after the
 *    maximum on-time, a capture-time limit for the white LED, and LEDs off
 *    on every failure path.
 *
 * A profile is a RECORD of validation done elsewhere, not proof of it: this
 * code cannot measure irradiance or check the PCB. A software timer is not
 * an independent fail-off either. Until electrical and optical validation is
 * complete, keep the LEDs physically disconnected (or otherwise reliably
 * disabled) whatever this software says.
 *
 * GPIO_MODE=mock (simulated GPIO, nothing physical) is not affected.
 */

export const ILLUMINATION_NOT_VALIDATED = 'ILLUMINATION_NOT_VALIDATED';
export const ILLUMINATION_LIMIT_EXCEEDED = 'ILLUMINATION_LIMIT_EXCEEDED';
export const ILLUMINATION_TIMEOUT = 'ILLUMINATION_TIMEOUT';

const evidence = z.object({
  reportRef: z.string().trim().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
  validatedBy: z.string().trim().min(1),
});

const ledLimit = z.object({
  /** Highest PWM duty cycle (percent) the optical-safety validation allows. */
  maxDutyPct: z.number().gt(0).max(100),
  /** Longest continuous on-time (ms) the validation allows; auto-off after it. */
  maxOnMs: z.number().int().positive(),
});

export const illuminationSafetyProfileSchema = z.object({
  schemaVersion: z.literal(1),
  hardware: z.object({
    interfacePcbRevision: z.string().trim().min(1),
    irLed: z.string().trim().min(1),
    whiteLed: z.string().trim().min(1),
  }),
  electricalValidation: evidence,
  opticalSafetyValidation: evidence.extend({ standard: z.string().trim().min(1) }),
  /** The fail-off that does not depend on this software (e.g. a hardware timer / interlock on the PCB). */
  independentHardwareCutoff: evidence.extend({ mechanism: z.string().trim().min(1) }),
  limits: z.object({ ir: ledLimit, white: ledLimit }),
});

export type IlluminationSafetyProfile = z.infer<typeof illuminationSafetyProfileSchema>;
export type IlluminationLimits = IlluminationSafetyProfile['limits'];

/** Safety state reported with GET /api/gpio/status (physical providers only). */
export interface IlluminationSafetyStatus {
  physical: true;
  locked: boolean;
  /** Why physical illumination is locked (requirements not met). */
  missing?: string[];
  limits?: IlluminationLimits;
  lastCutoff?: { mode: LedMode; reason: 'max-on-time' | 'capture-timeout' | 'capture-failed' | 'command-failed'; at: string; ledsOff: boolean } | null;
}

/** Requirements a profile must meet, named for the status / startup log. */
const REQUIREMENT_LABELS: Record<string, string> = {
  hardware: 'hardware identification (Interface PCB revision, IR and white LED parts)',
  electricalValidation: 'electrical validation record (report reference, date, validated by)',
  opticalSafetyValidation: 'optical-safety validation record (standard, report reference, date, validated by)',
  independentHardwareCutoff: 'independent hardware fail-off mechanism (verified, not software-only)',
  limits: 'validated per-LED limits (maximum duty cycle and maximum on-time for IR and white)',
  schemaVersion: 'profile schemaVersion 1',
};

export interface LoadedSafetyProfile {
  profile: IlluminationSafetyProfile | null;
  missing: string[];
}

/** Validates a parsed profile; any gap leaves physical illumination locked. */
export function checkIlluminationSafetyProfile(raw: unknown): LoadedSafetyProfile {
  const parsed = illuminationSafetyProfileSchema.safeParse(raw);
  if (parsed.success) return { profile: parsed.data, missing: [] };
  const missing = new Set<string>();
  for (const issue of parsed.error.issues) {
    const top = String(issue.path[0] ?? '');
    missing.add(REQUIREMENT_LABELS[top] ?? `profile field ${issue.path.join('.') || '(root)'}`);
  }
  return { profile: null, missing: [...missing] };
}

/** Reads ILLUMINATION_SAFETY_PROFILE. Unset, unreadable or incomplete = locked. */
export function loadIlluminationSafetyProfile(filePath: string | undefined): LoadedSafetyProfile {
  if (!filePath) {
    return {
      profile: null,
      missing: ['ILLUMINATION_SAFETY_PROFILE is not set: no hardware or optical-safety validation is on record', ...Object.values(REQUIREMENT_LABELS).slice(0, 5)],
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return { profile: null, missing: [`ILLUMINATION_SAFETY_PROFILE could not be read as JSON (${(err as Error).message})`] };
  }
  return checkIlluminationSafetyProfile(raw);
}

function notValidated(missing: string[]): ApiError {
  return new ApiError(
    409,
    ILLUMINATION_NOT_VALIDATED,
    'Physical illumination is locked: the LED hardware and its optical safety have not been validated. No LED or GPIO command was sent.',
    { missing },
  );
}

/**
 * GPIO_MODE=raspberrypi without a complete safety profile. Never touches
 * the PWM sysfs tree (not even to export or zero a channel).
 */
export function createLockedGpioProvider(missing: string[]): GpioProvider {
  const refuse = async (): Promise<never> => {
    throw notValidated(missing);
  };
  return {
    mode: 'raspberrypi',
    async getStatus(): Promise<GpioStatus> {
      return {
        provider: 'raspberrypi',
        mode: 'off',
        intensity: 0,
        levels: { ir: 0, white: 0 },
        available: false,
        details: 'Physical illumination locked: hardware and optical-safety validation incomplete',
        safety: { physical: true, locked: true, missing },
      };
    },
    async setMode(next: LedMode): Promise<void> {
      if (next !== 'off') await refuse();
    },
    setIntensity: refuse,
    setLevel: refuse,
    runCaptureSequence: refuse,
    async shutdown() {
      // Nothing was ever switched on; the PWM tree is never opened.
    },
  };
}

export interface SafetyTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: SafetyTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Enforces validated limits on a physical provider:
 *  - a request above a LED's duty ceiling is refused (409); a stored level
 *    above it is lowered to the ceiling before that LED is switched on;
 *  - every on-state is cut off automatically after that LED's maxOnMs;
 *  - a capture whose white illumination outlasts white.maxOnMs is aborted
 *    and both LEDs are switched off (ILLUMINATION_TIMEOUT);
 *  - a failed command or capture leaves the LEDs off (shutdown fallback).
 * This is a software layer ON TOP of the independent hardware fail-off the
 * profile records; it never replaces it.
 */
export function withIlluminationLimits(
  inner: GpioProvider,
  limits: IlluminationLimits,
  timers: SafetyTimers = realTimers,
): GpioProvider {
  let cutoffTimer: unknown = null;
  let lastCutoff: IlluminationSafetyStatus['lastCutoff'] = null;

  const disarm = () => {
    if (cutoffTimer !== null) timers.clearTimeout(cutoffTimer);
    cutoffTimer = null;
  };

  /** Both LEDs off, whatever it takes; reports whether it worked. */
  async function allOff(): Promise<boolean> {
    disarm();
    try {
      await inner.setMode('off');
      return true;
    } catch {
      try {
        await inner.shutdown?.();
        return (await inner.getStatus()).mode === 'off';
      } catch {
        return false;
      }
    }
  }

  async function cutoff(mode: LedMode, reason: NonNullable<IlluminationSafetyStatus['lastCutoff']>['reason']) {
    const ledsOff = await allOff();
    lastCutoff = { mode, reason, at: new Date().toISOString(), ledsOff };
  }

  function arm(mode: LedMode) {
    disarm();
    if (mode === 'off') return;
    cutoffTimer = timers.setTimeout(() => {
      cutoffTimer = null;
      void cutoff(mode, 'max-on-time');
    }, limits[mode].maxOnMs);
  }

  function assertWithinCeiling(led: Led, percent: number) {
    const max = limits[led].maxDutyPct;
    if (percent > max) {
      throw new ApiError(409, ILLUMINATION_LIMIT_EXCEEDED, `The ${led === 'ir' ? 'IR' : 'white'} LED level exceeds its validated maximum.`, {
        led,
        requested: percent,
        maxDutyPct: max,
      });
    }
  }

  /** Lowers a stored level above the ceiling before that LED lights. */
  async function capStoredLevel(led: Led) {
    const { levels } = await inner.getStatus();
    if (levels[led] > limits[led].maxDutyPct) await inner.setLevel(led, limits[led].maxDutyPct);
  }

  return {
    mode: inner.mode,

    async getStatus(): Promise<GpioStatus> {
      const status = await inner.getStatus();
      return { ...status, safety: { physical: true, locked: false, limits, lastCutoff } };
    },

    async setMode(next: LedMode): Promise<void> {
      try {
        if (next !== 'off') await capStoredLevel(next);
        await inner.setMode(next);
      } catch (err) {
        await cutoff(next, 'command-failed');
        throw err;
      }
      arm(next);
    },

    async setIntensity(percent: number): Promise<void> {
      assertWithinCeiling('ir', percent);
      assertWithinCeiling('white', percent);
      await inner.setIntensity(percent);
    },

    async setLevel(led: Led, percent: number): Promise<void> {
      assertWithinCeiling(led, percent);
      await inner.setLevel(led, percent);
    },

    async runCaptureSequence(capture) {
      let timedOut = false;
      const guarded = () =>
        new Promise<CaptureResult>((resolve, reject) => {
          const handle = timers.setTimeout(() => {
            timedOut = true;
            reject(new ApiError(503, ILLUMINATION_TIMEOUT, 'Capture took longer than the validated white-light limit; the LEDs were switched off.'));
          }, limits.white.maxOnMs);
          capture().then(
            (result) => {
              timers.clearTimeout(handle);
              resolve(result);
            },
            (err: unknown) => {
              timers.clearTimeout(handle);
              reject(err);
            },
          );
        });
      disarm(); // the sequence switches IR off for the white exposure
      try {
        await capStoredLevel('white');
        const out = await inner.runCaptureSequence(guarded);
        arm((await inner.getStatus()).mode); // restored IR is cut off again after its limit
        return out;
      } catch (err) {
        if (timedOut) await cutoff('white', 'capture-timeout');
        else await cutoff('white', 'capture-failed');
        throw err;
      }
    },

    async shutdown() {
      disarm();
      await inner.shutdown?.();
    },
  };
}
