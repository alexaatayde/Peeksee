import { useState } from 'react';
import { Link } from 'react-router-dom';
import { IcCalendar, IcChevronRight, IcClock, IcPlus, IcUsers } from '../components/admin/icons';
import { Kpi, Note, Panel, PanelHeader } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead } from '../components/hw/ui';
import {
  AppointmentBadge,
  appointmentTime,
  appointmentWhen,
  DashboardError,
  greeting,
  registeredOn,
} from '../components/hw/DashboardParts';
import { ConfirmActionModal } from './Appointments';
import { ApiError, patch } from '../lib/api';
import { useClinicTimeZone } from '../lib/clinicTime';
import { useCan } from '../lib/useCan';
import { useDashboardSummary } from '../lib/useDashboardSummary';
import type { AppointmentRow } from '../lib/types';
import { useAuth } from '../stores/auth';

/**
 * Secretary dashboard (P4): the front desk's day. Pending online requests
 * come first, with Confirm and Decline (the server re-checks the clinic role
 * and the P3 lifecycle on each). Data comes only from
 * GET /api/dashboard/summary's front-desk section, which carries no screening
 * ids, findings, clinical statuses, images or report information.
 */
export function SecretaryDashboard() {
  const tz = useClinicTimeZone();
  const firstName = useAuth((s) => s.user?.fullName.split(/\s+/)[0] ?? '');
  const canReview = useCan('appointments.review');
  const { data, error, loading, reload } = useDashboardSummary();
  const desk = data?.frontDesk;
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [declining, setDeclining] = useState<AppointmentRow | null>(null);

  /** Sends the change; the queue only changes after the server accepts it. */
  const decide = async (row: AppointmentRow, to: 'confirmed' | 'declined'): Promise<boolean> => {
    setBusyId(row.id);
    setActionError(null);
    setDone(null);
    try {
      await patch(`/api/appointments/${row.id}`, { status: to });
      setDone(`${row.patientName}'s appointment ${to === 'confirmed' ? 'is confirmed' : 'was declined'}.`);
      return true;
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Unable to update the appointment. Try again.');
      return false;
    } finally {
      setBusyId(null);
      void reload(); // show the current state, also after a refusal
    }
  };

  const fmt = (n: number | undefined) => (n === undefined ? '—' : n.toLocaleString());

  return (
    <div className="hw-page">
      <PageHead
        title={firstName ? `${greeting()}, ${firstName}` : 'Dashboard'}
        sub="Front desk: appointment requests, today's bookings and new registrations."
        action={
          <>
            <Link className="btn2" to="/patients/new">
              <IcPlus />
              Register patient
            </Link>
            <Link className="btn" to="/appointments/book">
              <IcCalendar />
              Book appointment
            </Link>
          </>
        }
      />

      {error && <DashboardError message={error} onRetry={() => void reload()} />}
      <p className="sr-only" role="status" aria-live="polite">
        {loading && !data ? 'Loading dashboard' : ''}
      </p>

      <div className="kpis">
        <Kpi label="Today's appointments" value={fmt(desk?.counts.today)} sub="All statuses, clinic day" />
        <Kpi label="Pending requests" value={fmt(desk?.counts.pendingRequests)} sub="Awaiting confirmation" />
        <Kpi label="Confirmed upcoming" value={fmt(desk?.counts.confirmedUpcoming)} sub="From today on" />
        <Kpi label="Registered (7 days)" value={fmt(desk?.counts.registeredThisWeek)} sub="New patient records" />
      </div>

      <Panel labelledBy="pending-h">
        <PanelHeader id="pending-h" icon={<IcClock />} orange title="Pending Appointment Requests">
          <Link to="/appointments?day=all&status=pending" className="more">
            All requests
            <IcChevronRight />
          </Link>
        </PanelHeader>
        {done && (
          <div style={{ marginBottom: 12 }}>
            <Note tone="blue" role="status">
              {done}
            </Note>
          </div>
        )}
        {actionError && !declining && (
          <div style={{ marginBottom: 12 }}>
            <Note role="alert">{actionError}</Note>
          </div>
        )}
        {!desk ? (
          <EmptyState title={loading ? 'Loading requests…' : 'Requests are unavailable right now.'} role="status" />
        ) : desk.pendingRequests.length === 0 ? (
          <EmptyState title="No pending requests" hint="Online booking requests appear here for confirmation." />
        ) : (
          <div className="tw" tabIndex={0} role="region" aria-label="Pending appointment requests (scrollable)">
            <table className="rtbl" style={{ minWidth: 620 }}>
              <thead>
                <tr>
                  <th scope="col">Patient</th>
                  <th scope="col">Patient ID</th>
                  <th scope="col">Requested slot</th>
                  <th scope="col" className="end">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                {desk.pendingRequests.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <div className="cell2">
                        <Avatar name={r.patientName} />
                        <span className="t1">{r.patientName}</span>
                      </div>
                    </td>
                    <td className="mono">{r.patientCode ?? '—'}</td>
                    <td className="num t2">{appointmentWhen(r, tz)}</td>
                    <td className="end">
                      <div className="acts" style={{ gap: 8, flexWrap: 'wrap' }}>
                        {canReview && (
                          <>
                            <button
                              type="button"
                              className="btn3 sm"
                              disabled={busyId === r.id}
                              aria-label={`Confirm appointment for ${r.patientName}`}
                              onClick={() => void decide(r, 'confirmed')}
                            >
                              {busyId === r.id ? 'Confirming…' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              className="btn2 sm danger"
                              disabled={busyId === r.id}
                              aria-label={`Decline appointment for ${r.patientName}`}
                              onClick={() => {
                                setActionError(null);
                                setDeclining(r);
                              }}
                            >
                              Decline
                            </button>
                          </>
                        )}
                        <Link to={`/patients/${r.patientId}`} className="btn2 sm" aria-label={`Open record for ${r.patientName}`}>
                          Open record
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {desk && desk.counts.pendingRequests > desk.pendingRequests.length && (
          <p className="t2" style={{ marginTop: 10 }}>
            Showing the {desk.pendingRequests.length} soonest of {desk.counts.pendingRequests} requests.
          </p>
        )}
      </Panel>

      <div className="hw-grid even">
        <Panel labelledBy="today-h">
          <PanelHeader id="today-h" icon={<IcCalendar />} title="Today's appointments">
            <Link to="/appointments" className="more">
              Today's queue
              <IcChevronRight />
            </Link>
          </PanelHeader>
          {!desk ? (
            <EmptyState title={loading ? 'Loading…' : '—'} />
          ) : desk.today.length === 0 ? (
            <EmptyState title="No appointments today" hint="Book a walk-in patient from Book appointment." />
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {desk.today.map((r) => (
                <li key={r.id} className="kv">
                  <span>
                    <b style={{ color: '#123A6B', fontWeight: 500 }}>{r.patientName}</b>
                    <span className="t2" style={{ display: 'block', fontSize: 13 }}>
                      {appointmentTime(r, tz)}
                    </span>
                  </span>
                  <span>
                    <AppointmentBadge status={r.status} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel labelledBy="upcoming-h">
          <PanelHeader id="upcoming-h" icon={<IcCalendar />} title="Upcoming confirmed">
            <Link to="/appointments?day=all&status=confirmed" className="more">
              All confirmed
              <IcChevronRight />
            </Link>
          </PanelHeader>
          {!desk ? (
            <EmptyState title={loading ? 'Loading…' : '—'} />
          ) : desk.upcomingConfirmed.length === 0 ? (
            <EmptyState title="No confirmed appointments ahead" />
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {desk.upcomingConfirmed.map((r) => (
                <li key={r.id} className="kv">
                  <span>
                    <b style={{ color: '#123A6B', fontWeight: 500 }}>{r.patientName}</b>
                    <span className="t2" style={{ display: 'block', fontSize: 13 }}>
                      {appointmentWhen(r, tz)}
                    </span>
                  </span>
                  <span className="mono t2">{r.patientCode ?? ''}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <Panel labelledBy="recent-h">
        <PanelHeader id="recent-h" icon={<IcUsers />} title="Recently registered patients">
          <Link to="/patients" className="more">
            Patient directory
            <IcChevronRight />
          </Link>
        </PanelHeader>
        {!desk ? (
          <EmptyState title={loading ? 'Loading…' : '—'} />
        ) : desk.recentPatients.length === 0 ? (
          <EmptyState title="No patients registered yet" hint="Register a patient to start their record." />
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {desk.recentPatients.map((p) => (
              <li key={p.id} className="kv">
                <span>
                  <Link to={`/patients/${p.id}`} style={{ color: '#123A6B', fontWeight: 500 }}>
                    {p.patientName}
                  </Link>
                  <span className="mono t2" style={{ marginLeft: 8 }}>
                    {p.patientCode ?? 'ID pending'}
                  </span>
                </span>
                <span className="t2">{registeredOn(p.createdAt, tz)}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {declining && (
        <ConfirmActionModal
          row={declining}
          action="decline"
          tz={tz}
          busy={busyId !== null}
          error={actionError}
          onClose={() => {
            if (busyId !== null) return;
            setDeclining(null);
            setActionError(null);
          }}
          onConfirm={async () => {
            if (await decide(declining, 'declined')) setDeclining(null);
          }}
        />
      )}
    </div>
  );
}
