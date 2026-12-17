import { describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api';
import { pupilUnavailableMessage } from '../lib/pupilSampler';
import { deviceSourceLabel } from '../pages/ScreeningSession';

/** The UI names what the BACKEND reports, never an assumption (frontend may be proxied to a Pi). */
describe('unit camera label follows the backend hardware mode', () => {
  it('says mock only for HARDWARE_MODE=mock', () => {
    expect(deviceSourceLabel('mock')).toBe('Unit camera (mock)');
    expect(deviceSourceLabel('pi-camera-only')).toBe('Unit camera (Pi IMX219 · camera-only)');
    expect(deviceSourceLabel('raspberrypi')).toBe('Unit camera (Pi IMX219)');
    for (const unknown of [null, undefined, 'something-else']) {
      expect(deviceSourceLabel(unknown)).toBe('Unit camera');
      expect(deviceSourceLabel(unknown)).not.toContain('mock');
    }
  });
});

describe('pupil guidance reports the real cause (no simulated fallback)', () => {
  it('distinguishes refused connection, timeout, unsupported, frame failure, unit unreachable and other failures', () => {
    expect(pupilUnavailableMessage(new ApiError(503, 'PUPIL_SIDECAR_UNREACHABLE', 'x'))).toMatch(/cannot connect to its vision service/);
    expect(pupilUnavailableMessage(new ApiError(504, 'PUPIL_TIMEOUT', 'x'))).toMatch(/responding too slowly/);
    expect(pupilUnavailableMessage(new ApiError(501, 'PUPIL_UNSUPPORTED', 'x'))).toMatch(/does not support it/);
    expect(pupilUnavailableMessage(new ApiError(502, 'PUPIL_FAILED', 'x'))).toMatch(/could not read the last frame/);
    // Older unit backends still send PUPIL_UNAVAILABLE for refused AND timed-out calls: no "not running" claim.
    expect(pupilUnavailableMessage(new ApiError(503, 'PUPIL_UNAVAILABLE', 'x'))).toMatch(/vision service is not reachable/);
    for (const code of ['PUPIL_SIDECAR_UNREACHABLE', 'PUPIL_TIMEOUT', 'PUPIL_UNSUPPORTED', 'PUPIL_FAILED', 'PUPIL_UNAVAILABLE']) {
      expect(pupilUnavailableMessage(new ApiError(503, code, 'x'))).not.toMatch(/not running/);
    }
    expect(pupilUnavailableMessage(new ApiError(502, 'BACKEND_UNREACHABLE', 'x'))).toMatch(/cannot reach the PeekSee unit/);
    expect(pupilUnavailableMessage(new Error('boom'))).toBe('Pupil guidance unavailable right now.');
  });
});
