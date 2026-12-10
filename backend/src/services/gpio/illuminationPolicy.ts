import type { RequestHandler } from 'express';
import type { AppConfig } from '../../config.js';
import { ApiError } from '../../lib/ApiError.js';

/**
 * Camera-only development mode (HARDWARE_MODE=pi-camera-only) has no
 * illumination hardware: PeekSee must never issue an illumination command
 * there, whatever a client sends (a stale or misconfigured frontend, a
 * script, the admin LED test). Every route that would change LED mode or
 * level runs this check after authentication/authorization and BEFORE
 * touching the GPIO provider, so a refused command changes no state.
 *
 * Other modes are unchanged: `raspberrypi` (clinical unit, real LEDs) and
 * `mock` (simulated GPIO for development) accept commands as before.
 */
export const ILLUMINATION_DISABLED = 'ILLUMINATION_DISABLED';

export function assertIlluminationAllowed(config: Pick<AppConfig, 'HARDWARE_MODE'>): void {
  if (config.HARDWARE_MODE === 'pi-camera-only') {
    throw new ApiError(
      409,
      ILLUMINATION_DISABLED,
      'Illumination is disabled: this unit runs in camera-only development mode (HARDWARE_MODE=pi-camera-only). No LED or GPIO command was sent.',
      { hardwareMode: config.HARDWARE_MODE },
    );
  }
}

/** Route middleware form of assertIlluminationAllowed. */
export function illuminationAllowed(config: Pick<AppConfig, 'HARDWARE_MODE'>): RequestHandler {
  return (_req, _res, next) => {
    try {
      assertIlluminationAllowed(config);
      next();
    } catch (err) {
      next(err);
    }
  };
}
