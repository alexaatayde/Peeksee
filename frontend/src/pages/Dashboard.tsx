import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { IcChevronRight, IcClock, IcEye, IcList, IcPlus, IcPulse } from '../components/admin/icons';
import { Kpi, Note, Panel, PanelHeader, ProgressBar } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead } from '../components/hw/ui';
import { ApiError, get } from '../lib/api';
import type { DashboardScreening, DashboardStats } from '../lib/types';
import { canAccessRoute } from '../lib/access';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';
import { clinicPortalOf } from '../lib/clinicNav';
import { DoctorDashboard } from './DoctorDashboard';
import { SecretaryDashboard } from './SecretaryDashboard';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Chart series colours: brand blue and brand orange. */
const MALE = '#2F6FD0';
const FEMALE = '#F5793B';

/** SQLite `datetime('now')` strings are UTC without a zone marker. */
function parseDbDate(value: string): Date {
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function greeting(now = new Date()): string {
  const h = now.getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

/** "+12% vs previous 7 days" (KPI sub line). */
function trendText({ current, previous }: { current: number; previous: number }): string {
  if (previous === 0 && current === 0) return 'No change vs previous 7 days';
  if (previous === 0) return 'New this week';
  const pct = Math.round(((current - previous) / previous) * 1000) / 10;
  return `${pct >= 0 ? '+' : ''}${pct}% vs previous 7 days`;
}

/* ------------------------------------------------------------- trend chart */

type ChartMode = 'monthly' | 'age';
type Series = { label: string; title: string; male: number; female: number }[];

/** Smooth path through points (Catmull-Rom → cubic Bézier). */
function smoothPath(points: [number, number][]): string {
  if (points.length === 0) return '';
  let d = `M ${points[0][0]} ${points[0][1]}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;
    // Clamp control points to the segment's own y-range so the curve never
    // overshoots (e.g. dipping below zero before a spike).
    const lo = Math.min(p1[1], p2[1]);
    const hi = Math.max(p1[1], p2[1]);
    const clamp = (y: number) => Math.min(hi, Math.max(lo, y));
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = clamp(p1[1] + (p2[1] - p0[1]) / 6);
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = clamp(p2[1] - (p3[1] - p1[1]) / 6);
    d += ` C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2[0]} ${p2[1]}`;
  }
  return d;
}

function TrendChart({ series, emptyNote }: { series: Series; emptyNote: string }) {
  const W = 500;
  const H = 150;
  const max = Math.max(1, ...series.flatMap((s) => [s.male, s.female]));
  const empty = series.every((s) => s.male === 0 && s.female === 0);
  const pts = (gender: 'male' | 'female'): [number, number][] =>
    series.map((s, i) => [(i / Math.max(1, series.length - 1)) * W, H - 10 - (s[gender] / max) * (H - 30)]);
  const male = smoothPath(pts('male'));
  const female = smoothPath(pts('female'));

  return (
    <div className="relative w-full h-56 flex flex-col justify-end">
      <div className="relative flex-1 min-h-0">
        <svg
          className="w-full h-full overflow-visible"
          preserveAspectRatio="none"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={series.map((s) => `${s.title}: ${s.male} male, ${s.female} female`).join('; ')}
        >
          <defs>
            <linearGradient id="maleGrad" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={MALE} stopOpacity="0.18" />
              <stop offset="100%" stopColor={MALE} stopOpacity="0" />
            </linearGradient>
            <linearGradient id="femaleGrad" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor={FEMALE} stopOpacity="0.16" />
              <stop offset="100%" stopColor={FEMALE} stopOpacity="0" />
            </linearGradient>
          </defs>
          {[25, 65, 105].map((y) => (
            <line key={y} stroke="#E6EEF9" strokeDasharray="3 3" strokeWidth="1" x1="0" x2={W} y1={y} y2={y} />
          ))}
          <path d={`${male} L ${W} ${H} L 0 ${H} Z`} fill="url(#maleGrad)" />
          <path d={male} fill="none" stroke={MALE} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
          <path d={`${female} L ${W} ${H} L 0 ${H} Z`} fill="url(#femaleGrad)" />
          <path d={female} fill="none" stroke={FEMALE} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
        </svg>
        {/* Hover targets: one column per point with the exact counts */}
        <div className="absolute inset-0 flex">
          {series.map((s) => (
            <div key={s.title} className="flex-1 hover:bg-[#2F6FD0]/[0.05] rounded transition-colors" title={`${s.title} — Male ${s.male}, Female ${s.female}`} />
          ))}
        </div>
        {empty && <p className="absolute inset-0 flex items-center justify-center text-sm text-pk-muted pointer-events-none">{emptyNote}</p>}
      </div>
      <div className="flex justify-between items-center text-xs text-pk-muted pt-3 px-1 border-t border-pk-tint tabular-nums">
        {series.map((s, i) => (
          // On narrow screens show every other label so they never collide
          <span key={s.title} className={i % 2 === 1 ? 'hidden sm:inline' : ''}>
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------- recent screenings */

function formatWhen(value: string): string {
  const d = parseDbDate(value);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (localDayKey(d) === localDayKey(new Date())) return time;
  return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}, ${time}`;
}

const STATUS_LABEL: Record<string, string> = {
  released: 'Released',
  in_progress: 'In Progress',
  captured: 'Pending',
  analyzed: 'Pending',
  pending_review: 'Review',
  cancelled: 'Cancelled',
};

function ScreeningsTable({ rows }: { rows: DashboardScreening[] | null }) {
  if (rows && rows.length === 0) {
    return <EmptyState title="No screenings recorded yet." hint="Start a session from a patient record." />;
  }
  return (
    <div className="tw">
      <table className="rtbl" style={{ minWidth: 520 }}>
        <thead>
          <tr>
            <th scope="col">Patient</th>
            <th scope="col">Patient ID</th>
            <th scope="col">Time</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {(rows ?? []).map((row) => (
            <tr key={row.id}>
              <td>
                <Link to={`/screenings/${row.id}`} className="cell2" style={{ textDecoration: 'none' }}>
                  <Avatar name={row.patientName} />
                  <span className="t1" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {row.patientName}
                  </span>
                </Link>
              </td>
              <td className="mono">{row.patientCode ?? '—'}</td>
              <td className="num t2">{formatWhen(row.createdAt)}</td>
              <td>
                <StatusBadge status={row.status} label={STATUS_LABEL[row.status] ?? 'Pending'} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ---------------------------------------------------------------- calendar */

/** The clinic's "today" from the server (audit M4), as a local calendar Date; the browser's date until loaded. */
function clinicTodayOf(clinicToday: string | undefined): Date {
  if (!clinicToday) return new Date();
  const [y, m, d] = clinicToday.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function CalendarPanel({ screeningDays, clinicToday }: { screeningDays: Record<string, number>; clinicToday?: string }) {
  const today = clinicTodayOf(clinicToday);
  const [cursor, setCursor] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const year = cursor.getFullYear();
  const month = cursor.getMonth();

  const cells = useMemo(() => {
    const first = new Date(year, month, 1);
    const start = new Date(year, month, 1 - first.getDay());
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const total = Math.ceil((first.getDay() + daysInMonth) / 7) * 7;
    return Array.from({ length: total }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  }, [year, month]);

  const monthPrefix = `${year}-${String(month + 1).padStart(2, '0')}-`;
  const monthEntries = Object.entries(screeningDays).filter(([day]) => day.startsWith(monthPrefix));
  const monthTotal = monthEntries.reduce((sum, [, n]) => sum + n, 0);
  const todayKey = localDayKey(today);
  const shift = (delta: number) => setCursor(new Date(year, month + delta, 1));

  return (
    <Panel labelledBy="cal-h">
      <div className="ph">
        <h2 className="pt" id="cal-h" aria-live="polite">
          {MONTH_LONG[month]} {year}
        </h2>
        <button onClick={() => shift(-1)} aria-label="Previous month" className="kb sm" type="button">
          <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M15 19l-7-7 7-7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
          </svg>
        </button>
        <button onClick={() => shift(1)} aria-label="Next month" className="kb sm" type="button">
          <IcChevronRight size={16} />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center text-xs text-pk-muted pb-2">
        {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1 text-center text-sm tabular-nums">
        {cells.map((d) => {
          const key = localDayKey(d);
          const inMonth = d.getMonth() === month;
          const count = inMonth ? screeningDays[key] ?? 0 : 0;
          const isToday = key === todayKey;
          const tone = count > 0 ? 'bg-pk-navy text-white font-medium' : !inMonth ? 'text-pk-disabled' : 'text-pk-ink';
          return (
            <span
              key={key}
              title={count > 0 ? `${count} screening${count === 1 ? '' : 's'}` : undefined}
              aria-current={isToday ? 'date' : undefined}
              className={`w-9 h-9 mx-auto rounded-full flex items-center justify-center ${tone} ${isToday ? 'ring-2 ring-pk-accent ring-offset-1' : ''}`}
            >
              {d.getDate()}
            </span>
          );
        })}
      </div>
      <p className="t2" style={{ marginTop: 14 }}>
        {monthEntries.length > 0
          ? `${monthEntries.length} screening day${monthEntries.length === 1 ? '' : 's'} · ${monthTotal} screening${monthTotal === 1 ? '' : 's'} in ${MONTH_SHORT[month]}`
          : `No screenings in ${MONTH_SHORT[month]} ${year}`}
      </p>
    </Panel>
  );
}

/* --------------------------------------------------------------- dashboard */

/** /dashboard: a Health Worker's portal dashboard by clinic role (P4);
 *  Admins keep the combined clinic dashboard. */
export function Dashboard() {
  const portal = useAuth((s) => clinicPortalOf(s.user?.role, s.user?.subrole));
  if (portal === 'secretary') return <SecretaryDashboard />;
  if (portal === 'doctor') return <DoctorDashboard />;
  return <ClinicDashboard />;
}

/** Combined clinic dashboard (Admin) with real counts from GET /api/dashboard/stats. */
function ClinicDashboard() {
  const user = useAuth((s) => s.user);
  const role = user?.role;
  const inferenceMode = useMeta((s) => s.modes?.inference);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<ChartMode>('monthly');
  const canSeeLogs = canAccessRoute(role, '/activity-logs');

  useEffect(() => {
    get<DashboardStats>('/api/dashboard/stats')
      .then(setStats)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Unable to load dashboard data'));
  }, []);

  const series: Series = useMemo(() => {
    if (mode === 'age') {
      return (stats?.ageDistribution ?? []).map((b) => ({ label: b.label, title: `Age ${b.label}`, male: b.male, female: b.female }));
    }
    // Last 12 months ending with the clinic's current month, zero-filled.
    const now = clinicTodayOf(stats?.clinicToday);
    return Array.from({ length: 12 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - 11 + i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const row = stats?.monthly[key] ?? { male: 0, female: 0 };
      return { label: MONTH_SHORT[d.getMonth()], title: `${MONTH_SHORT[d.getMonth()]} ${d.getFullYear()}`, ...row };
    });
  }, [stats, mode]);

  const today = stats?.screeningsToday ?? 0;
  const donePercent = stats && today > 0 ? Math.min(100, Math.round(((stats.completedToday ?? 0) / today) * 100)) : 0;
  const fmt = (n: number | undefined) => (n === undefined ? '—' : n.toLocaleString());
  const firstName = user?.fullName.split(/\s+/)[0] ?? '';

  return (
    <div className="hw-page">
      <PageHead
        title={firstName ? `${greeting()}, ${firstName}` : 'Dashboard'}
        sub="Today's screening activity at a glance."
        action={
          <>
            <Link className="btn2" to="/appointments">
              View appointments
            </Link>
            <Link className="btn" to="/patients/new">
              <IcPlus />
              Register patient
            </Link>
          </>
        }
      />

      {error && <Note role="alert">{error}</Note>}
      {inferenceMode === 'mock' && (
        <Note>
          AI is running in <b>simulated mode</b>. Screening results on this unit are not produced by the trained model and
          are labelled as simulated.
        </Note>
      )}

      <div className="kpis three">
        <Kpi label="Total patients" value={fmt(stats?.totalPatients)} sub={stats ? trendText(stats.trends.patients) : ' '} />
        <Kpi label="Active sessions" value={fmt(stats?.activeSessions)} sub={stats?.trends.sessions ? trendText(stats.trends.sessions) : ' '} />
        <Kpi
          label="Completed screenings (7 days)"
          value={fmt(stats?.trends.completed?.current)}
          sub={stats?.trends.completed ? trendText(stats.trends.completed) : ' '}
        />
      </div>

      <div className="hw-grid">
        <Panel labelledBy="recent-h">
          <PanelHeader id="recent-h" icon={<IcEye />} title="Recent screenings">
            <Link to="/reports" className="more">
              All reports
              <IcChevronRight />
            </Link>
          </PanelHeader>
          <ScreeningsTable rows={stats ? (stats.recentScreenings ?? []) : null} />
        </Panel>

        <div className="stack">
          <Panel labelledBy="today-h">
            <PanelHeader id="today-h" icon={<IcPulse />} orange title="Today" />
            <div className="kv">
              <span>Sessions in progress</span>
              <span className="tabular-nums">{fmt(stats?.activeSessions)}</span>
            </div>
            <div className="kv">
              <span>Screenings started</span>
              <span className="tabular-nums">{fmt(stats?.screeningsToday)}</span>
            </div>
            <div className="kv">
              <span>Finalized</span>
              <span className="tabular-nums">{stats?.clinical === false || !stats ? '—' : `${stats.completedToday ?? 0}/${stats.screeningsToday ?? 0}`}</span>
            </div>
            <div style={{ marginTop: 6 }}>
              <ProgressBar percent={donePercent} label="Screenings finalized today" />
            </div>
            {canSeeLogs && (
              <Link to="/activity-logs" className="more" style={{ marginTop: 6 }}>
                <IcList />
                View detailed logs
              </Link>
            )}
          </Panel>
          {/* Re-mounts once the clinic's date is known so the month shown starts there. */}
          <CalendarPanel key={stats?.clinicToday ?? 'browser'} screeningDays={stats?.screeningDays ?? {}} clinicToday={stats?.clinicToday} />
        </div>
      </div>

      <Panel labelledBy="chart-h">
        <PanelHeader id="chart-h" icon={<IcClock />} title={mode === 'monthly' ? 'Patients registered by month' : 'Patients by age group'}>
          <span className="flex items-center gap-4 text-sm text-pk-muted" aria-hidden="true">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full" style={{ background: MALE }} />
              Male
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full" style={{ background: FEMALE }} />
              Female
            </span>
          </span>
          <div className="seg" role="radiogroup" aria-label="Chart view">
            {(
              [
                ['monthly', 'Monthly'],
                ['age', 'Age group'],
              ] as const
            ).map(([value, label]) => (
              <button key={value} type="button" role="radio" aria-checked={mode === value} onClick={() => setMode(value)}>
                {label}
              </button>
            ))}
          </div>
        </PanelHeader>
        <TrendChart series={series} emptyNote={mode === 'monthly' ? 'No patient registrations in the last 12 months' : 'No patient records yet'} />
      </Panel>
    </div>
  );
}
