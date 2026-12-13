import { useMemo, useState } from 'react';
import type { Appointment, AppointmentStatus } from '../../lib/patientTypes';
import { formatMonthShort, monthYearLabel, sameDay } from '../../lib/patientFormat';
import { clinicToday, clinicWallClock, useClinicTimeZone } from '../../lib/clinicTime';
import { BADGE_STYLES, MonthNav, Panel } from './ui';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const LEGEND_ORDER: AppointmentStatus[] = ['pending', 'confirmed', 'cancelled', 'declined', 'completed', 'no_show'];

/** 6px marker in the status badge's colours (fill = badge background,
 *  ring = badge text) so light badges stay visible on white. */
function Marker({ status }: { status: AppointmentStatus }) {
  const s = BADGE_STYLES[status];
  return (
    <span
      aria-hidden="true"
      className="block w-1.5 h-1.5 rounded-full"
      style={{ background: s.bg, boxShadow: status === 'confirmed' ? undefined : `inset 0 0 0 1px ${s.fg}` }}
    />
  );
}

/**
 * The patient's appointments on a Monday-first month grid (HANDOFF §4.4).
 * Days with appointments are buttons that open the first one's details.
 */
export function AppointmentCalendar({
  appointments,
  onOpen,
}: {
  appointments: Appointment[];
  onOpen: (appt: Appointment) => void;
}) {
  // The clinic's calendar (audit B2): "today" and each appointment's day are clinic dates.
  const tz = useClinicTimeZone();
  const today = clinicToday(tz);
  const [view, setView] = useState({ y: today.getFullYear(), m: today.getMonth() });

  const cells = useMemo(() => {
    const first = new Date(view.y, view.m, 1);
    const lead = (first.getDay() + 6) % 7; // Monday-first
    const daysInMonth = new Date(view.y, view.m + 1, 0).getDate();
    const total = Math.ceil((lead + daysInMonth) / 7) * 7;
    return Array.from({ length: total }, (_, i) => {
      const date = new Date(view.y, view.m, 1 - lead + i);
      const inMonth = date.getMonth() === view.m;
      const list = inMonth
        ? appointments.filter((a) => sameDay(clinicWallClock(a.start, tz), date)).sort((a, b) => a.start.localeCompare(b.start))
        : [];
      return { date, inMonth, list };
    });
  }, [view, appointments, tz]);

  const legend = LEGEND_ORDER.filter((st) => cells.some((c) => c.list.some((a) => a.status === st)));

  const shift = (delta: number) =>
    setView((v) => {
      const d = new Date(v.y, v.m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });

  return (
    <Panel variant="filled" aria-label="Appointment Calendar">
      <MonthNav label={monthYearLabel(view.y, view.m)} onPrev={() => shift(-1)} onNext={() => shift(1)} className="mb-3.5" />
      <div className="bg-white border border-pk-border rounded-pk-card py-3 px-2.5">
        <div className="grid grid-cols-7">
          {WEEKDAYS.map((d) => (
            <div key={d} className="text-xs font-medium text-pk-muted text-center py-1">
              {d}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {cells.map(({ date, inMonth, list }) => {
            const isToday = sameDay(date, today);
            const number = (
              <span
                className={`w-[38px] h-[38px] rounded-full flex flex-col items-center justify-center gap-0.5 text-[13px] font-medium ${
                  inMonth ? 'text-pk-ink' : 'text-pk-disabled'
                } ${isToday ? 'ring-[1.5px] ring-inset ring-pk-link' : ''}`}
              >
                <span className="leading-none">{date.getDate()}</span>
                {list.length > 0 && (
                  <span className="flex gap-0.5">
                    {list.slice(0, 3).map((a) => (
                      <Marker key={a.id} status={a.status} />
                    ))}
                  </span>
                )}
              </span>
            );
            if (list.length === 0) {
              return (
                <div key={date.toISOString()} className="h-11 flex items-center justify-center">
                  {number}
                </div>
              );
            }
            const statuses = Array.from(new Set(list.map((a) => BADGE_STYLES[a.status].label))).join(', ');
            const label = `${formatMonthShort(date)} ${date.getDate()}, ${list.length} appointment${list.length === 1 ? '' : 's'}, ${statuses}`;
            return (
              <button
                key={date.toISOString()}
                type="button"
                aria-label={label}
                onClick={() => onOpen(list[0])}
                className="h-11 w-full flex items-center justify-center border-0 bg-transparent p-0 cursor-pointer rounded-full group"
              >
                <span className="rounded-full group-hover:bg-pk-tint">{number}</span>
              </button>
            );
          })}
        </div>
      </div>
      {legend.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-2 mt-3.5">
          {legend.map((st) => (
            <span key={st} className="inline-flex items-center gap-1.5 text-[13px] text-pk-muted">
              <Marker status={st} />
              {BADGE_STYLES[st].label}
            </span>
          ))}
        </div>
      )}
    </Panel>
  );
}
