/**
 * Clinic calendar time (audit M4).
 *
 * Timestamps are stored in UTC: SQLite `datetime('now')` ("2026-11-16 09:30:00")
 * and a few ISO strings ("2026-11-16T09:30:00.000Z"). "Today", "this month"
 * and per-day counts must follow the CLINIC's calendar, not UTC and not the
 * server's OS timezone (SQLite's 'localtime' modifier reads the OS zone,
 * which is UTC on a fresh Raspberry Pi). Everything here works from an
 * explicit IANA zone (config CLINIC_TIMEZONE, default Asia/Manila) with Intl,
 * so the answer is the same whatever TZ the process runs under.
 *
 * Queries compare `datetime(column)` (normalises both stored formats to
 * "YYYY-MM-DD HH:MM:SS" UTC) against half-open bounds [start, end).
 */

export const DEFAULT_CLINIC_TIMEZONE = 'Asia/Manila';

/** True when `tz` is an IANA zone this runtime knows. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface Parts {
  year: number;
  month: number; // 1–12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of an instant in `tz`. */
function partsIn(tz: string, instant: Date): Parts {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(instant)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return { year: out.year, month: out.month, day: out.day, hour: out.hour % 24, minute: out.minute, second: out.second };
}

/** Offset of `tz` from UTC at an instant, in ms (Manila: +8 h). */
function offsetMs(tz: string, instant: Date): number {
  const p = partsIn(tz, instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The UTC instant of a local wall-clock time in `tz` (DST-safe: re-checks the offset once). */
function zonedToUtc(tz: string, year: number, month: number, day: number): Date {
  const guess = Date.UTC(year, month - 1, day);
  let utc = guess - offsetMs(tz, new Date(guess));
  const second = offsetMs(tz, new Date(utc));
  utc = guess - second;
  return new Date(utc);
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** "YYYY-MM-DD HH:MM:SS" (UTC), the format of SQLite datetime('now'). */
export function toSqlUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** The clinic calendar date of an instant: "YYYY-MM-DD". */
export function clinicDate(tz: string, instant: Date = new Date()): string {
  const p = partsIn(tz, instant);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** The clinic calendar month of an instant: "YYYY-MM". */
export function clinicMonth(tz: string, instant: Date = new Date()): string {
  return clinicDate(tz, instant).slice(0, 7);
}

/** The clinic calendar year of an instant. */
export function clinicYear(tz: string, instant: Date = new Date()): number {
  return partsIn(tz, instant).year;
}

/** Calendar arithmetic on "YYYY-MM-DD" (no timezone involved). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export interface UtcRange {
  /** Inclusive, "YYYY-MM-DD HH:MM:SS" UTC. */
  start: string;
  /** Exclusive, "YYYY-MM-DD HH:MM:SS" UTC. */
  end: string;
}

/** UTC bounds of one clinic calendar day ("YYYY-MM-DD"). */
export function clinicDayRange(tz: string, date: string): UtcRange {
  return clinicDaysRange(tz, date, date);
}

/** UTC bounds from the start of clinic day `from` to the end of clinic day `to` (inclusive days). */
export function clinicDaysRange(tz: string, from: string, to: string): UtcRange {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = addDays(to, 1).split('-').map(Number);
  return { start: toSqlUtc(zonedToUtc(tz, fy, fm, fd)), end: toSqlUtc(zonedToUtc(tz, ty, tm, td)) };
}

/** UTC bounds of the clinic's current day. */
export function clinicTodayRange(tz: string, now: Date = new Date()): UtcRange & { date: string } {
  const date = clinicDate(tz, now);
  return { date, ...clinicDayRange(tz, date) };
}

/** Wall-clock parts (year, month 1–12, day, hour, minute, second) of an instant in `tz`. */
export function clinicParts(tz: string, instant: Date): Readonly<Parts> {
  return partsIn(tz, instant);
}

/** True when "YYYY-MM-DD" names a real calendar date (no 2026-02-30). */
export function isCalendarDate(date: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * The UTC instant of a clinic wall-clock time (audit B2), whatever TZ the
 * server process runs under. Returns null when that local time does not exist
 * in `tz` (skipped by a daylight-saving jump), so a caller can never turn it
 * into a different time by accident. When a local time happens twice (clocks
 * set back), the earlier instant is used, so each label maps to one instant.
 */
export function clinicWallTimeToUtc(
  tz: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date | null {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  // The zone's offsets around this time (both sides of any transition that day).
  const offsets = new Set([-1, 0, 1].map((d) => offsetMs(tz, new Date(asUtc + d * 86_400_000))));
  const matches = [...offsets]
    .map((offset) => asUtc - offset)
    .filter((t) => {
      const p = partsIn(tz, new Date(t));
      return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
    })
    .sort((a, b) => a - b);
  return matches.length > 0 ? new Date(matches[0]) : null;
}

/** Parses a stored timestamp (either format) as a UTC instant. */
export function parseStoredUtc(value: string): Date {
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

/** SQL fragment: `datetime(col) >= ? AND datetime(col) < ?` (bind start, end). */
export function inRangeSql(column: string): string {
  return `datetime(${column}) >= ? AND datetime(${column}) < ?`;
}
