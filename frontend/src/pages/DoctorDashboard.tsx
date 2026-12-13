import { Link, useLocation } from 'react-router-dom';
import { IcCalendar, IcChevronRight, IcEye, IcFile, IcPulse } from '../components/admin/icons';
import { Kpi, Note, Panel, PanelHeader } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead } from '../components/hw/ui';
import { appointmentTime, DashboardError, greeting } from '../components/hw/DashboardParts';
import { canStartScreening, linkedScreeningLabel, startScreeningPath } from '../lib/appointmentScreening';
import { useClinicTimeZone } from '../lib/clinicTime';
import { useCan } from '../lib/useCan';
import { useDashboardSummary } from '../lib/useDashboardSummary';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';
import { parseDbDate } from './Reports';

const SESSION_STATE: Record<string, string> = {
  in_progress: 'Capturing',
  captured: 'Captured, not analyzed',
  analyzed: 'Analyzed, not finished',
};

/**
 * Doctor / Specialist dashboard (P4): today's Confirmed patients first, each
 * with the way into the screening workflow, then open sessions and reports
 * awaiting review. Counts only: no accuracy statistics, and results from the
 * simulated AI mode are never presented as validated findings.
 */
export function DoctorDashboard() {
  const tz = useClinicTimeZone();
  const location = useLocation();
  const firstName = useAuth((s) => s.user?.fullName.split(/\s+/)[0] ?? '');
  const inferenceMode = useMeta((s) => s.modes?.inference);
  const canScreen = useCan('screening.operate');
  const { data, error, loading, reload } = useDashboardSummary();
  const clinic = data?.clinical;
  const fmt = (n: number | undefined) => (n === undefined ? '—' : n.toLocaleString());
  const from = { from: `${location.pathname}${location.search}` };

  return (
    <div className="hw-page">
      <PageHead
        title={firstName ? `${greeting()}, ${firstName}` : 'Dashboard'}
        sub="Today's confirmed patients and the screening sessions waiting on you."
        action={
          <>
            <Link className="btn2" to="/screenings">
              Screening sessions
            </Link>
            <Link className="btn" to="/appointments">
              <IcCalendar />
              Confirmed appointments
            </Link>
          </>
        }
      />

      {error && <DashboardError message={error} onRetry={() => void reload()} />}
      {inferenceMode === 'mock' && (
        <Note>
          AI is running in <b>simulated mode</b>. Results on this unit are not produced by the trained model, are labelled
          as simulated and are not validated findings.
        </Note>
      )}
      <p className="sr-only" role="status" aria-live="polite">
        {loading && !data ? 'Loading dashboard' : ''}
      </p>

      <div className="kpis">
        <Kpi label="Today's confirmed" value={fmt(clinic?.counts.todayConfirmed)} sub="Appointments, clinic day" />
        <Kpi label="Awaiting screening" value={fmt(clinic?.counts.awaitingScreening)} sub="Confirmed today, not started" />
        <Kpi label="Sessions in progress" value={fmt(clinic?.counts.sessionsOpen)} sub="Started, not finished" />
        <Kpi label="Reports awaiting review" value={fmt(clinic?.counts.awaitingReview)} sub={`${fmt(clinic?.counts.finishedToday)} finished today`} />
      </div>

      <Panel labelledBy="today-h">
        <PanelHeader id="today-h" icon={<IcPulse />} orange title="Today's Confirmed Patients">
          <Link to="/appointments" className="more">
            All confirmed
            <IcChevronRight />
          </Link>
        </PanelHeader>
        {!clinic ? (
          <EmptyState title={loading ? 'Loading today’s patients…' : 'Today’s patients are unavailable right now.'} role="status" />
        ) : clinic.todayConfirmed.length === 0 ? (
          <EmptyState title="No confirmed patients today" hint="Appointments the front desk confirms for today appear here." />
        ) : (
          <div className="tw" tabIndex={0} role="region" aria-label="Today's confirmed patients (scrollable)">
            <table className="rtbl" style={{ minWidth: 640 }}>
              <thead>
                <tr>
                  <th scope="col">Patient</th>
                  <th scope="col">Patient ID</th>
                  <th scope="col">Time</th>
                  <th scope="col">Screening</th>
                  <th scope="col" className="end">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody>
                {clinic.todayConfirmed.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <div className="cell2">
                        <Avatar name={r.patientName} />
                        <span className="t1">{r.patientName}</span>
                      </div>
                    </td>
                    <td className="mono">{r.patientCode ?? '—'}</td>
                    <td className="num t2">{appointmentTime(r, tz)}</td>
                    <td className="t2">{r.screening ? linkedScreeningLabel(r.screening.status) : 'Awaiting screening'}</td>
                    <td className="end">
                      <div className="acts" style={{ gap: 8, flexWrap: 'wrap' }}>
                        {canScreen && canStartScreening(r) && (
                          <Link
                            to={startScreeningPath(r)}
                            state={from}
                            className="btn sm"
                            aria-label={`Start screening for ${r.patientName}`}
                          >
                            Start Screening
                          </Link>
                        )}
                        {r.screening && (
                          <Link
                            to={`/screenings/${r.screening.id}`}
                            state={from}
                            className="btn2 sm"
                            aria-label={`Open screening for ${r.patientName}`}
                          >
                            Open Screening
                          </Link>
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
      </Panel>

      <div className="hw-grid even">
        <Panel labelledBy="open-h">
          <PanelHeader id="open-h" icon={<IcEye />} title="Sessions in progress">
            <Link to="/screenings?status=open" className="more">
              All sessions
              <IcChevronRight />
            </Link>
          </PanelHeader>
          {!clinic ? (
            <EmptyState title={loading ? 'Loading…' : '—'} />
          ) : clinic.openSessions.length === 0 ? (
            <EmptyState title="No sessions in progress" hint="Start one from a confirmed appointment or a patient record." />
          ) : (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {clinic.openSessions.map((s) => (
                <li key={s.id} className="kv">
                  <span>
                    <b style={{ color: '#123A6B', fontWeight: 500 }}>{s.patientName}</b>
                    <span className="t2" style={{ display: 'block', fontSize: 13 }}>
                      {SESSION_STATE[s.status] ?? 'In progress'} · started{' '}
                      {parseDbDate(s.startedAt ?? s.createdAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz })}
                    </span>
                  </span>
                  <span>
                    <Link to={`/screenings/${s.id}`} className="btn2 sm" aria-label={`Resume session for ${s.patientName}`}>
                      Resume
                    </Link>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel labelledBy="reports-h">
          <PanelHeader id="reports-h" icon={<IcFile />} title="Reports">
            <Link to="/reports" className="more">
              Patient reports
              <IcChevronRight />
            </Link>
          </PanelHeader>
          <div className="kv">
            <span>Awaiting review and release</span>
            <span className="tabular-nums">{fmt(clinic?.counts.awaitingReview)}</span>
          </div>
          <div className="kv">
            <span>Screenings finished today</span>
            <span className="tabular-nums">{fmt(clinic?.counts.finishedToday)}</span>
          </div>
          <p className="t2" style={{ marginTop: 10 }}>
            Results are preliminary screening output from a research prototype and need clinical review before release.
          </p>
        </Panel>
      </div>
    </div>
  );
}
