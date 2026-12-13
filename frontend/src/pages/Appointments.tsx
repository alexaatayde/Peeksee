import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { IcBan, IcCalendar, IcPlus, IcSearch } from '../components/admin/icons';
import { useCan } from '../lib/useCan';
import type { Capability } from '../lib/capabilities';
import { BookAppointmentDialog, longDay, slotLabel, type BookingReturn } from '../components/hw/BookAppointmentDialog';
import { RESCHEDULABLE, RescheduleAppointmentDialog, clinicDay } from '../components/hw/RescheduleAppointmentDialog';
import { Modal, Note, Panel, PanelHeader } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead, Pagination } from '../components/hw/ui';
import { SearchSortBar, type SortOption } from '../components/SearchSortBar';
import { ApiError, get, patch } from '../lib/api';
import { subscribeAppointmentUpdates } from '../lib/liveUpdates';
import type { AppointmentListResponse, AppointmentRow, AppointmentStatus } from '../lib/types';
import { clinicToday, clinicWallClock, useClinicTimeZone } from '../lib/clinicTime';
import {
  APPOINTMENT_STATUS_STYLE,
  canStartScreening,
  linkedScreeningLabel,
  patientRecordReturn,
  startScreeningPath,
} from '../lib/appointmentScreening';

const PAGE_SIZE = 8;

type SortKey = 'date' | 'name' | 'code';
type StatusKey = '' | AppointmentStatus;

const SORT_OPTIONS: SortOption<SortKey>[] = [
  {
    key: 'name',
    label: 'A-Z',
    hint: 'Name',
    icon: 'M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12',
  },
  {
    key: 'code',
    label: 'ID',
    hint: 'P001...',
    icon: 'M7 20l4-16m2 16l4-16M6 9h14M4 15h14',
  },
  {
    key: 'date',
    label: 'Date',
    hint: 'Upcoming',
    icon: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z',
  },
];

const STATUS_STYLE = APPOINTMENT_STATUS_STYLE;

const STATUS_KEYS: StatusKey[] = ['', 'pending', 'confirmed', 'completed', 'declined', 'cancelled', 'no_show'];

export type Action = 'confirm' | 'decline' | 'complete' | 'cancel' | 'noShow';

/** `needs`: the capability the server checks for that change (P3). */
const ACTIONS: Record<Action, { label: string; busy: string; to: AppointmentStatus; danger: boolean; needs: Capability }> = {
  confirm: { label: 'Confirm', busy: 'Confirming…', to: 'confirmed', danger: false, needs: 'appointments.review' },
  decline: { label: 'Decline', busy: 'Declining…', to: 'declined', danger: true, needs: 'appointments.review' },
  complete: { label: 'Mark Completed', busy: 'Saving…', to: 'completed', danger: false, needs: 'appointments.complete' },
  cancel: { label: 'Cancel', busy: 'Cancelling…', to: 'cancelled', danger: true, needs: 'appointments.manage' },
  noShow: { label: 'Mark as No-Show', busy: 'Saving…', to: 'no_show', danger: true, needs: 'appointments.markNoShow' },
};

/** The actions offered per status. The server's rules (appointmentService
 *  TRANSITIONS) decide what is allowed; final statuses offer none. */
const ACTIONS_FOR: Record<AppointmentStatus, Action[]> = {
  pending: ['confirm', 'decline'],
  confirmed: ['complete', 'noShow', 'cancel'],
  completed: [],
  declined: [],
  cancelled: [],
  no_show: [],
};

/** One hour: every bookable slot's length (appointmentService SLOT_MS). */
const SLOT_MS = 60 * 60 * 1000;

/** No-Show is possible only after the visit's slot has ended (the server checks it too). */
export function appointmentEnded(row: Pick<AppointmentRow, 'scheduledAt' | 'endsAt'>, now = Date.now()): boolean {
  const end = row.endsAt ? Date.parse(row.endsAt) : Date.parse(row.scheduledAt) + SLOT_MS;
  return end <= now;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const pick = <T extends string>(value: string | null, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback;

const pad = (n: number) => String(n).padStart(2, '0');

/** "YYYY-MM-DD" of a display-only clinic Date (lib/clinicTime). */
function ymd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "10:30AM" in the clinic's timezone (audit B2). */
function formatTime(value: string, tz: string): string {
  return clinicWallClock(value, tz).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', '');
}

function timeWindow(row: AppointmentRow, tz: string): string {
  const start = formatTime(row.scheduledAt, tz);
  return row.endsAt ? `${start} - ${formatTime(row.endsAt, tz)}` : start;
}

function whenText(row: AppointmentRow, tz: string): string {
  return `${clinicWallClock(row.scheduledAt, tz).toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })}, ${timeWindow(row, tz)}`;
}

/**
 * Appointments: the clinic's appointment queue from `GET /api/appointments`
 * (the same table patients book into), refreshed live on `appointment:update`.
 *
 * Opens on Today — the clinic's calendar day, which the SERVER resolves in
 * CLINIC_TIMEZONE (`date=today`), never the browser's zone. Day, status,
 * search, sort and page live in the URL (`day` absent = Today, `day=all`,
 * `day=YYYY-MM-DD`), so browser Back from a patient record restores them.
 * Decline and Cancel ask first; nothing changes on screen until the server
 * has accepted the change.
 */
export function Appointments({ startBooking = false }: { startBooking?: boolean } = {}) {
  const tz = useClinicTimeZone();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  // What this clinic role may do here (the server re-checks every change).
  const allowed: Record<Capability, boolean> = {
    'appointments.review': useCan('appointments.review'),
    'appointments.manage': useCan('appointments.manage'),
    'appointments.complete': useCan('appointments.complete'),
    'appointments.markNoShow': useCan('appointments.markNoShow'),
    'appointments.correctNoShow': useCan('appointments.correctNoShow'),
  } as Record<Capability, boolean>;
  const canBook = useCan('appointments.book');
  const canRegister = useCan('patients.register');
  const canScreen = useCan('screening.operate');
  // A Doctor / Specialist sees Confirmed appointments only (the server
  // enforces it); the page says so instead of offering other statuses.
  const confirmedOnly = !allowed['appointments.review'];

  const dayParam = params.get('day');
  const day: 'today' | 'all' | string = dayParam === 'all' || (dayParam && DATE_RE.test(dayParam)) ? dayParam : 'today';
  const status = pick<StatusKey>(params.get('status'), STATUS_KEYS, '');
  const sort = pick<SortKey>(params.get('sort'), ['date', 'name', 'code'], 'date');
  const q = params.get('q') ?? '';
  const page = Math.max(1, Math.floor(Number(params.get('page'))) || 1);
  // View Appointment (Patient Record card): the row to highlight.
  const highlightParam = params.get('appt');
  const highlightId = highlightParam && /^[1-9]\d{0,9}$/.test(highlightParam) ? Number(highlightParam) : null;
  // Opened from a Patient Record: kept for the whole visit (filter changes replace the URL and drop router state).
  const [patientReturn] = useState(() => patientRecordReturn(location.state));

  const [qInput, setQInput] = useState(q);
  const [data, setData] = useState<AppointmentListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: number; action: Action } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<{ row: AppointmentRow; action: Action } | null>(null);
  /** Success note for a status change that leaves no other trace on screen (No-Show). */
  const [done, setDone] = useState<string | null>(null);
  // Staff booking (M7a): the open dialog (with what to restore).
  // Opened as Book Appointment (/appointments/book, Secretary sidebar): the dialog starts open.
  const [booking, setBooking] = useState<BookingReturn | null>(startBooking && canBook ? {} : null);
  // Staff reschedule (M7b): the appointment being moved.
  const [rescheduling, setRescheduling] = useState<AppointmentRow | null>(null);
  // P8: an Admin / SuperAdmin correcting an erroneous No-Show (same dialog, correction mode).
  const [correcting, setCorrecting] = useState<AppointmentRow | null>(null);
  // The last booking or reschedule (success note, with "Show <day>" when outside the view).
  const [notice, setNotice] = useState<{ kind: 'booked' | 'rescheduled'; appointment: AppointmentRow; previous?: AppointmentRow } | null>(null);
  const booked = notice?.appointment ?? null;
  // Only the newest request may update the table (fast typing, quick filter changes, live refreshes).
  const latest = useRef(0);

  // The server's clinic day once known; until then the clinic zone's (never the browser's) date.
  const today = data?.clinicToday ?? ymd(clinicToday(tz));

  /** Merges changes into the URL (empty values dropped); filter changes go back to page 1. */
  const update = useCallback(
    (changes: Record<string, string | number | null>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, value] of Object.entries(changes)) {
            if (value === null || value === '' || (key === 'page' && value === 1)) next.delete(key);
            else next.set(key, String(value));
          }
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  // Typing: debounce, trim, and reset to page 1.
  useEffect(() => {
    const trimmed = qInput.trim();
    if (trimmed === q) return;
    const timer = setTimeout(() => update({ q: trimmed || null, page: null }), 250);
    return () => clearTimeout(timer);
  }, [qInput, q, update]);

  // Clear filters (or Back/Forward) can change q from outside the input.
  useEffect(() => {
    setQInput((current) => (current.trim() === q ? current : q));
  }, [q]);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort });
      if (day !== 'all') qs.set('date', day);
      if (status) qs.set('status', status);
      if (q) qs.set('q', q);
      const res = await get<AppointmentListResponse>(`/api/appointments?${qs}`);
      if (id === latest.current) setData(res);
    } catch (err) {
      if (id === latest.current) setError(err instanceof ApiError ? err.message : 'Unable to load appointments');
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, [day, status, q, sort, page]);

  useEffect(() => {
    void load();
  }, [load]);

  // New bookings and changes from either portal appear without a reload.
  useEffect(() => subscribeAppointmentUpdates(() => void load()), [load]);

  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // A page past the end (rows changed meanwhile): go to the last page.
  useEffect(() => {
    if (data && total > 0 && page > totalPages) update({ page: totalPages });
  }, [data, total, page, totalPages, update]);

  /** Sends the status change; the table only changes after the server accepts it. */
  const run = async (row: AppointmentRow, action: Action, reason?: string): Promise<boolean> => {
    setBusy({ id: row.id, action });
    setActionError(null);
    setDone(null);
    try {
      await patch(`/api/appointments/${row.id}`, { status: ACTIONS[action].to, ...(action === 'noShow' && reason ? { reason } : {}) });
      await load();
      if (action === 'noShow') setDone(`${row.patientName}'s appointment was marked No-Show.`);
      return true;
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Unable to update the appointment. Try again.');
      void load(); // show the current state if someone else changed it first
      return false;
    } finally {
      setBusy(null);
    }
  };

  const onAction = (row: AppointmentRow, action: Action) => {
    if (ACTIONS[action].danger) {
      setActionError(null);
      setConfirming({ row, action });
    } else {
      void run(row, action);
    }
  };

  // Back from "Register New Patient" in the booking dialog: reopen it (with the
  // new patient selected when registration finished), then drop the state so a
  // reload or Back doesn't reopen it again.
  useEffect(() => {
    const state = location.state as { book?: BookingReturn; booked?: AppointmentRow } | null;
    if (state?.book) setBooking(state.book);
    // Booked from /appointments/book: the list shows the success note.
    else if (state?.booked) setNotice({ kind: 'booked', appointment: state.booked });
    else return;
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [location.state, location.pathname, location.search, navigate]);

  /** Leaving the Book Appointment entry: back to the list (with the note when booked). */
  const closeBooking = (appointment?: AppointmentRow) => {
    setBooking(null);
    if (startBooking) navigate('/appointments', { replace: true, state: appointment ? { booked: appointment } : null });
  };

  /** The booked appointment's clinic day ("YYYY-MM-DD"). */
  const bookedDay = booked ? ymd(clinicWallClock(booked.scheduledAt, tz)) : null;
  const bookedHidden =
    booked !== null &&
    ((day !== 'all' && (day === 'today' ? today : day) !== bookedDay) ||
      (status !== '' && status !== booked.status) ||
      (q !== '' && !`${booked.patientName} ${booked.patientCode ?? ''}`.toLowerCase().includes(q.toLowerCase())));

  const filtered = day !== 'today' || Boolean(status || q);
  const clearFilters = () => {
    setQInput('');
    update({ day: null, status: null, q: null, page: null });
  };

  const viewTitle = day === 'all' ? 'All appointments' : day === 'today' || day === today ? `Today · ${longDay(today)}` : longDay(day);
  const rows = data?.appointments ?? [];

  return (
    <div className="hw-page">
      {patientReturn && (
        <Link to={patientReturn.to} state={patientReturn.state} className="more" style={{ alignSelf: 'flex-start' }}>
          ← Back to patient record
        </Link>
      )}
      <PageHead
        title={confirmedOnly ? 'Confirmed Appointments' : 'Appointments'}
        sub={
          confirmedOnly
            ? 'Confirmed visits only. Start a visit’s screening, open the session, or mark the visit completed once its screening is finished.'
            : canScreen
              ? "Today's queue and every booking. Confirm requests, start a confirmed visit's screening, mark visits completed, or open the patient record."
              : "Today's queue and every booking. Review online requests, book walk-ins, confirm, reschedule or cancel, or open the patient record."
        }
        action={
          <>
            <Link to="/patients" className="btn2">
              <IcSearch />
              Find Existing Patient
            </Link>
            {canRegister && (
              <Link to="/patients/new" className="btn2">
                <IcPlus />
                Register New Patient
              </Link>
            )}
            {canBook && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setNotice(null);
                  setBooking({});
                }}
              >
                <IcCalendar />
                Book Appointment
              </button>
            )}
          </>
        }
      />

      <Panel labelledBy="appointments-h">
        <SearchSortBar
          id="appointment-search"
          value={qInput}
          onChange={setQInput}
          placeholder="Search by patient name or Patient ID"
          sort={sort}
          onSort={(key) => update({ sort: key === 'date' ? null : key, page: null })}
          options={SORT_OPTIONS}
        >
          <div className="chips" role="group" aria-label="Appointment day">
            <button
              type="button"
              aria-pressed={day === 'today' || day === today}
              onClick={() => update({ day: null, page: null })}
              className={day === 'today' || day === today ? 'fchip on' : 'fchip'}
            >
              Today
            </button>
            <button
              type="button"
              aria-pressed={day === 'all' && status === ''}
              onClick={() => update({ day: 'all', page: null })}
              className={day === 'all' && status === '' ? 'fchip on' : 'fchip'}
            >
              All appointments
            </button>
            {!confirmedOnly && (
              <button
                type="button"
                aria-pressed={day === 'all' && status === 'pending'}
                onClick={() => update({ day: 'all', status: 'pending', page: null })}
                className={day === 'all' && status === 'pending' ? 'fchip on' : 'fchip'}
              >
                Pending requests
              </button>
            )}
          </div>
          <label className="sr-only" htmlFor="appointment-date">
            Date
          </label>
          <input
            id="appointment-date"
            type="date"
            className="inp"
            style={{ width: 'auto', minHeight: 44 }}
            value={day === 'all' ? '' : day === 'today' ? today : day}
            onChange={(e) => {
              const v = e.target.value;
              update({ day: !v ? 'all' : v === today ? null : v, page: null });
            }}
          />
          {!confirmedOnly && (
            <>
              <label className="sr-only" htmlFor="appointment-status">
                Status
              </label>
              <select
                id="appointment-status"
                className="inp"
                style={{ width: 'auto', minHeight: 44 }}
                value={status}
                onChange={(e) => update({ status: e.target.value || null, page: null })}
              >
                <option value="">All statuses</option>
                {STATUS_KEYS.filter(Boolean).map((s) => (
                  <option key={s} value={s}>
                    {STATUS_STYLE[s as AppointmentStatus].label}
                  </option>
                ))}
              </select>
            </>
          )}
          {filtered && (
            <button type="button" className="btn2 sm" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </SearchSortBar>

        <PanelHeader id="appointments-h" title={viewTitle} />

        {error && (
          <div style={{ marginBottom: 16 }}>
            <Note role="alert">
              {error}{' '}
              <button type="button" className="btn2 sm" onClick={() => void load()} style={{ marginLeft: 8 }}>
                Retry
              </button>
            </Note>
          </div>
        )}
        {booked && (
          <div style={{ marginBottom: 16 }}>
            <Note tone="blue" role="status">
              <b>{notice?.kind === 'rescheduled' ? 'Appointment rescheduled.' : 'Appointment booked.'}</b> {booked.patientName}
              {booked.patientCode ? ` (${booked.patientCode})` : ''} ·{' '}
              {notice?.previous && (
                <>
                  moved from {whenText(notice.previous, tz)} to{' '}
                </>
              )}
              {longDay(bookedDay!)} · {slotLabel(booked.scheduledAt, booked.endsAt, tz)} · {STATUS_STYLE[booked.status].label}.
              {bookedHidden && (
                <>
                  {' '}
                  It isn't in the current view.{' '}
                  <button
                    type="button"
                    className="btn2 sm"
                    style={{ marginLeft: 8 }}
                    onClick={() => {
                      setQInput('');
                      update({ day: bookedDay === today ? null : bookedDay, status: null, q: null, page: null });
                    }}
                  >
                    Show {bookedDay === today ? 'today' : longDay(bookedDay!)}
                  </button>
                </>
              )}
            </Note>
          </div>
        )}
        {actionError && !confirming && (
          <div style={{ marginBottom: 16 }}>
            <Note role="alert">{actionError}</Note>
          </div>
        )}
        {done && !confirming && (
          <div style={{ marginBottom: 16 }}>
            <Note tone="blue" role="status">
              {done}
            </Note>
          </div>
        )}
        <span id="noshow-later" hidden>
          No-Show can be recorded only after the appointment time has ended.
        </span>

        <p className="sr-only" role="status" aria-live="polite">
          {loading ? 'Loading appointments' : `${total} ${total === 1 ? 'appointment' : 'appointments'}`}
        </p>

        <div className="tw" tabIndex={0} role="region" aria-label="Appointments table (scrollable)" aria-busy={loading || undefined}>
          <table className="rtbl" style={{ minWidth: 760 }}>
            <thead>
              <tr>
                <th scope="col">Patient</th>
                <th scope="col">Patient ID</th>
                <th scope="col">Date</th>
                <th scope="col">Time</th>
                <th scope="col">Status</th>
                <th scope="col" className="end">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {loading && !data && !error && (
                <tr>
                  <td colSpan={6}>
                    <EmptyState title="Loading appointments…" />
                  </td>
                </tr>
              )}
              {data && rows.length === 0 && (
                <tr>
                  <td colSpan={6}>
                    {filtered ? (
                      <EmptyState
                        title="No appointments match these filters"
                        hint={
                          <button type="button" className="btn2 sm" onClick={clearFilters} style={{ marginTop: 8 }}>
                            Clear filters
                          </button>
                        }
                      />
                    ) : (
                      <EmptyState title="No appointments today" hint="Bookings for today appear here as they come in." />
                    )}
                  </td>
                </tr>
              )}
              {rows.map((r) => {
                const rowBusy = busy?.id === r.id;
                const highlighted = r.id === highlightId;
                return (
                  <tr
                    key={r.id}
                    aria-current={highlighted ? 'true' : undefined}
                    style={highlighted ? { background: '#EEF4FC', boxShadow: 'inset 4px 0 0 #123A6B' } : undefined}
                  >
                    <td>
                      <div className="cell2">
                        <Avatar name={r.patientName} />
                        <span className="t1" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {r.patientName}
                        </span>
                      </div>
                    </td>
                    <td className="mono">{r.patientCode ?? '—'}</td>
                    <td className="num">{clinicWallClock(r.scheduledAt, tz).toLocaleDateString('en-US')}</td>
                    <td className="num t2">{timeWindow(r, tz)}</td>
                    <td>
                      <span className={`bd ${STATUS_STYLE[r.status].tone}`}>{STATUS_STYLE[r.status].label}</span>
                      {r.screening && (
                        <span className="t2" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                          {linkedScreeningLabel(r.screening.status)}
                        </span>
                      )}
                    </td>
                    <td className="end">
                      <div className="acts" style={{ gap: 8, flexWrap: 'wrap' }}>
                        {canScreen && canStartScreening(r) && (
                          <Link
                            to={startScreeningPath(r)}
                            state={{ from: `${location.pathname}${location.search}` }}
                            className="btn sm"
                            aria-label={`Start screening for ${r.patientName}'s appointment`}
                          >
                            Start Screening
                          </Link>
                        )}
                        {r.screening && (
                          <Link
                            to={`/screenings/${r.screening.id}`}
                            state={{ from: `${location.pathname}${location.search}` }}
                            className="btn2 sm"
                            aria-label={`Open screening for ${r.patientName}'s appointment`}
                          >
                            Open Screening
                          </Link>
                        )}
                        {ACTIONS_FOR[r.status].filter((a) => allowed[ACTIONS[a].needs]).map((a) => (
                          <button
                            key={a}
                            type="button"
                            aria-label={`${ACTIONS[a].label} appointment for ${r.patientName}`}
                            disabled={rowBusy || (a === 'noShow' && !appointmentEnded(r))}
                            title={a === 'noShow' && !appointmentEnded(r) ? 'Available after the appointment time has ended' : undefined}
                            aria-describedby={a === 'noShow' && !appointmentEnded(r) ? 'noshow-later' : undefined}
                            onClick={() => onAction(r, a)}
                            className={ACTIONS[a].danger ? 'btn2 sm danger' : 'btn3 sm'}
                          >
                            {rowBusy && busy?.action === a && !ACTIONS[a].danger ? ACTIONS[a].busy : ACTIONS[a].label}
                          </button>
                        ))}
                        {allowed['appointments.manage'] && RESCHEDULABLE.includes(r.status) && (
                          <button
                            type="button"
                            className="btn2 sm"
                            aria-label={`Reschedule appointment for ${r.patientName}`}
                            disabled={rowBusy}
                            onClick={() => {
                              setActionError(null);
                              setNotice(null);
                              setRescheduling(r);
                            }}
                          >
                            Reschedule
                          </button>
                        )}
                        {allowed['appointments.correctNoShow'] && r.status === 'no_show' && (
                          <button
                            type="button"
                            className="btn2 sm"
                            aria-label={`Correct No-Show for ${r.patientName}`}
                            disabled={rowBusy}
                            onClick={() => {
                              setActionError(null);
                              setNotice(null);
                              setDone(null);
                              setCorrecting(r);
                            }}
                          >
                            Correct No-Show
                          </button>
                        )}
                        <Link
                          to={`/patients/${r.patientId}`}
                          className="btn2 sm"
                          aria-label={`Open record for ${r.patientName}`}
                        >
                          Open record
                        </Link>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <Pagination
          page={Math.min(page, totalPages)}
          totalPages={totalPages}
          total={total}
          pageSize={PAGE_SIZE}
          noun="appointments"
          onPage={(n) => update({ page: n })}
        />
      </Panel>

      {booking && (
        <BookAppointmentDialog
          tz={tz}
          today={today}
          initial={booking}
          onClose={() => closeBooking()}
          onBooked={(appointment) => {
            if (startBooking) return closeBooking(appointment);
            setBooking(null);
            setNotice({ kind: 'booked', appointment });
            void load(); // the server's filters decide whether it belongs in this view
          }}
        />
      )}

      {rescheduling && (
        <RescheduleAppointmentDialog
          appointment={rescheduling}
          tz={tz}
          today={today}
          onClose={(changed) => {
            setRescheduling(null);
            if (changed) void load(); // show the current state after a refusal
          }}
          onRescheduled={(appointment, previous) => {
            setRescheduling(null);
            setNotice({ kind: 'rescheduled', appointment, previous });
            void load(); // filters stay as they are; the note offers its new day if it left this view
          }}
        />
      )}

      {correcting && (
        <RescheduleAppointmentDialog
          correction
          appointment={correcting}
          tz={tz}
          today={today}
          onClose={(changed) => {
            setCorrecting(null);
            if (changed) void load();
          }}
          onRescheduled={(appointment) => {
            setCorrecting(null);
            setDone(
              `${appointment.patientName}'s No-Show was corrected: Confirmed for ${longDay(clinicDay(appointment.scheduledAt, tz))} · ${slotLabel(appointment.scheduledAt, appointment.endsAt, tz)}.`,
            );
            void load();
          }}
        />
      )}

      {confirming && (
        <ConfirmActionModal
          row={confirming.row}
          action={confirming.action}
          tz={tz}
          busy={busy !== null}
          error={actionError}
          onClose={() => {
            if (busy) return;
            setConfirming(null);
            setActionError(null);
          }}
          onConfirm={async (reason) => {
            if (await run(confirming.row, confirming.action, reason)) setConfirming(null);
          }}
        />
      )}
    </div>
  );
}

/** Asks before Decline / Cancel / No-Show: names the action, the patient and the slot. */
export function ConfirmActionModal({
  row,
  action,
  tz,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  row: AppointmentRow;
  action: Action;
  tz: string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  /** `reason`: No-Show only, optional, kept in the activity log. */
  onConfirm: (reason?: string) => void;
}) {
  const [reason, setReason] = useState('');
  const noShow = action === 'noShow';
  const verb = action === 'decline' ? 'Decline' : noShow ? 'Mark as No-Show' : 'Cancel';
  const status = action === 'decline' ? 'Declined' : noShow ? 'No-Show' : 'Cancelled';
  const busyLabel = action === 'decline' ? 'Declining…' : noShow ? 'Saving…' : 'Cancelling…';
  return (
    <Modal title={noShow ? 'Mark this appointment as No-Show?' : `${verb} this appointment?`} icon={<IcBan />} onClose={onClose}>
      <dl className="kvg" style={{ margin: 0 }}>
        <div>
          <dt>Patient</dt>
          <dd>
            {row.patientName}
            {row.patientCode ? ` (${row.patientCode})` : ''}
          </dd>
        </div>
        <div>
          <dt>Appointment</dt>
          <dd>{whenText(row, tz)}</dd>
        </div>
      </dl>
      <p style={{ margin: 0, color: '#2C4A75' }}>
        {action === 'decline'
          ? 'The booking request is turned down and the time becomes free for others.'
          : noShow
            ? 'Use this only when the patient did not come to this confirmed visit. No new appointment is booked.'
            : 'The confirmed visit is called off and the time becomes free for others.'}{' '}
        The patient sees it as {status} in the patient portal. This can't be undone.
      </p>
      {noShow && (
        <div className="fld">
          <label htmlFor="noshow-reason">Note for the activity log (optional)</label>
          <input
            id="noshow-reason"
            className="inp"
            maxLength={300}
            value={reason}
            disabled={busy}
            placeholder="e.g. Did not arrive; phone unanswered"
            onChange={(e) => setReason(e.target.value)}
          />
          <span className="t2" style={{ fontSize: 13 }}>
            Not shown to the patient. Do not include clinical details.
          </span>
        </div>
      )}
      {error && <Note role="alert">{error}</Note>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
        <button className="btn2" type="button" onClick={onClose} disabled={busy}>
          Keep appointment
        </button>
        <button className="btn-danger" type="button" onClick={() => onConfirm(noShow ? reason.trim() || undefined : undefined)} disabled={busy}>
          {busy ? busyLabel : noShow ? 'Mark as No-Show' : `${verb} appointment`}
        </button>
      </div>
    </Modal>
  );
}
