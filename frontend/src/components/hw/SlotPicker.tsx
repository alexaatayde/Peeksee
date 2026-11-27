import { useCallback, useEffect, useRef, useState } from 'react';
import { Note } from '../admin/ui';
import { ApiError, get } from '../../lib/api';
import { clinicWallClock } from '../../lib/clinicTime';
import { formatTimeRange } from '../../lib/patientFormat';
import type { Slot, SlotPeriod } from '../../lib/patientTypes';

const PERIODS: { key: SlotPeriod; label: string }[] = [
  { key: 'morning', label: 'Morning' },
  { key: 'afternoon', label: 'Afternoon' },
];

/** "Tuesday, November 17, 2026" for a clinic calendar day "YYYY-MM-DD". */
export function longDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

/** "10:00 AM – 11:00 AM" in the clinic's timezone. */
export function slotLabel(start: string, end: string | null, tz: string): string {
  return formatTimeRange(clinicWallClock(start, tz), end ? clinicWallClock(end, tz) : null);
}

export const isValidDay = (date: string, today: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= today;

/**
 * One clinic day's slots from GET /api/appointments/slots (CLINIC_TIMEZONE,
 * with availability). Only the newest request may set the list, so quick date
 * changes can't show another day's times. `reload` re-fetches (after a
 * SLOT_TAKEN / SLOT_IN_PAST answer).
 */
export function useClinicSlots(date: string, today: string) {
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const dateOk = isValidDay(date, today);

  const reload = useCallback(async () => {
    const id = ++seq.current;
    setSlots(null);
    setError(null);
    try {
      const res = await get<{ slots: Slot[] }>(`/api/appointments/slots?date=${date}`);
      if (id === seq.current) setSlots(res.slots);
    } catch (err) {
      if (id === seq.current) setError(err instanceof ApiError ? err.message : 'Unable to load available times.');
    }
  }, [date]);

  useEffect(() => {
    if (dateOk) void reload();
    else {
      seq.current++;
      setSlots(null);
      setError(null);
    }
  }, [dateOk, reload]);

  return { slots, error, dateOk, reload };
}

/**
 * Date field + Morning/Afternoon slot chips, shared by the staff booking
 * (M7a) and reschedule (M7b) dialogs. `currentStart` marks the slot the
 * appointment already holds: shown as "Current", never selectable.
 */
export function SlotPicker({
  idPrefix,
  tz,
  today,
  date,
  onDate,
  slots,
  slotsError,
  dateOk,
  onRetry,
  selected,
  onSelect,
  busy,
  currentStart,
  dateLabel = 'Appointment date',
}: {
  idPrefix: string;
  tz: string;
  today: string;
  date: string;
  onDate: (date: string) => void;
  slots: Slot[] | null;
  slotsError: string | null;
  dateOk: boolean;
  onRetry: () => void;
  selected: Slot | null;
  onSelect: (slot: Slot) => void;
  busy: boolean;
  currentStart?: string;
  dateLabel?: string;
}) {
  const visible = (period: SlotPeriod) => (slots ?? []).filter((s) => s.period === period);
  const noneFree = slots !== null && slots.length > 0 && slots.every((s) => !s.available);
  return (
    <>
      <label className="sr-only" htmlFor={`${idPrefix}-date`}>
        {dateLabel}
      </label>
      <input
        id={`${idPrefix}-date`}
        className="inp"
        type="date"
        min={today}
        value={date}
        aria-invalid={!dateOk || undefined}
        aria-describedby={`${idPrefix}-date-hint`}
        style={{ maxWidth: 260 }}
        onChange={(e) => onDate(e.target.value)}
      />
      <span id={`${idPrefix}-date-hint`} className="t2" style={{ fontSize: 13 }}>
        {dateOk ? `${longDay(date)} · clinic time` : 'Pick today or a later date.'}
      </span>
      {dateOk && slots === null && !slotsError && (
        <p className="t2" role="status" style={{ margin: 0 }}>
          Loading available times…
        </p>
      )}
      {slotsError && (
        <Note role="alert">
          {slotsError}{' '}
          <button type="button" className="btn2 sm" onClick={onRetry} style={{ marginLeft: 8 }}>
            Retry
          </button>
        </Note>
      )}
      {slots !== null && slots.length === 0 && <p className="t2" style={{ margin: 0 }}>The clinic has no appointment times on this day.</p>}
      {noneFree && <p className="t2" style={{ margin: 0 }}>Every time on this day is booked or has passed. Pick another date.</p>}
      {slots !== null &&
        slots.length > 0 &&
        PERIODS.map(({ key, label }) =>
          visible(key).length === 0 ? null : (
            <div key={key} role="group" aria-label={`${label} times`} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="lbl t2" style={{ fontSize: 13 }}>
                {label}
              </span>
              <div className="slot-grid">
                {visible(key).map((s) => {
                  const text = slotLabel(s.start, s.end, tz);
                  const on = selected?.start === s.start;
                  const current = currentStart !== undefined && new Date(currentStart).getTime() === new Date(s.start).getTime();
                  return (
                    <button
                      key={s.start}
                      type="button"
                      className={on ? 'fchip on' : 'fchip'}
                      aria-pressed={on}
                      disabled={current || !s.available || busy}
                      aria-label={current ? `${text}, current time` : s.available ? text : `${text}, unavailable`}
                      onClick={() => onSelect(s)}
                    >
                      {text}
                      {current && (
                        <span className="bd b-on" style={{ marginLeft: 6 }} aria-hidden="true">
                          Current
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ),
        )}
    </>
  );
}
