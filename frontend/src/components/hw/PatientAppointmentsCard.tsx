import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { IcCalendar } from '../admin/icons';
import { Note, Panel, PanelHeader } from '../admin/ui';
import { EmptyState } from './ui';
import { ApiError, get } from '../../lib/api';
import { subscribeAppointmentUpdates } from '../../lib/liveUpdates';
import type { AppointmentListResponse, AppointmentRow } from '../../lib/types';
import { clinicWallClock } from '../../lib/clinicTime';
import {
  APPOINTMENT_STATUS_STYLE,
  appointmentDay,
  canStartScreening,
  linkedScreeningLabel,
  patientRecordState,
  startScreeningPath,
  viewAppointmentPath,
} from '../../lib/appointmentScreening';
import { slotLabel } from './SlotPicker';

/** Rows per list; "Show more" loads the next batch. */
export const APPOINTMENTS_CARD_PAGE = 5;

type Side = 'upcoming' | 'past';

interface ListState {
  rows: AppointmentRow[];
  total: number;
  clinicToday: string | null;
}

/**
 * Patient Record → Appointments: this patient's appointments from the
 * existing GET /api/appointments (`patientId` + `when`, filtered and paged on
 * the server). Upcoming = today and later in CLINIC_TIMEZONE (soonest first);
 * Previous = earlier days (latest first).
 *
 * Appointment status and the linked screening's state are shown separately —
 * one never implies the other. Actions reuse the Appointments flow:
 *  - Start Screening → New Screening with the appointment (same rule as the
 *    Appointments page: Confirmed and no live screening; the server re-checks,
 *    and New Screening offers "Open Existing Screening" for an unfinished one);
 *  - Open Screening → the linked screening;
 *  - View Appointment → the Appointments page on that day, row highlighted.
 * Every link carries the record (and its Patient List return) in router state.
 *
 * Live: `appointment:update` for this patient re-fetches (booked, confirmed,
 * rescheduled, cancelled, completed, and its linked screening's start /
 * finish / cancel / release). `onScreeningChange` lets the record refresh its
 * Session History from the same single subscription.
 */
export function PatientAppointmentsCard({
  patientId,
  listFrom,
  tz,
  canScreen,
  onScreeningChange,
}: {
  /** The patient's UUID. */
  patientId: string;
  /** The Patient List path the record was opened from (restored on the way back). */
  listFrom: string;
  tz: string;
  canScreen: boolean;
  onScreeningChange?: () => void;
}) {
  const [side, setSide] = useState<Side>('upcoming');
  const [limits, setLimits] = useState<Record<Side, number>>({ upcoming: APPOINTMENTS_CARD_PAGE, past: APPOINTMENTS_CARD_PAGE });
  const [lists, setLists] = useState<Record<Side, ListState | null>>({ upcoming: null, past: null });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);
  // First answer only: open on Previous when nothing is upcoming.
  const sideChosen = useRef(false);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    const fetchSide = (when: Side) =>
      get<AppointmentListResponse>(
        `/api/appointments?${new URLSearchParams({
          patientId,
          when,
          page: '1',
          pageSize: String(Math.min(100, limits[when])),
        })}`,
      );
    try {
      const [upcoming, past] = await Promise.all([fetchSide('upcoming'), fetchSide('past')]);
      if (id !== latest.current) return;
      const toState = (r: AppointmentListResponse): ListState => ({
        rows: r.appointments,
        total: r.total,
        clinicToday: r.clinicToday ?? null,
      });
      setLists({ upcoming: toState(upcoming), past: toState(past) });
      if (!sideChosen.current) {
        sideChosen.current = true;
        if (upcoming.total === 0 && past.total > 0) setSide('past');
      }
    } catch (err) {
      if (id === latest.current) setError(err instanceof ApiError ? err.message : 'Unable to load appointments');
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, [patientId, limits]);

  useEffect(() => {
    void load();
  }, [load]);

  // One subscription: this patient's appointment changes (null = reconnected → re-sync).
  const onScreeningChangeRef = useRef(onScreeningChange);
  onScreeningChangeRef.current = onScreeningChange;
  useEffect(
    () =>
      subscribeAppointmentUpdates((update) => {
        if (update && update.patientId !== patientId) return;
        void load();
        if (!update || update.action === 'screening') onScreeningChangeRef.current?.();
      }),
    [load, patientId],
  );

  const current = lists[side];
  const rows = current?.rows ?? [];
  const today = current?.clinicToday ?? null;
  const linkState = patientRecordState(patientId, listFrom);

  return (
    <Panel labelledBy="pa-h">
      <PanelHeader id="pa-h" icon={<IcCalendar />} title="Appointments">
        <div className="seg" role="group" aria-label="Which appointments">
          {(['upcoming', 'past'] as const).map((s) => (
            <button key={s} type="button" aria-pressed={side === s} onClick={() => setSide(s)}>
              {s === 'upcoming' ? 'Upcoming' : 'Previous'}
              {lists[s] ? ` (${lists[s]!.total})` : ''}
            </button>
          ))}
        </div>
      </PanelHeader>

      <p className="sr-only" role="status" aria-live="polite">
        {loading ? 'Loading appointments' : current ? `${current.total} ${side === 'upcoming' ? 'upcoming' : 'previous'} appointments` : ''}
      </p>

      {error && (
        <div style={{ marginBottom: 12 }}>
          <Note role="alert">
            {error}{' '}
            <button type="button" className="btn2 sm" onClick={() => void load()} style={{ marginLeft: 8 }}>
              Retry
            </button>
          </Note>
        </div>
      )}

      <div className="stack tight" aria-busy={loading || undefined}>
        {!current && loading && <EmptyState title="Loading appointments…" />}
        {current && rows.length === 0 && (
          <EmptyState
            title={side === 'upcoming' ? 'No upcoming appointments.' : 'No previous appointments.'}
            hint={
              side === 'upcoming' ? (
                <>
                  Book visits on the{' '}
                  <Link to="/appointments" state={linkState}>
                    Appointments
                  </Link>{' '}
                  page. Walk-in screenings don&apos;t need one.
                </>
              ) : undefined
            }
          />
        )}
        {rows.map((r) => {
          const status = APPOINTMENT_STATUS_STYLE[r.status];
          const day = appointmentDay(r.scheduledAt, tz);
          const dayText =
            today && day === today
              ? 'Today'
              : clinicWallClock(r.scheduledAt, tz).toLocaleDateString('en-US', {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                });
          const when = `${dayText} · ${slotLabel(r.scheduledAt, r.endsAt, tz)}`;
          return (
            <div key={r.id} className="lrow" style={{ flexWrap: 'wrap' }} data-testid={`patient-appointment-${r.id}`}>
              <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <span className="t1 tabular-nums">{when}</span>
                <span className="acts-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <span className={`bd ${status.tone}`}>
                    <span className="sr-only">Appointment </span>
                    {status.label}
                  </span>
                  <span className="t2" style={{ fontSize: 12 }}>
                    {r.screening ? linkedScreeningLabel(r.screening.status) : 'No screening linked'}
                  </span>
                </span>
              </span>
              <span className="acts-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {canScreen && canStartScreening(r) && (
                  <Link
                    to={startScreeningPath(r)}
                    state={linkState}
                    className="btn sm"
                    aria-label={`Start screening for the appointment on ${when}`}
                  >
                    Start Screening
                  </Link>
                )}
                {r.screening && (
                  <Link
                    to={`/screenings/${r.screening.id}`}
                    state={linkState}
                    className="btn2 sm"
                    aria-label={`Open screening for the appointment on ${when}`}
                  >
                    Open Screening
                  </Link>
                )}
                <Link
                  to={viewAppointmentPath(r, tz)}
                  state={linkState}
                  className="btn2 sm"
                  aria-label={`View appointment on ${when}`}
                >
                  View Appointment
                </Link>
              </span>
            </div>
          );
        })}
        {current && rows.length < current.total && limits[side] < 100 && (
          <button
            type="button"
            className="btn2 sm"
            style={{ alignSelf: 'flex-start' }}
            disabled={loading}
            onClick={() => setLimits((l) => ({ ...l, [side]: l[side] + APPOINTMENTS_CARD_PAGE }))}
          >
            {loading ? 'Loading…' : `Show more (${current.total - rows.length} more)`}
          </button>
        )}
      </div>
    </Panel>
  );
}
