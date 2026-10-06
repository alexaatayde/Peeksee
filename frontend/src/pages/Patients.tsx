import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CountPill, StatusBadge } from '../components/Badges';
import { ApiError, get } from '../lib/api';
import type { PatientListResponse } from '../lib/types';
import { ageOf } from '../lib/types';
import { useAuth } from '../stores/auth';

const PAGE_SIZE = 8;
const STATUS_PILLS = [
  { key: '', label: 'All' },
  { key: 'pending', label: 'Pending' },
  { key: 'active', label: 'Active' },
] as const;

const CAN_WRITE = ['superadmin', 'admin', 'healthworker'];

/** Patient directory (Stitch table visual language). Admins verify pending
 *  patients here; every role sees exactly what the backend allows. */
export function Patients() {
  const role = useAuth((s) => s.user?.role);
  const navigate = useNavigate();

  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<PatientListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort: 'code' });
      if (q) params.set('q', q);
      if (status) params.set('status', status);
      setData(await get<PatientListResponse>(`/api/patients?${params}`));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load patients');
    } finally {
      setLoading(false);
    }
  }, [q, status, page]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250); // debounce search
    return () => clearTimeout(timer);
  }, [load]);

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="mx-auto space-y-3.5 w-full max-w-7xl">
      <div className="bg-white p-6 shadow-soft-card border border-slate-200/80 rounded-2xl">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-slate-100">
          <div className="relative flex-1 max-w-xl">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400" aria-hidden>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
              </svg>
            </div>
            <label className="sr-only" htmlFor="patient-search">
              Search patients by name, ID, or date
            </label>
            <input
              id="patient-search"
              className="w-full pl-10 pr-10 py-2.5 bg-slate-50 text-xs font-normal text-slate-900 placeholder-slate-400 border border-slate-200/80 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500 transition shadow-[inset_0_1px_2px_rgba(0,0,0,0.03)]"
              placeholder="Search Patients by Name, ID or Date..."
              type="text"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
            />
          </div>
          {role && CAN_WRITE.includes(role) && (
            <Link
              to="/patients/new"
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-[#185699] hover:bg-[#154c84] text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path d="M12 4v16m8-8H4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
              </svg>
              New Patient
            </Link>
          )}
        </div>

        <div className="mt-3.5 flex items-center gap-2 pb-3 overflow-x-auto" data-purpose="status-pills">
          {STATUS_PILLS.map((pill) => (
            <button
              key={pill.key}
              type="button"
              onClick={() => {
                setStatus(pill.key);
                setPage(1);
              }}
              className={`inline-flex items-center px-3 py-1.5 text-xs font-semibold transition leading-none shadow-sm rounded-full touch-target ${
                status === pill.key
                  ? 'text-white bg-[#185699]'
                  : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50 hover:text-slate-900'
              }`}
            >
              {pill.label}
              {data && pill.key === status && <CountPill>{data.total}</CountPill>}
            </button>
          ))}
        </div>

        {error && (
          <p role="alert" className="mb-3 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}

        <div className="overflow-x-auto border border-slate-200/80 rounded-xl bg-white shadow-xs mt-2.5" data-purpose="table-wrapper">
          <table className="w-full text-left border-collapse text-xs table-fixed">
            <colgroup>
              <col className="w-[12%]" />
              <col className="w-[26%]" />
              <col className="w-[13%]" />
              <col className="w-[10%]" />
              <col className="w-[16%]" />
              <col className="w-[11%]" />
            </colgroup>
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 font-semibold text-slate-500 text-[11px] uppercase tracking-wider">
                {['Patient ID', 'Patient Name', 'Date of Birth', 'Age', 'Gender', 'Status'].map((h, i) => (
                  <th key={h} scope="col" className={`py-3 px-4 font-semibold whitespace-nowrap text-[10px] tracking-wider uppercase ${i > 0 ? 'text-center' : 'text-center'} align-middle`}>
                    {h}
                  </th>
                ))}
                <th scope="col" className="py-3 px-4 text-center font-semibold whitespace-nowrap text-[10px] tracking-wider uppercase align-middle">
                  Action
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700 font-normal">
              {loading && !data && (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-xs text-slate-400">
                    Loading patients…
                  </td>
                </tr>
              )}
              {!loading && data && data.patients.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-10 text-center">
                    <p className="text-sm font-semibold text-slate-700">No patients found</p>
                    <p className="text-xs text-slate-500 mt-1">Adjust the search or register a new patient.</p>
                  </td>
                </tr>
              )}
              {data?.patients.map((p) => (
                <tr key={p.id} className="hover:bg-slate-50/80 transition-colors group">
                  <td className="py-2 px-4 font-mono font-semibold text-slate-700 text-center align-middle text-xs tabular-nums">
                    {p.patient_code ?? '—'}
                  </td>
                  <td className="py-2 px-4 align-middle">
                    <div className="flex items-center gap-2.5 justify-center">
                      <div className="w-7 h-7 rounded-full bg-sky-100 text-sky-700 font-bold flex items-center justify-center text-[11px] shrink-0">
                        {p.full_name
                          .split(/\s+/)
                          .slice(0, 2)
                          .map((s) => s[0]?.toUpperCase() ?? '')
                          .join('')}
                      </div>
                      <span className="truncate text-xs font-semibold text-slate-800">{p.full_name}</span>
                    </div>
                  </td>
                  <td className="py-2 px-3 text-slate-500 text-center align-middle text-[11px] font-medium whitespace-nowrap tabular-nums">
                    {p.dob}
                  </td>
                  <td className="py-2 px-3 text-slate-500 text-center align-middle text-[11px] font-medium tabular-nums">{ageOf(p.dob)}</td>
                  <td className="py-2 px-3 text-slate-500 text-center align-middle text-[11px] font-medium capitalize">{p.gender}</td>
                  <td className="py-2 px-3 text-center align-middle">
                    <StatusBadge status={p.status} />
                  </td>
                  <td className="py-2 px-3 text-center align-middle">
                    <button
                      className="w-7 h-7 rounded-lg text-slate-400 hover:text-sky-700 hover:bg-sky-50 transition inline-flex items-center justify-center mx-auto"
                      title="View Patient Record"
                      type="button"
                      onClick={() => navigate(`/patients/${p.id}`)}
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                        <path
                          d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="2"
                        />
                      </svg>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between text-xs text-slate-500 px-2 pt-3 mt-3">
          <span className="font-medium">
            Showing <strong className="text-slate-800 font-semibold">{data ? (data.page - 1) * data.pageSize + 1 : 0}-
            {data ? Math.min(data.page * data.pageSize, data.total) : 0}</strong> of{' '}
            <strong className="text-slate-800 font-semibold">{data?.total ?? 0}</strong> patients
          </span>
          <div className="flex items-center space-x-1.5">
            <button
              className="px-3 py-1.5 rounded-lg border border-sky-300 hover:border-sky-600 bg-white text-sky-700 hover:bg-sky-50 font-medium transition text-xs leading-none inline-flex items-center justify-center shadow-xs disabled:opacity-40 touch-target"
              style={{ borderColor: 'rgba(24,86,153,0.35)', color: 'rgb(24,86,153)' }}
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous
            </button>
            {Array.from({ length: Math.min(totalPages, 6) }, (_, i) => i + 1).map((n) => (
              <button
                key={n}
                className={`w-7 h-7 rounded-lg font-semibold flex items-center justify-center text-xs transition leading-none shadow-xs ${
                  n === page ? 'text-white bg-[#185699]' : 'hover:bg-slate-100 text-slate-600 font-medium'
                }`}
                type="button"
                onClick={() => setPage(n)}
              >
                {n}
              </button>
            ))}
            <button
              className="px-3 py-1.5 rounded-lg text-white font-medium transition-colors text-xs leading-none inline-flex items-center justify-center shadow-sm bg-[#185699] disabled:opacity-40 touch-target"
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
