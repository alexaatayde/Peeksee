import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { IconArrowRight, IconCalendar, IconClock, IconCloudSun, IconSun } from '../../components/patient/icons';
import { PageHeading } from '../../components/patient/PageHeading';
import { PATIENT_ID_PENDING_MESSAGE, usePatient } from '../../components/patient/PatientContext';
import { PILL_ITEM, PILL_OFF, PILL_ON } from '../../components/patient/AppHeader';
import {
  ErrorBanner,
  IconCircle,
  InfoPanel,
  LoadError,
  MonthNav,
  Panel,
  PanelHeader,
  PrimaryCTA,
  Skeleton,
  StepChip,
  SuccessBanner,
} from '../../components/patient/ui';
import { ApiError } from '../../lib/api';
import { createAppointment, listSlots } from '../../lib/patientApi';
import { formatLongDate, formatTimeRange, monthYearLabel, sameDay } from '../../lib/patientFormat';
import { clinicToday, clinicWallClock, useClinicTimeZone } from '../../lib/clinicTime';
import type { Slot, SlotPeriod } from '../../lib/patientTypes';

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Step 1: Sunday-first 6×7 grid of 44px day buttons. */
function DatePicker({ picked, onPick }: { picked: Date; onPick: (d: Date) => void }) {
  const [view, setView] = useState({ y: picked.getFullYear(), m: picked.getMonth() });
  // Days are CLINIC calendar days (audit B2): past days follow the clinic's date, not the browser's.
  const today = clinicToday(useClinicTimeZone());
  const first = new Date(view.y, view.m, 1).getDay();

  const shift = (delta: number) =>
    setView((v) => {
      const d = new Date(v.y, v.m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });

  return (
    <div className="bg-white border border-pk-border rounded-pk-card pt-3.5 px-3 pb-3.5">
      <MonthNav label={monthYearLabel(view.y, view.m)} onPrev={() => shift(-1)} onNext={() => shift(1)} className="mb-2.5" />
      <div className="grid grid-cols-7">
        {WEEKDAYS.map((d) => (
          <div key={d} className="text-xs font-medium text-pk-muted text-center py-1">
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-y-1">
        {Array.from({ length: 42 }, (_, i) => {
          const date = new Date(view.y, view.m, 1 - first + i);
          const inMonth = date.getMonth() === view.m;
          const past = date < today;
          const on = inMonth && sameDay(date, picked);
          const cls = !inMonth
            ? 'text-[#9DB1CB] cursor-default'
            : past
              ? 'text-pk-disabled cursor-not-allowed line-through'
              : on
                ? 'bg-[linear-gradient(180deg,var(--pk-accent-from),var(--pk-accent))] text-pk-ink font-semibold'
                : 'text-pk-ink cursor-pointer hover:bg-pk-tint';
          return (
            <button
              key={i}
              type="button"
              disabled={past || !inMonth}
              aria-pressed={on}
              aria-label={`${MONTHS[date.getMonth()]} ${date.getDate()}${past ? ', unavailable' : ''}`}
              onClick={() => onPick(date)}
              className={`w-11 h-11 mx-auto rounded-full border-0 bg-transparent text-sm font-medium flex items-center justify-center ${cls}`}
            >
              {date.getDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SlotButton({ slot, on, onPick }: { slot: Slot; on: boolean; onPick: () => void }) {
  const tz = useClinicTimeZone();
  const cls = !slot.available
    ? 'border-[#E3ECF8] bg-pk-tint text-[#50698D] cursor-not-allowed line-through'
    : on
      ? 'border-pk-navy bg-pk-navy text-white cursor-pointer'
      : 'border-pk-border-active bg-white text-pk-ink cursor-pointer hover:border-[#9DB4D3]';
  return (
    <button
      type="button"
      disabled={!slot.available}
      aria-pressed={on}
      onClick={onPick}
      className={`min-h-[52px] px-[18px] rounded-full border font-medium text-sm ${cls}`}
    >
      {formatTimeRange(clinicWallClock(slot.start, tz), clinicWallClock(slot.end, tz))}
    </button>
  );
}

export function BookAppointment() {
  const { patient, error: patientError, reload: reloadPatient } = usePatient();
  const tz = useClinicTimeZone();
  const [picked, setPicked] = useState<Date>(() => clinicToday(tz));
  const [period, setPeriod] = useState<SlotPeriod>('morning');
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [slotError, setSlotError] = useState<string | null>(null);
  const [slot, setSlot] = useState<Slot | null>(null);
  const [booking, setBooking] = useState(false);
  const [booked, setBooked] = useState(false);
  const [bookError, setBookError] = useState<string | null>(null);
  // One idempotency key per picked slot: a retry or double click of the same
  // booking returns the same appointment instead of creating a second one.
  const requestKey = useRef<{ start: string; key: string } | null>(null);

  const idPending = patient !== null && !patient.id;

  const loadSlots = useCallback(() => {
    if (!patient) return;
    setSlots(null);
    setSlotError(null);
    listSlots(patient, picked)
      .then(setSlots)
      .catch((e: unknown) => setSlotError(e instanceof ApiError ? e.message : 'Unable to load available times.'));
  }, [patient, picked]);

  useEffect(loadSlots, [loadSlots]);

  const visible = useMemo(() => (slots ?? []).filter((s) => s.period === period), [slots, period]);

  const pickDate = (d: Date) => {
    setPicked(d);
    setSlot(null); // availability is per date
    setBooked(false);
    setBookError(null);
  };

  const pickPeriod = (p: SlotPeriod) => {
    setPeriod(p);
    setSlot(null); // switching the period clears the slot
    setBooked(false);
  };

  const book = async () => {
    if (!patient || !slot) return;
    setBooking(true);
    setBookError(null);
    if (requestKey.current?.start !== slot.start) requestKey.current = { start: slot.start, key: crypto.randomUUID() };
    try {
      await createAppointment(patient, slot, requestKey.current.key);
      requestKey.current = null;
      setBooked(true);
      setSlot(null);
      loadSlots();
    } catch (e) {
      setBookError(e instanceof ApiError ? e.message : 'Unable to book this appointment. Please try again.');
      // Slot gone: show fresh availability so the patient can pick another time.
      if (e instanceof ApiError && e.status === 409) {
        setSlot(null);
        loadSlots();
      }
    } finally {
      setBooking(false);
    }
  };

  const canBook = !!slot && !idPending && !booking;
  const summary = slot
    ? `${formatLongDate(picked)} · ${formatTimeRange(clinicWallClock(slot.start, tz), clinicWallClock(slot.end, tz))}`
    : 'Pick a date and an available time.';

  return (
    <>
      <PageHeading
        crumb="Appointments › Book Appointment"
        title="Book your appointment now!"
        subtitle="Cataract Eye Fundus Screening · about 1 hour"
      />

      {idPending && (
        <div id="id-pending" className="mb-6">
          <InfoPanel>{PATIENT_ID_PENDING_MESSAGE}</InfoPanel>
        </div>
      )}
      {patientError && (
        <Panel className="p-6 mb-6">
          <LoadError message={patientError} onRetry={reloadPatient} />
        </Panel>
      )}

      <main className="flex flex-col gap-6">
        <div className="flex flex-wrap gap-6">
          <Panel aria-labelledby="pd" className="flex-[1_1_340px] p-6">
            <PanelHeader
              icon={
                <IconCircle>
                  <IconCalendar />
                </IconCircle>
              }
              title="Pick a date"
              titleId="pd"
              right={<StepChip>Step 1</StepChip>}
            />
            <DatePicker picked={picked} onPick={pickDate} />
          </Panel>

          <Panel variant="filled" aria-labelledby="as" className="flex-[1_1_340px] p-6">
            <PanelHeader
              icon={
                <IconCircle bg="white">
                  <IconClock />
                </IconCircle>
              }
              title="Available Schedule"
              titleId="as"
              right={<StepChip tone="white">Step 2</StepChip>}
            />
            <div role="group" aria-label="Time of day" className="flex gap-0.5 p-1 border border-pk-border rounded-full bg-white mb-5">
              {(['morning', 'afternoon'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={period === p}
                  onClick={() => pickPeriod(p)}
                  className={`${PILL_ITEM} flex-1 ${period === p ? PILL_ON : PILL_OFF}`}
                >
                  {p === 'morning' ? <IconSun /> : <IconCloudSun />}
                  {p === 'morning' ? 'Morning' : 'Afternoon'}
                </button>
              ))}
            </div>
            {slotError ? (
              <LoadError message={slotError} onRetry={loadSlots} />
            ) : slots === null ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5" aria-label="Loading times">
                {[0, 1, 2].map((i) => (
                  <Skeleton key={i} className="h-[52px] rounded-full" />
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5">
                {visible.map((s) => (
                  <SlotButton
                    key={s.start}
                    slot={s}
                    on={slot?.start === s.start}
                    onPick={() => {
                      setSlot(s);
                      setBooked(false);
                      setBookError(null);
                    }}
                  />
                ))}
              </div>
            )}
            <p className="mt-4 mb-0 text-[13px] text-pk-muted">Struck-through times are already taken.</p>
          </Panel>
        </div>

        <Panel aria-label="Summary" className="p-6 flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-[13px] text-pk-muted">Your booking</div>
            <div className="text-[17px] font-medium tracking-[-0.01em] mt-0.5">{summary}</div>
          </div>
          <PrimaryCTA
            onClick={() => void book()}
            disabled={!canBook}
            busy={booking}
            aria-describedby={idPending ? 'id-pending' : undefined}
            icon={<IconArrowRight width={2.2} />}
          >
            Book Appointment
          </PrimaryCTA>
          {booked && (
            <SuccessBanner className="basis-full flex flex-wrap items-center gap-x-4 gap-y-2 px-[18px] py-3.5 rounded-[18px]">
              Appointment requested — waiting for the health worker to approve it.{' '}
              <Link to="/patient/appointments" className="text-pk-ink font-semibold underline">
                View in My Appointments
              </Link>
            </SuccessBanner>
          )}
          {bookError && <ErrorBanner className="basis-full px-[18px] py-3.5 rounded-[18px]">{bookError}</ErrorBanner>}
        </Panel>
      </main>
    </>
  );
}
