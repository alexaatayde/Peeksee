import { useMeta } from '../stores/meta';

/**
 * Appointment times are CLINIC wall-clock times (audit B2). The server sends
 * UTC instants and its CLINIC_TIMEZONE (/api/meta → clinic.timeZone); every
 * portal shows appointments in that zone, never the browser's, so a patient
 * and a health worker see the same 8:30 AM whatever device they use.
 */

/** Same default as the server's config (backend/src/lib/clinicTime.ts). */
export const DEFAULT_CLINIC_TIMEZONE = 'Asia/Manila';

/** The clinic's IANA zone from /api/meta (the server default until meta loads). */
export function useClinicTimeZone(): string {
  return useMeta((s) => s.clinicTimeZone) ?? DEFAULT_CLINIC_TIMEZONE;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      return formatter(DEFAULT_CLINIC_TIMEZONE);
    }
    formatters.set(tz, f);
  }
  return f;
}

/**
 * A DISPLAY-ONLY Date whose local fields (getHours, getDate, …) are the clinic's
 * wall-clock time for `value`, so the existing date/time formatters print clinic
 * time. Don't compare it with real instants such as `new Date()`.
 */
export function clinicWallClock(value: string | Date, tz: string): Date {
  const instant = typeof value === 'string' ? new Date(value) : value;
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(instant)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return new Date(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
}

/** Midnight of the clinic's current calendar day, as a display-only local Date. */
export function clinicToday(tz: string, now: Date = new Date()): Date {
  const d = clinicWallClock(now, tz);
  d.setHours(0, 0, 0, 0);
  return d;
}
