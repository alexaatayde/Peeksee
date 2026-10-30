import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, get } from '../lib/api';
import type { DashboardScreening, DashboardStats } from '../lib/types';
import { canAccessRoute } from '../lib/access';
import { useAuth } from '../stores/auth';
import { CameraCard } from './CameraCard';
import { tintFor } from '../lib/avatarTint';

const CAMERA_ROLES = ['superadmin', 'admin', 'healthworker'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** SQLite `datetime('now')` strings are UTC without a zone marker. */
function parseDbDate(value: string): Date {
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

/* ---------------------------------------------------------------- stat cards */

function TrendChip({ current, previous }: { current: number; previous: number }) {
  const title = `${current} in the last 7 days vs ${previous} the week before`;
  if (previous === 0 && current === 0) {
    return (
      <span title={title} className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-md text-xs font-semibold bg-slate-50 text-slate-500 border border-slate-200/80">
        0%
      </span>
    );
  }
  const up = current >= previous;
  const label = previous === 0 ? 'New' : `${up ? '+' : ''}${Math.round(((current - previous) / previous) * 1000) / 10}%`;
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-0.5 px-2 py-0.5 rounded-md text-xs font-semibold border tabular-nums ${
        up ? 'bg-emerald-50 text-emerald-600 border-emerald-200/60' : 'bg-rose-50 text-rose-600 border-rose-200/60'
      }`}
    >
      <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2"
          d={up ? 'M13 7h8m0 0v8m0-8l-8 8-4-4-6 6' : 'M13 17h8m0 0V9m0 8l-8-8-4 4-6-6'}
        />
      </svg>
      {label}
    </span>
  );
}

function StatCard({
  label,
  value,
  icon,
  trend,
}: {
  label: string;
  value: string;
  icon: ReactNode;
  trend?: { current: number; previous: number };
}) {
  return (
    <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm flex flex-col justify-between hover:border-slate-300 transition-all">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-slate-500">{label}</span>
        <span className="text-slate-400">{icon}</span>
      </div>
      <div className="my-3">
        <div className="text-3xl font-bold text-slate-900 tracking-tight leading-none text-left tabular-nums">{value}</div>
      </div>
      <div className="flex items-center justify-between text-xs pt-1">
        <span className="text-slate-400 font-medium">Last 7 days</span>
        {trend && <TrendChip {...trend} />}
      </div>
    </div>
  );
}

const statIcon = (d: ReactNode) => (
  <svg className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth="1.8" viewBox="0 0 24 24" aria-hidden>
    {d}
  </svg>
);

/* ------------------------------------------------------------- trend chart */

type ChartMode = 'monthly' | 'age';
type Series = { label: string; title: string; male: number; female: number }[];

/** Smooth path through points (Catmull-Rom → cubic Bézier), matching the Stitch curve style. */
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
    <div className="relative w-full h-56 pt-4 flex flex-col justify-end">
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
              <stop offset="0%" stopColor="#0284c7" stopOpacity="0.25" />
              <stop offset="100%" stopColor="#0284c7" stopOpacity="0.0" />
            </linearGradient>
            <linearGradient id="femaleGrad" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="#f43f5e" stopOpacity="0.2" />
              <stop offset="100%" stopColor="#f43f5e" stopOpacity="0.0" />
            </linearGradient>
          </defs>
          {[25, 65, 105].map((y) => (
            <line key={y} stroke="#f1f5f9" strokeDasharray="3 3" strokeWidth="1" x1="0" x2={W} y1={y} y2={y} />
          ))}
          <path d={`${male} L ${W} ${H} L 0 ${H} Z`} fill="url(#maleGrad)" />
          <path d={male} fill="none" stroke="#0284c7" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
          <path d={`${female} L ${W} ${H} L 0 ${H} Z`} fill="url(#femaleGrad)" />
          <path d={female} fill="none" stroke="#f43f5e" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
        </svg>
        {/* Hover targets: one column per point with the exact counts */}
        <div className="absolute inset-0 flex">
          {series.map((s) => (
            <div
              key={s.title}
              className="flex-1 hover:bg-sky-500/[0.04] rounded transition-colors"
              title={`${s.title} — Male ${s.male}, Female ${s.female}`}
            />
          ))}
        </div>
        {empty && (
          <p className="absolute inset-0 flex items-center justify-center text-xs text-slate-400 pointer-events-none">{emptyNote}</p>
        )}
      </div>
      <div className="flex justify-between items-center text-[10px] text-slate-400 font-medium pt-3 px-1 border-t border-slate-100 tabular-nums">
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

function ModeMenu({ mode, onChange }: { mode: ChartMode; onChange: (m: ChartMode) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  const options: { value: ChartMode; label: string }[] = [
    { value: 'monthly', label: 'Monthly' },
    { value: 'age', label: 'Age group' },
  ];
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-medium rounded-lg border border-slate-200 transition"
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span>{options.find((o) => o.value === mode)?.label}</span>
        <svg className={`w-3 h-3 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path d="M19 9l-7 7-7-7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
        </svg>
      </button>
      {open && (
        <ul role="listbox" className="absolute right-0 mt-1 w-32 bg-white border border-slate-200 rounded-lg shadow-soft-hover py-1 z-20">
          {options.map((o) => (
            <li key={o.value}>
              <button
                type="button"
                role="option"
                aria-selected={o.value === mode}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                }}
                className={`w-full text-left px-3 py-1.5 text-xs hover:bg-slate-50 ${o.value === mode ? 'font-semibold text-sky-700' : 'text-slate-600'}`}
              >
                {o.label}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ---------------------------------------------------------- session rings */

function Ring({ percent, color, label }: { percent: number; color: string; label: string }) {
  return (
    <div className="relative w-12 h-12 flex items-center justify-center shrink-0">
      <svg className="w-12 h-12 -rotate-90" viewBox="0 0 36 36" aria-hidden>
        <path className="text-slate-200" d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831" fill="none" stroke="currentColor" strokeWidth="3.5" />
        {percent > 0 && (
          <path
            className={color}
            d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
            fill="none"
            stroke="currentColor"
            strokeDasharray={`${percent}, 100`}
            strokeLinecap="round"
            strokeWidth="3.5"
          />
        )}
      </svg>
      <span className={`absolute text-[11px] font-bold tabular-nums ${label}`}>{percent}%</span>
    </div>
  );
}

/* ------------------------------------------------------- screenings table */

const AVATAR_TONES = [
  'bg-sky-100 text-sky-700',
  'bg-emerald-100 text-emerald-700',
  'bg-rose-100 text-rose-700',
  'bg-teal-100 text-teal-700',
  'bg-blue-100 text-blue-700',
  'bg-purple-100 text-purple-700',
];

const STATUS_PILL: Record<string, { label: string; wrap: string; dot: string }> = {
  released: { label: 'Released', wrap: 'bg-emerald-50 text-emerald-700 border-emerald-200', dot: 'bg-emerald-500' },
  in_progress: { label: 'In Progress', wrap: 'bg-sky-50 text-sky-700 border-sky-200', dot: 'bg-sky-600' },
  captured: { label: 'Pending', wrap: 'bg-amber-50 text-amber-800 border-amber-200', dot: 'bg-amber-500' },
  analyzed: { label: 'Pending', wrap: 'bg-amber-50 text-amber-800 border-amber-200', dot: 'bg-amber-500' },
  pending_review: { label: 'Review', wrap: 'bg-amber-50 text-amber-800 border-amber-200', dot: 'bg-amber-500' },
  cancelled: { label: 'Cancelled', wrap: 'bg-slate-100 text-slate-600 border-slate-200', dot: 'bg-slate-400' },
};

function formatWhen(value: string): string {
  const d = parseDbDate(value);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (localDayKey(d) === localDayKey(new Date())) return time;
  return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}, ${time}`;
}

function ScreeningsTable({ rows }: { rows: DashboardScreening[] | null }) {
  if (rows && rows.length === 0) {
    return <p className="text-xs text-slate-400 text-center py-10">No screenings recorded yet.</p>;
  }
  return (
    <div className="overflow-x-auto mt-2">
      <table className="w-full min-w-[440px] text-left border-collapse text-xs table-fixed">
        <colgroup>
          <col className="w-[15%]" />
          <col className="w-[32%]" />
          <col className="w-[23%]" />
          <col className="w-[30%]" />
        </colgroup>
        <thead>
          <tr className="border-b border-slate-100 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
            <th className="py-2.5 px-2">ID</th>
            <th className="py-2.5 px-2">Patient</th>
            <th className="py-2.5 px-2">Time</th>
            <th className="py-2.5 px-2">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 text-slate-700">
          {(rows ?? []).map((row) => {
            const pill = STATUS_PILL[row.status] ?? STATUS_PILL.captured;
            return (
              <tr key={row.id} className="hover:bg-slate-50/60 transition">
                <td className="py-2.5 px-2 font-mono font-medium text-slate-500 truncate">{row.patientCode ?? '—'}</td>
                <td className="py-2.5 px-2">
                  <Link to={`/screenings/${row.id}`} className="flex items-center gap-2 min-w-0 group">
                    <div className={`w-6 h-6 rounded-full font-bold flex items-center justify-center text-[10px] shrink-0 ${tintFor(AVATAR_TONES, row.patientId)}`}>
                      {initialsOf(row.patientName)}
                    </div>
                    <span className="truncate font-medium text-slate-800 group-hover:text-sky-700 transition">{row.patientName}</span>
                  </Link>
                </td>
                <td className="py-2.5 px-2 text-slate-500 text-[11px] tabular-nums truncate">{formatWhen(row.createdAt)}</td>
                <td className="py-2.5 px-2">
                  <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium border leading-none ${pill.wrap}`}>
                    <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${pill.dot}`} />
                    {pill.label}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ---------------------------------------------------------------- calendar */

function CalendarCard({ screeningDays }: { screeningDays: Record<string, number> }) {
  const today = new Date();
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
    <div className="lg:col-span-4 bg-white p-5 rounded-2xl border border-slate-200/80 shadow-soft-card flex flex-col justify-between">
      <div className="flex items-center justify-between pb-3 border-b border-slate-100">
        <h2 className="text-sm font-semibold text-slate-800 tracking-tight" aria-live="polite">
          {MONTH_LONG[month]} {year}
        </h2>
        <div className="flex items-center gap-1">
          <button
            onClick={() => shift(-1)}
            aria-label="Previous month"
            className="w-6 h-6 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 flex items-center justify-center transition"
            type="button"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path d="M15 19l-7-7 7-7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
            </svg>
          </button>
          <button
            onClick={() => shift(1)}
            aria-label="Next month"
            className="w-6 h-6 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 flex items-center justify-center transition"
            type="button"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
            </svg>
          </button>
        </div>
      </div>
      <div className="pt-2">
        <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-semibold text-slate-400 uppercase pb-2">
          {['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((d) => (
            <span key={d}>{d}</span>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1 text-center text-xs font-medium tabular-nums">
          {cells.map((d) => {
            const key = localDayKey(d);
            const inMonth = d.getMonth() === month;
            const count = inMonth ? screeningDays[key] ?? 0 : 0;
            const isToday = key === todayKey;
            const base = 'w-7 h-7 mx-auto rounded-full flex items-center justify-center';
            const tone =
              count > 0
                ? 'bg-sky-600 text-white font-semibold shadow-xs'
                : !inMonth
                  ? 'text-slate-300'
                  : 'text-slate-600';
            return (
              <span
                key={key}
                title={count > 0 ? `${count} screening${count === 1 ? '' : 's'}` : undefined}
                aria-current={isToday ? 'date' : undefined}
                className={`${base} ${tone} ${isToday ? 'ring-2 ring-sky-300 ring-offset-1' : ''}`}
              >
                {d.getDate()}
              </span>
            );
          })}
        </div>
      </div>
      <div className="mt-3 p-2.5 rounded-xl bg-sky-50 border border-sky-100 flex items-center gap-2.5">
        <div className="w-8 h-8 rounded-lg bg-sky-600 text-white flex items-center justify-center shrink-0">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
            <path d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
          </svg>
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-sky-900 leading-snug truncate">Screening days</div>
          <div className="text-[10px] text-sky-700 leading-tight truncate tabular-nums">
            {monthEntries.length > 0
              ? `${monthEntries.length} day${monthEntries.length === 1 ? '' : 's'} • ${monthTotal} screening${monthTotal === 1 ? '' : 's'} in ${MONTH_SHORT[month]}`
              : `No screenings in ${MONTH_SHORT[month]} ${year}`}
          </div>
        </div>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- dashboard */

const chevron = (
  <svg className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
    <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
  </svg>
);

/** Stitch clinical dashboard (docs/stitch/…/peeksee_clinical_dashboard) with real counts from the DB. */
export function Dashboard() {
  const role = useAuth((s) => s.user?.role);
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
    // Last 12 months ending with the current month, zero-filled.
    const now = new Date();
    return Array.from({ length: 12 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - 11 + i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const row = stats?.monthly[key] ?? { male: 0, female: 0 };
      return { label: MONTH_SHORT[d.getMonth()], title: `${MONTH_SHORT[d.getMonth()]} ${d.getFullYear()}`, ...row };
    });
  }, [stats, mode]);

  const today = stats?.screeningsToday ?? 0;
  const donePercent = stats && today > 0 ? Math.min(100, Math.round((stats.completedToday / today) * 100)) : 0;
  const ongoingPercent = stats && today > 0 ? Math.min(100, Math.round((stats.activeSessions / today) * 100)) : 0;
  const fmt = (n: number | undefined) => (n === undefined ? '—' : n.toLocaleString());

  return (
    <div className="mx-auto space-y-6 w-full max-w-7xl">
      {error && (
        <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      {/* Row 1 — stat cards */}
      {/* Three-up from lg; below that the sidebar leaves too little width for three cards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <StatCard
          label="Total Patients"
          value={fmt(stats?.totalPatients)}
          trend={stats?.trends.patients}
          icon={statIcon(
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"
            />,
          )}
        />
        <StatCard
          label="Active Sessions"
          value={fmt(stats?.activeSessions)}
          trend={stats?.trends.sessions}
          icon={statIcon(
            <>
              <circle cx="12" cy="12" r="10" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2" />
            </>,
          )}
        />
        <StatCard
          label="Completed Screenings"
          value={fmt(stats?.trends.completed.current)}
          trend={stats?.trends.completed}
          icon={statIcon(
            <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />,
          )}
        />
      </div>

      {/* Row 2 — chart + session history */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-8 bg-white p-5 rounded-2xl border border-slate-200/80 shadow-soft-card flex flex-col min-w-0">
          <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-100">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
              <h2 className="text-sm font-semibold text-slate-800 tracking-tight">Patients by Age</h2>
              <div className="flex items-center gap-3 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-sky-600" />
                  <span className="text-slate-600 font-medium text-[11px]">Male</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-rose-500" />
                  <span className="text-slate-600 font-medium text-[11px]">Female</span>
                </div>
              </div>
            </div>
            <ModeMenu mode={mode} onChange={setMode} />
          </div>
          <TrendChart
            series={series}
            emptyNote={mode === 'monthly' ? 'No patient registrations in the last 12 months' : 'No patient records yet'}
          />
        </div>

        <div className="lg:col-span-4 bg-white p-5 rounded-2xl border border-slate-200/80 shadow-soft-card flex flex-col justify-between">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <h2 className="text-sm font-semibold text-slate-800 tracking-tight">Session History</h2>
            {canSeeLogs && (
              <Link to="/activity-logs" className="text-slate-400 hover:text-slate-600" aria-label="View activity logs">
                <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
                  <circle cx="5" cy="12" r="2" />
                  <circle cx="12" cy="12" r="2" />
                  <circle cx="19" cy="12" r="2" />
                </svg>
              </Link>
            )}
          </div>
          <div className="space-y-4 my-auto py-2">
            <div className="flex items-center gap-3.5 p-3 rounded-xl bg-slate-50/80 border border-slate-100">
              <Ring percent={ongoingPercent} color="text-amber-500" label="text-amber-700" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-slate-800 leading-snug">Ongoing Sessions</div>
                <div className="text-[11px] text-slate-500 leading-tight mt-0.5 tabular-nums">
                  {stats ? `${stats.activeSessions} screening${stats.activeSessions === 1 ? '' : 's'} in progress` : '—'}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-3.5 p-3 rounded-xl bg-slate-50/80 border border-slate-100">
              <Ring percent={donePercent} color="text-emerald-500" label="text-emerald-700" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-slate-800 leading-snug">Completed Diagnostics</div>
                <div className="text-[11px] text-slate-500 leading-tight mt-0.5 tabular-nums">
                  {stats ? `${stats.completedToday}/${stats.screeningsToday} finalized today` : '—'}
                </div>
              </div>
            </div>
          </div>
          {canSeeLogs && (
            <div className="pt-3 border-t border-slate-100">
              <Link to="/activity-logs" className="text-xs font-medium text-sky-700 hover:text-sky-800 flex items-center justify-between group">
                <span>View detailed logs</span>
                {chevron}
              </Link>
            </div>
          )}
        </div>
      </div>

      {/* Row 3 — recent screenings + calendar */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-8 bg-white p-5 rounded-2xl border border-slate-200/80 shadow-soft-card flex flex-col min-w-0">
          <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-100">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-sm font-semibold text-slate-800 tracking-tight truncate">Recent Screenings</h2>
              <span className="px-2 py-0.5 text-[11px] font-bold rounded-full bg-sky-100 text-sky-800 shrink-0 tabular-nums">
                {stats ? `${stats.activeSessions} Active` : '—'}
              </span>
            </div>
            <Link to="/reports" className="text-xs font-medium text-sky-700 hover:text-sky-800 flex items-center gap-1 group shrink-0">
              <span>See more</span>
              {chevron}
            </Link>
          </div>
          <ScreeningsTable rows={stats ? stats.recentScreenings : null} />
        </div>

        <CalendarCard screeningDays={stats?.screeningDays ?? {}} />
      </div>

      {role && CAMERA_ROLES.includes(role) && <CameraCard />}
    </div>
  );
}
