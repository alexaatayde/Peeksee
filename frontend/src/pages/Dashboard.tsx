import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, get } from '../lib/api';
import type { DashboardStats } from '../lib/types';
import { useAuth } from '../stores/auth';
import { CameraCard } from './CameraCard';

const CAMERA_ROLES = ['superadmin', 'admin', 'healthworker'];

/** Chart helper: Stitch "Patients by Age" dual-line SVG, fed real data. */
function TrendChart({ data }: { data: Record<string, { male: number; female: number }> }) {
  const W = 500;
  const H = 150;
  const months = Object.keys(data).sort();
  if (months.length === 0) {
    return <p className="text-xs text-slate-400 py-10 text-center">No patient data yet</p>;
  }
  const max = Math.max(1, ...months.flatMap((m) => [data[m].male, data[m].female]));
  const toPoints = (gender: 'male' | 'female') =>
    months
      .map((m, i) => {
        const x = (i / Math.max(1, months.length - 1)) * W;
        const y = H - (data[m][gender] / max) * (H - 20) - 10;
        return `${x},${y}`;
      })
      .join(' ');

  return (
    <div className="relative w-full h-56 pt-4 flex flex-col justify-end">
      <svg className="w-full h-full overflow-visible" preserveAspectRatio="none" viewBox={`0 0 ${W} ${H}`}>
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
          <line key={y} stroke="#f1f5f9" strokeDasharray="3 3" strokeWidth="1" x1="0" x2={W} y1={y} />
        ))}
        <polygon points={`0,${H} ${toPoints('male')} ${W},${H}`} fill="url(#maleGrad)" />
        <polyline points={toPoints('male')} fill="none" stroke="#0284c7" strokeWidth="2.5" />
        <polygon points={`0,${H} ${toPoints('female')} ${W},${H}`} fill="url(#femaleGrad)" />
        <polyline points={toPoints('female')} fill="none" stroke="#f43f5e" strokeWidth="2.5" />
      </svg>
      <div className="flex justify-between items-center text-[10px] text-slate-400 font-medium pt-3 px-1 border-t border-slate-100 tabular-nums">
        {months.map((m) => (
          <span key={m}>{m.slice(5)}</span>
        ))}
      </div>
    </div>
  );
}

function Ring({ percent, color, label }: { percent: number; color: string; label: string }) {
  return (
    <div className="relative w-12 h-12 flex items-center justify-center shrink-0">
      <svg className="w-12 h-12 -rotate-90" viewBox="0 0 36 36">
        <path className="text-slate-200" d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831" fill="none" stroke="currentColor" strokeWidth="3.5" />
        <path
          className={color}
          d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
          fill="none"
          stroke="currentColor"
          strokeDasharray={`${percent}, 100`}
          strokeLinecap="round"
          strokeWidth="3.5"
        />
      </svg>
      <span className={`absolute text-[11px] font-bold ${label}`}>{percent}%</span>
    </div>
  );
}

/** Stitch dashboard with real counts from the DB. */
export function Dashboard() {
  const role = useAuth((s) => s.user?.role);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    get<DashboardStats>('/api/dashboard/stats')
      .then(setStats)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Unable to load dashboard data'));
  }, []);

  const donePercent = stats && stats.screeningsToday > 0 ? Math.round((stats.completedToday / stats.screeningsToday) * 100) : 0;
  const ongoingPercent = stats && stats.screeningsToday > 0 ? 100 - donePercent : 0;

  return (
    <div className="mx-auto space-y-6 w-full max-w-7xl">
      {error && (
        <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {[
          { label: 'Total Patients', value: stats ? String(stats.totalPatients) : '—', note: 'Active records' },
          { label: 'Active Sessions', value: stats ? String(stats.activeSessions) : '—', note: 'Screening in progress' },
          { label: 'Appointments', value: '—', note: 'Available in Phase 3' },
        ].map((card) => (
          <div key={card.label} className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm flex flex-col justify-between hover:border-slate-300 transition-all">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-slate-500">{card.label}</span>
            </div>
            <div className="my-3">
              <div className="text-3xl font-bold text-slate-900 tracking-tight leading-none text-left tabular-nums">{card.value}</div>
            </div>
            <div className="flex items-center justify-between text-xs pt-1">
              <span className="text-slate-400 font-medium">{card.note}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-8 bg-white p-5 rounded-2xl border border-slate-200/80 shadow-soft-card flex flex-col">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div className="flex items-center gap-3">
              <h2 className="text-sm font-semibold text-slate-800 tracking-tight">Patients by Age</h2>
              <div className="flex items-center gap-3 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-sky-600" />
                  <span className="text-slate-600 font-medium text-[11px]">Male</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#f43f5e' }} />
                  <span className="text-slate-600 font-medium text-[11px]">Female</span>
                </div>
              </div>
            </div>
            <button
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-medium rounded-lg border border-slate-200 transition touch-target"
              type="button"
              disabled
              title="Monthly registrations (last 12 months)"
            >
              <span>Monthly</span>
              <svg className="w-3 h-3 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path d="M19 9l-7 7-7-7" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
              </svg>
            </button>
          </div>
          <TrendChart data={stats?.monthly ?? {}} />
        </div>

        <div className="lg:col-span-4 bg-white p-5 rounded-2xl border border-slate-200/80 shadow-soft-card flex flex-col justify-between">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <h2 className="text-sm font-semibold text-slate-800 tracking-tight">Session History</h2>
            <Link to="/activity-logs" className="text-slate-400 hover:text-slate-600" aria-label="View activity logs">
              <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
                <circle cx="5" cy="12" r="2" />
                <circle cx="12" cy="12" r="2" />
                <circle cx="19" cy="12" r="2" />
              </svg>
            </Link>
          </div>
          <div className="space-y-4 my-auto py-2">
            <div className="flex items-center gap-3.5 p-3 rounded-xl bg-slate-50/80 border border-slate-100">
              <Ring percent={ongoingPercent} color="text-amber-500" label="text-amber-700" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-slate-800 leading-snug">Ongoing Sessions</div>
                <div className="text-[11px] text-slate-500 leading-tight mt-0.5 tabular-nums">
                  {stats ? `${stats.activeSessions} active` : '—'}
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
        </div>
      </div>

      {role && CAMERA_ROLES.includes(role) && <CameraCard />}
    </div>
  );
}
