import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { SearchSortBar, type SortOption } from '../components/SearchSortBar';
import { ApiError, get } from '../lib/api';
import type { ReportListResponse, ReportListRow } from '../lib/types';
import { tintFor } from '../lib/avatarTint';

const PAGE_SIZE = 8;

type StatusKey = '' | 'released' | 'pending';
type SortKey = 'date' | 'name' | 'code';

const SORT_OPTIONS: SortOption<SortKey>[] = [
  { key: 'name', label: 'A-Z', hint: 'Name', icon: 'M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12' },
  { key: 'code', label: 'ID', hint: 'P001...', icon: 'M7 20l4-16m2 16l4-16M6 9h14M4 15h14' },
  {
    key: 'date',
    label: 'Date',
    hint: 'Latest',
    icon: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z',
  },
];

/** Avatar tints from the Stitch reference, rotated by patient. */
export const AVATAR_TINTS = [
  'bg-sky-100 text-sky-700',
  'bg-emerald-100 text-emerald-700',
  'bg-rose-100 text-rose-700',
  'bg-teal-100 text-teal-700',
  'bg-blue-100 text-blue-700',
  'bg-purple-100 text-purple-700',
  'bg-zinc-200 text-zinc-800',
  'bg-amber-100 text-amber-700',
];

/** SQLite datetimes are UTC without a zone marker. */
export function parseDbDate(value: string): Date {
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

function formatDate(value: string): string {
  return parseDbDate(value).toLocaleDateString('en-US');
}

function formatTime(value: string): string {
  return parseDbDate(value).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** Session window: start – finish (finish only once the report is completed). */
function timeWindow(row: ReportListRow): string {
  const start = formatTime(row.startedAt ?? row.createdAt);
  return row.completedAt ? `${start} - ${formatTime(row.completedAt)}` : start;
}

export function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase() ?? '')
    .join('');
}

/** Page buttons with ellipses: 1 2 3 … 6 (first, last, and the current neighbourhood). */
export function pageItems(page: number, totalPages: number): (number | 'gap')[] {
  if (totalPages <= 5) return Array.from({ length: totalPages }, (_, i) => i + 1);
  const pages = new Set([1, totalPages, page - 1, page, page + 1]);
  if (page <= 3) [2, 3].forEach((n) => pages.add(n));
  if (page >= totalPages - 2) [totalPages - 2, totalPages - 1].forEach((n) => pages.add(n));
  const sorted = [...pages].filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b);
  const out: (number | 'gap')[] = [];
  sorted.forEach((n, i) => {
    if (i > 0 && n - sorted[i - 1] > 1) out.push('gap');
    out.push(n);
  });
  return out;
}

const EYE_ICON = (
  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
    <path
      d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
    />
  </svg>
);

const EDIT_ICON = (
  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path
      d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
    />
  </svg>
);

/** Patient Reports (Stitch `peeksee_patient_reports`): every non-cancelled
 *  screening as a report row — Completed, or Pending Review until the
 *  session is finished. Search, sort, status pills and pagination are
 *  server-side over real screening data. */
export function Reports() {
  const navigate = useNavigate();

  const [q, setQ] = useState('');
  const [status, setStatus] = useState<StatusKey>('');
  const [sort, setSort] = useState<SortKey>('date');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ReportListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort });
      if (q.trim()) params.set('q', q.trim());
      if (status) params.set('status', status);
      setData(await get<ReportListResponse>(`/api/screenings?${params}`));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load patient reports');
    } finally {
      setLoading(false);
    }
  }, [q, status, sort, page]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250); // debounce search
    return () => clearTimeout(timer);
  }, [load]);

  const rows = data?.screenings ?? [];
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const counts = data?.counts;

  const selectStatus = (key: StatusKey) => {
    setStatus(key);
    setPage(1);
  };

  return (
    <div className="mx-auto space-y-3.5 w-full">
      <div className="bg-white p-4 sm:p-6 shadow-soft-card border border-slate-200/80 rounded-2xl">
        <SearchSortBar
          id="report-search"
          value={q}
          onChange={(v) => {
            setQ(v);
            setPage(1);
          }}
          sort={sort}
          onSort={(key) => {
            setSort(key);
            setPage(1);
          }}
          options={SORT_OPTIONS}
        />

        {/* Status pills */}
        <div className="mt-3.5 flex items-center gap-2 pb-3 overflow-x-auto" data-purpose="status-pills">
          <button
            type="button"
            aria-pressed={status === ''}
            onClick={() => selectStatus('')}
            className={`inline-flex items-center px-3 py-1.5 text-xs font-semibold transition leading-none shadow-sm rounded-full shrink-0 touch-target ${
              status === '' ? 'text-white bg-[#185699]' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50 hover:text-slate-900'
            }`}
          >
            All
            <span
              className={`ml-1.5 text-[10px] px-1.5 py-0.5 rounded-full font-bold ${
                status === '' ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'
              }`}
            >
              {counts?.all ?? '–'}
            </span>
          </button>
          {(
            [
              { key: 'released', label: 'Released', dot: 'bg-emerald-500', chip: 'text-slate-500 bg-slate-100', n: counts?.released },
              { key: 'pending', label: 'Pending Review', dot: 'bg-amber-500', chip: 'text-sky-700 bg-sky-50', n: counts?.pending },
            ] as const
          ).map((pill) => {
            const active = status === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                aria-pressed={active}
                onClick={() => selectStatus(pill.key)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs transition leading-none rounded-full shrink-0 touch-target ${
                  active
                    ? 'font-semibold text-white bg-[#185699] shadow-sm'
                    : 'font-medium bg-white text-slate-600 border border-slate-200 hover:bg-slate-50 hover:text-slate-900 shadow-xs'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${active ? 'bg-white' : pill.dot}`} />
                {pill.label}
                <span
                  className={`ml-1 px-1.5 py-0.5 rounded text-[10px] font-semibold ${active ? 'bg-white/20 text-white' : pill.chip}`}
                >
                  {pill.n ?? '–'}
                </span>
              </button>
            );
          })}
        </div>

        {error && (
          <p role="alert" className="mb-3 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}

        {/* Reports table */}
        <div
          className="overflow-x-auto border border-slate-200/80 rounded-xl bg-white shadow-xs mt-2.5"
          data-purpose="table-wrapper"
          tabIndex={0}
          role="region"
          aria-label="Patient reports table (scrollable)"
        >
          <table className="w-full min-w-[640px] text-left border-collapse text-xs table-fixed">
            <colgroup>
              <col className="w-[12%]" />
              <col className="w-[26%]" />
              <col className="w-[13%]" />
              <col className="w-[21%]" />
              <col className="w-[16%]" />
              <col className="w-[12%]" />
            </colgroup>
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 font-semibold text-slate-500 text-[11px] uppercase tracking-wider">
                {['Patient ID', 'Patient Name', 'Date', 'Time', 'Status', 'Action'].map((h) => (
                  <th key={h} scope="col" className="py-3 px-4 font-semibold text-center align-middle whitespace-nowrap text-[10px] tracking-wider uppercase">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700 font-normal">
              {loading && !data && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-xs text-slate-400">
                    Loading patient reports…
                  </td>
                </tr>
              )}
              {!loading && data && rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center">
                    <p className="text-sm font-semibold text-slate-700">No patient reports found</p>
                    <p className="text-xs text-slate-500 mt-1">
                      {q || status ? 'Adjust the search or status filter.' : 'Reports appear here once a screening session is started.'}
                    </p>
                  </td>
                </tr>
              )}
              {rows.map((r) => {
                const done = r.status === 'released';
                return (
                  <tr key={r.id} className="hover:bg-slate-50/80 transition-colors group">
                    <td className="py-2 px-3 font-semibold text-slate-700 align-middle text-xs truncate">
                      {r.patientCode ?? '—'}
                    </td>
                    <td className="py-2 px-3 align-middle">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={`w-7 h-7 rounded-full font-bold flex items-center justify-center text-[11px] shrink-0 ${
                            tintFor(AVATAR_TINTS, r.patientId)
                          }`}
                        >
                          {initialsOf(r.patientName)}
                        </div>
                        <span className="truncate text-xs font-semibold text-slate-800">{r.patientName}</span>
                      </div>
                    </td>
                    <td className="py-2 px-3 text-slate-500 align-middle text-[11px] font-medium whitespace-nowrap">
                      {formatDate(r.createdAt)}
                    </td>
                    <td className="py-2 px-3 text-slate-500 align-middle text-[11px] font-medium whitespace-nowrap">{timeWindow(r)}</td>
                    <td className="py-2 px-3 align-middle">
                      {done ? <StatusBadge status="released" label="Released" /> : <StatusBadge status="pending" label="Pending Review" />}
                    </td>
                    <td className="py-2 px-3 text-center align-middle">
                      <button
                        type="button"
                        title={done ? 'View Patient Report' : 'Process Review'}
                        aria-label={`${done ? 'View patient report' : 'Process review'} for ${r.patientName}`}
                        onClick={() => navigate(`/screenings/${r.id}`)}
                        className={`w-7 h-7 rounded-lg text-slate-400 transition inline-flex items-center justify-center mx-auto touch-target ${
                          done ? 'hover:text-sky-700 hover:bg-sky-50' : 'hover:text-amber-700 hover:bg-amber-50'
                        }`}
                      >
                        {done ? EYE_ICON : EDIT_ICON}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-500 px-2 pt-3 mt-3">
          <span className="font-medium">
            Showing{' '}
            <strong className="text-slate-800 font-semibold">
              {data && data.total > 0 ? (data.page - 1) * data.pageSize + 1 : 0}-{data ? Math.min(data.page * data.pageSize, data.total) : 0}
            </strong>{' '}
            of <strong className="text-slate-800 font-semibold">{data?.total ?? 0}</strong> patients
          </span>
          <nav aria-label="Pagination" className="flex items-center flex-wrap gap-1.5">
            <button
              className="px-3 py-1.5 rounded-lg border bg-white hover:bg-sky-50 font-medium transition text-xs leading-none inline-flex items-center justify-center shadow-xs disabled:opacity-40 disabled:hover:bg-white touch-target"
              style={{ borderColor: 'rgba(24,86,153,0.35)', color: 'rgb(24,86,153)' }}
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous
            </button>
            {pageItems(page, totalPages).map((n, i) =>
              n === 'gap' ? (
                <span key={`gap-${i}`} className="w-6 h-7 flex items-center justify-center text-xs text-slate-400" aria-hidden>
                  ...
                </span>
              ) : (
                <button
                  key={n}
                  type="button"
                  aria-current={n === page ? 'page' : undefined}
                  onClick={() => setPage(n)}
                  className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs transition leading-none touch-target ${
                    n === page ? 'text-white font-semibold bg-[#185699] shadow-xs' : 'hover:bg-slate-100 text-slate-600 font-medium'
                  }`}
                >
                  {n}
                </button>
              ),
            )}
            <button
              className="px-3 py-1.5 rounded-lg text-white font-medium transition-colors text-xs leading-none inline-flex items-center justify-center shadow-sm bg-[#185699] hover:bg-[#154c84] disabled:opacity-40 touch-target"
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </button>
          </nav>
        </div>
      </div>
    </div>
  );
}
