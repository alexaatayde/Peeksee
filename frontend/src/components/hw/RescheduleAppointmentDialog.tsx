import { useRef, useState } from 'react';
import { IcCalendar } from '../admin/icons';
import { Modal, Note } from '../admin/ui';
import { SlotPicker, longDay, slotLabel, useClinicSlots } from './SlotPicker';
import { ApiError, patch, post } from '../../lib/api';
import { clinicWallClock } from '../../lib/clinicTime';
import type { Slot } from '../../lib/patientTypes';
import type { AppointmentRow, AppointmentStatus } from '../../lib/types';

/** Only these hold a slot, so only these can move (the server enforces it too). */
export const RESCHEDULABLE: AppointmentStatus[] = ['pending', 'confirmed'];

const STATUS_LABEL: Record<AppointmentStatus, string> = {
  pending: 'Pending',
  confirmed: 'Confirmed',
  completed: 'Completed',
  declined: 'Declined',
  cancelled: 'Cancelled',
  no_show: 'No-Show',
};

const pad = (n: number) => String(n).padStart(2, '0');

/** The clinic calendar day ("YYYY-MM-DD") of an instant. */
export function clinicDay(iso: string, tz: string): string {
  const d = clinicWallClock(iso, tz);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Codes after which the slot list is stale: clear the choice and reload it. */
const SLOT_CODES = ['SLOT_TAKEN', 'SLOT_IN_PAST', 'INVALID_SLOT'];
/** Codes after which this appointment can't be moved from this dialog any more. */
const STALE_CODES = ['APPOINTMENT_CHANGED', 'NOT_RESCHEDULABLE', 'NOT_FOUND', 'NOT_NO_SHOW', 'PATIENT_ARCHIVED'];

/** A correction reason must say something (the server requires 5–300 characters). */
const REASON_MIN = 5;

/**
 * Staff reschedule (audit M7b): move a Pending or Confirmed appointment to
 * another free CLINIC_TIMEZONE slot. Same slot list and chips as the booking
 * dialog (SlotPicker); saved with the existing PATCH /api/appointments/:id
 * (`scheduledAt`), sending `expectedScheduledAt` — the slot shown here — so a
 * move someone else made first is refused instead of overwritten. Patient and
 * status stay the same. The dialog only reports success after the server
 * accepted the change; on any refusal it stays open with the reason.
 *
 * `correction` (P8, Admin / SuperAdmin): the same dialog corrects an
 * erroneous No-Show. A No-Show's own time has always ended, so the staff
 * member picks a free time and writes a required reason; the server makes the
 * appointment Confirmed there (POST /api/appointments/:id/correct-no-show).
 */
export function RescheduleAppointmentDialog({
  appointment,
  tz,
  today,
  onClose,
  onRescheduled,
  correction = false,
}: {
  appointment: AppointmentRow;
  /** Correct an erroneous No-Show (back to Confirmed at the chosen time). */
  correction?: boolean;
  tz: string;
  /** The clinic's calendar day ("YYYY-MM-DD"), from the server. */
  today: string;
  /** `changed` is true when something (a conflict, a refusal) may have altered the list. */
  onClose: (changed: boolean) => void;
  onRescheduled: (updated: AppointmentRow, previous: AppointmentRow) => void;
}) {
  const currentDay = clinicDay(appointment.scheduledAt, tz);
  const [date, setDate] = useState(currentDay >= today ? currentDay : today);
  const { slots, error: slotsError, dateOk, reload } = useClinicSlots(date, today);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const reasonOk = !correction || reason.trim().length >= REASON_MIN;
  // Set when the server says this appointment can't be moved from here any more.
  const [stale, setStale] = useState(false);
  const refused = useRef(false);
  // Synchronous guard: a second click lands before React re-renders the disabled button.
  const inFlight = useRef(false);

  const differs = slot !== null && new Date(slot.start).getTime() !== new Date(appointment.scheduledAt).getTime();
  const canSubmit = differs && reasonOk && !busy && !stale;

  const submit = async () => {
    if (!slot || !differs || !reasonOk || stale || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = correction
        ? await post<{ appointment: AppointmentRow }>(`/api/appointments/${appointment.id}/correct-no-show`, {
            reason: reason.trim(),
            scheduledAt: slot.start,
            expectedScheduledAt: appointment.scheduledAt,
          })
        : await patch<{ appointment: AppointmentRow }>(`/api/appointments/${appointment.id}`, {
            scheduledAt: slot.start,
            expectedScheduledAt: appointment.scheduledAt,
          });
      onRescheduled(res.appointment, appointment);
    } catch (err) {
      refused.current = true;
      if (err instanceof ApiError) {
        if (err.status === 401) setError('Your session has expired. Sign in again, then reschedule.');
        else if (err.status === 403)
          setError(correction ? 'Only an Admin or SuperAdmin can correct a No-Show.' : "You don't have permission to reschedule appointments.");
        else setError(err.message);
        if (SLOT_CODES.includes(err.code)) {
          setSlot(null);
          void reload();
        }
        if (STALE_CODES.includes(err.code)) setStale(true);
      } else {
        setError('Unable to reach the server. Check the connection and try again — nothing was changed yet.');
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const close = () => {
    if (!busy) onClose(refused.current);
  };

  return (
    <Modal title={correction ? 'Correct No-Show' : 'Reschedule appointment'} icon={<IcCalendar />} onClose={close} wide>
      {correction && (
        <p className="t2" style={{ margin: 0 }}>
          Use this only when the No-Show was recorded in error. Its original time has passed, so choose a new time: the
          appointment becomes Confirmed there. The No-Show stays in the activity log next to this correction.
        </p>
      )}
      <section className="book-step" aria-labelledby="resched-current-h">
        <span className="lbl" id="resched-current-h">
          Current appointment
        </span>
        <dl className="kvg">
          <div>
            <dt>Patient</dt>
            <dd>{appointment.patientName}</dd>
          </div>
          <div>
            <dt>Patient ID</dt>
            <dd className="mono">{appointment.patientCode ?? 'Pending'}</dd>
          </div>
          <div>
            <dt>Current date and time</dt>
            <dd>
              {longDay(currentDay)} · {slotLabel(appointment.scheduledAt, appointment.endsAt, tz)}
            </dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{STATUS_LABEL[appointment.status]}</dd>
          </div>
        </dl>
      </section>

      <fieldset className="book-step" disabled={stale}>
        <legend>1 · New date and time</legend>
        <SlotPicker
          idPrefix="resched"
          dateLabel="New appointment date"
          tz={tz}
          today={today}
          date={date}
          onDate={(next) => {
            setDate(next);
            setSlot(null); // availability is per date
            setError(null);
          }}
          slots={slots}
          slotsError={slotsError}
          dateOk={dateOk}
          onRetry={() => void reload()}
          selected={slot}
          onSelect={(s) => {
            setSlot(s);
            setError(null);
          }}
          busy={busy}
          currentStart={appointment.scheduledAt}
        />
      </fieldset>

      <section className="book-step" aria-labelledby="resched-review-h">
        <span className="lbl" id="resched-review-h">
          2 · Review
        </span>
        {slot && differs ? (
          <>
            <dl className="kvg">
              <div>
                <dt>From</dt>
                <dd>
                  {longDay(currentDay)} · {slotLabel(appointment.scheduledAt, appointment.endsAt, tz)}
                </dd>
              </div>
              <div>
                <dt>To</dt>
                <dd>
                  {longDay(date)} · {slotLabel(slot.start, slot.end, tz)}
                </dd>
              </div>
            </dl>
            <p className="t2" style={{ margin: 0, fontSize: 13 }}>
              {correction
                ? 'The appointment becomes Confirmed at the new time, and the patient sees it in My Appointments.'
                : `The appointment stays ${STATUS_LABEL[appointment.status]}. The current time becomes free for others, and the patient sees the new time in My Appointments.`}
            </p>
          </>
        ) : (
          <p className="t2" style={{ margin: 0 }}>Select a new available time. It must differ from the current one.</p>
        )}
      </section>

      {correction && (
        <section className="book-step">
          <label className="lbl" htmlFor="noshow-correction-reason">
            3 · Reason for the correction (required)
          </label>
          <textarea
            id="noshow-correction-reason"
            className="inp"
            rows={2}
            maxLength={300}
            value={reason}
            disabled={busy || stale}
            aria-describedby="noshow-correction-hint"
            onChange={(e) => setReason(e.target.value)}
          />
          <p id="noshow-correction-hint" className="t2" style={{ margin: '4px 0 0', fontSize: 13 }}>
            Kept in the activity log; not shown to the patient. Do not include clinical details.
          </p>
        </section>
      )}

      {error && <Note role="alert">{error}</Note>}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
        <button className="btn2" type="button" onClick={close} disabled={busy}>
          {stale ? 'Close and refresh' : 'Close'}
        </button>
        <button className="btn" type="button" onClick={() => void submit()} disabled={!canSubmit}>
          {busy ? (correction ? 'Correcting…' : 'Rescheduling…') : correction ? 'Correct to Confirmed' : 'Reschedule appointment'}
        </button>
      </div>
    </Modal>
  );
}
