import fs from 'node:fs';

/**
 * Is this backend process actually running on a Raspberry Pi?
 *
 * HARDWARE_MODE says which camera the backend is *configured* for, and a
 * Mac .env could say pi-camera-only by mistake. /api/meta reports this
 * separately so the UI never calls a backend "the Raspberry Pi" just because
 * of its configuration (a development Mac has no /proc/device-tree).
 *
 * Raspberry Pi OS exposes the board name in /proc/device-tree/model, e.g.
 * "Raspberry Pi 5 Model B Rev 1.0" (NUL-terminated). Only a yes/no is
 * reported: the exact model is not needed by the UI.
 */
export const DEVICE_TREE_MODEL = '/proc/device-tree/model';

export function detectRaspberryPi(readModel: () => string = () => fs.readFileSync(DEVICE_TREE_MODEL, 'utf8')): boolean {
  try {
    return /raspberry pi/i.test(readModel());
  } catch {
    return false; // no device tree (macOS, Windows, most x86 Linux)
  }
}

let cached: boolean | undefined;

/** detectRaspberryPi() for this process, read once (the board does not change while running). */
export function isRaspberryPiHost(): boolean {
  cached ??= detectRaspberryPi();
  return cached;
}
