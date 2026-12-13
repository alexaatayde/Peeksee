import { Note } from '../admin/ui';
import { slotLabel } from './SlotPicker';
import { APPOINTMENT_STATUS_STYLE } from '../../lib/appointmentScreening';
import { clinicWallClock } from '../../lib/clinicTime';
import type { AppointmentRow } from '../../lib/types';

/** Shared pieces of the Secretary and Doctor / Specialist dashboards (P4). */

export function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

/** "Mon, Dec 15 · 9:00 AM – 9:30 AM" in the clinic's timezone. */
export function appointmentWhen(row: Pick<AppointmentRow, 'scheduledAt' | 'endsAt'>, tz: string): string {
  const day = clinicWallClock(row.scheduledAt, tz).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day} · ${slotLabel(row.scheduledAt, row.endsAt, tz)}`;
}

/** "9:00 AM – 9:30 AM" (rows already limited to one day). */
export function appointmentTime(row: Pick<AppointmentRow, 'scheduledAt' | 'endsAt'>, tz: string): string {
  return slotLabel(row.scheduledAt, row.endsAt, tz);
}

export function AppointmentBadge({ status }: { status: AppointmentRow['status'] }) {
  const style = APPOINTMENT_STATUS_STYLE[status];
  return <span className={`bd ${style.tone}`}>{style.label}</span>;
}

/** A failed load or refresh, with Retry. Earlier data stays on screen. */
export function DashboardError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Note role="alert">
      {message}{' '}
      <button type="button" className="btn2 sm" onClick={onRetry} style={{ marginLeft: 8 }}>
        Retry
      </button>
    </Note>
  );
}

/** SQLite `datetime('now')` strings are UTC without a zone marker. */
export function registeredOn(value: string, tz: string): string {
  const d = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return clinicWallClock(d, tz).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}
