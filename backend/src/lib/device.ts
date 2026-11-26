/**
 * Best-effort browser / operating system from a stored User-Agent header
 * (sessions.user_agent, migration 016). No dependency, no fingerprinting:
 * only well-known product tokens are recognised, and anything else is left
 * null so screens can say "Unknown device" instead of guessing.
 */
export interface DeviceInfo {
  browser: string | null;
  os: string | null;
}

export function parseUserAgent(ua: string | null): DeviceInfo {
  if (!ua) return { browser: null, os: null };
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone/i.test(ua)
      ? 'iPhone'
      : /iPad/i.test(ua)
        ? 'iPad'
        : /Windows/i.test(ua)
          ? 'Windows'
          : /Mac OS X|Macintosh/i.test(ua)
            ? 'macOS'
            : /CrOS/i.test(ua)
              ? 'ChromeOS'
              : /Raspbian|Linux (armv7l|aarch64)/i.test(ua)
                ? 'Raspberry Pi'
                : /Linux/i.test(ua)
                  ? 'Linux'
                  : null;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  return { browser, os };
}

/** "Chrome · Windows", "PeekSee kiosk · Raspberry Pi", … (SuperAdmin Sessions screen). */
export function describeDevice(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const { browser, os } = parseUserAgent(ua);
  // The unit's own browser (kiosk Chromium on the Pi) reads as the kiosk.
  if (os === 'Raspberry Pi' && (browser === 'Chrome' || !browser)) return 'PeekSee kiosk · Raspberry Pi';
  if (browser && os) return `${browser} · ${os}`;
  return browser ?? os ?? ua.slice(0, 60);
}
