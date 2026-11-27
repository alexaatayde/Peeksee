/** Date, time and name formatting for the patient portal. Formats follow the
 *  reference screens (docs/peeksee-ui-handoff/reference). */

/** SQLite `datetime('now')` values are UTC without a zone ("2026-08-02 10:30:00"). */
export function parseDbDate(value: string): Date {
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

/** A calendar date ("1970-05-29") as a local date, so it never shifts a day. */
export function parseCalendarDate(value: string): Date {
  const [y, m, d] = value.slice(0, 10).split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export function monthYearLabel(year: number, month: number): string {
  return `${MONTHS[month]} ${year}`;
}

/** "Aug 3, 2026" */
export function formatShortDate(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "May 29, 1970" / "October 30, 2026" */
export function formatLongDate(d: Date): string {
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

/** "10/2/2026" */
export function formatNumericDate(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

/** "Fri" */
export function formatWeekday(d: Date): string {
  return d.toLocaleDateString('en-US', { weekday: 'short' });
}

/** "Aug" */
export function formatMonthShort(d: Date): string {
  return d.toLocaleDateString('en-US', { month: 'short' });
}

function clock(d: Date): { time: string; meridiem: string } {
  const h = d.getHours();
  const time = `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')}`;
  return { time, meridiem: h < 12 ? 'AM' : 'PM' };
}

/** "10:30 AM" */
export function formatTime(d: Date): string {
  const c = clock(d);
  return `${c.time} ${c.meridiem}`;
}

/** "10:30 AM – 11:30 AM" (tables). */
export function formatTimeRangeFull(start: Date, end: Date | null): string {
  return end ? `${formatTime(start)} – ${formatTime(end)}` : formatTime(start);
}

/** "10:30 – 11:30 AM", or "11:30 AM – 12:30 PM" across noon. `sep` lets the
 *  appointment modal use its tighter "10:30–11:30 AM". */
export function formatTimeRange(start: Date, end: Date | null, sep = ' – '): string {
  if (!end) return formatTime(start);
  const a = clock(start);
  const b = clock(end);
  return a.meridiem === b.meridiem
    ? `${a.time}${sep}${b.time} ${b.meridiem}`
    : `${a.time} ${a.meridiem}${sep}${b.time} ${b.meridiem}`;
}

/** "now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function formatRelative(d: Date, now = new Date()): string {
  const s = Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000));
  if (s < 60) return 'now';
  const units: [number, string][] = [
    [60 * 60 * 24, 'day'],
    [60 * 60, 'hour'],
    [60, 'minute'],
  ];
  for (const [size, unit] of units) {
    if (s >= size) {
      const n = Math.floor(s / size);
      return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
    }
  }
  return 'now';
}

export function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

export function firstNameOf(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

/** "male" → "Male" */
export function genderLabel(gender: string): string {
  return gender ? gender[0].toUpperCase() + gender.slice(1).toLowerCase() : '';
}

/** Same calendar day in local time. */
export function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Local YYYY-MM-DD (API date parameter). */
export function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
