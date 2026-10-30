import { useCallback, useEffect, useRef, useState } from 'react';
import { IS_MAC } from '../components/SearchSortBar';
import { ApiError, get } from '../lib/api';
import { tintFor } from '../lib/avatarTint';

/**
 * Activity Logs (Increment 4) — the append-only audit feed, laid out per the
 * Stitch reference (docs/stitch/Peeksee_ Screens/peeksee_activity_logs_modal):
 * search well + funnel "Sort & Filter By" popover, timeline pills, then the
 * log table card with pagination. Read-only (the audit table rejects
 * UPDATE/DELETE at the database level).
 */

type SortKey = 'created' | 'action' | 'patient';
type RangeKey = 'today' | '7d' | 'month';

interface LogRow {
  id: number;
  action: string;
  label: string;
  actor: string;
  actorRole: string | null;
  patient: { id: string; name: string | null; code: string | null } | null;
  entityType: string | null;
  entityId: number | null;
  details: Record<string, unknown> | null;
  createdAt: string;
}

interface LogsResponse {
  logs: LogRow[];
  total: number;
  page: number;
  pageSize: number;
}

const PAGE_SIZE = 15;

const DOT_COLORS: Record<string, string> = {
  'Patient Registered': 'bg-blue-500',
  'Patient Verified': 'bg-sky-500',
  'Patient Archived': 'bg-slate-400',
  'Diagnostic Eye Scan': 'bg-purple-500',
  'Screening Completed': 'bg-purple-500',
  'Results Released': 'bg-emerald-500',
  'Account Linked': 'bg-sky-500',
  'Email Reassigned': 'bg-amber-500',
  'Screening Cancelled': 'bg-amber-500',
  'AI Inference': 'bg-purple-500',
  'Screening Report Generated': 'bg-teal-500',
  'Report Printed': 'bg-teal-500',
  'Report Exported': 'bg-teal-500',
  'Patient Updated': 'bg-indigo-500',
  'Sign In': 'bg-emerald-500',
  'Sign In Failed': 'bg-rose-500',
  'Portal Access Denied': 'bg-rose-500',
};

// Avatar tints from the reference rows (sky / purple / emerald / rose), picked per patient.
const AVATAR_TINTS = [
  'bg-sky-100 text-primary',
  'bg-purple-100 text-purple-700',
  'bg-emerald-100 text-emerald-700',
  'bg-rose-100 text-rose-700',
];

const SORTS: { key: SortKey; label: string; hint: string; icon: JSX.Element }[] = [
  {
    key: 'action',
    label: 'A–Z',
    hint: 'Alphabetical',
    icon: <path d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />,
  },
  {
    key: 'patient',
    label: 'Patient ID',
    hint: 'Numerical',
    icon: (
      <path
        d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
      />
    ),
  },
  {
    key: 'created',
    label: 'Date & Time',
    hint: 'Newest',
    icon: (
      <>
        <rect height="18" rx="2" strokeWidth="2" width="18" x="3" y="4" />
        <line strokeLinecap="round" strokeWidth="2" x1="16" x2="16" y1="2" y2="6" />
        <line strokeLinecap="round" strokeWidth="2" x1="8" x2="8" y1="2" y2="6" />
        <line strokeWidth="2" x1="3" x2="21" y1="10" y2="10" />
      </>
    ),
  },
];

const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: '7d', label: 'Past 7 Days' },
  { key: 'month', label: 'This Month' },
];

/** audit created_at is SQLite UTC ("YYYY-MM-DD HH:MM:SS"). */
function parseTs(iso: string): Date {
  return new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((s) => s[0]!.toUpperCase())
    .join('');
}

function humanize(key: string): string {
  return key
    .replace(/[._]/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// Internal row ids add nothing readable to the Details column.
const HIDDEN_DETAIL_KEYS = new Set(['patientId', 'reportId', 'printJobId']);

/** Plain-language summary of the recorded details (falls back to key: value pairs). */
function describe(row: LogRow): string {
  const d = row.details ?? {};
  switch (row.action) {
    case 'patient.created':
      return d.patientCode ? `New patient record created (${String(d.patientCode)})` : 'New patient record created';
    case 'patient.verified':
      return d.patientCode ? `Patient verified and issued ID ${String(d.patientCode)}` : 'Patient verified';
    case 'screening.started':
      return `Screening session started${d.laterality && d.laterality !== 'unspecified' ? ` (${String(d.laterality).toUpperCase()})` : ''}`;
    case 'screening.completed':
      return 'Screening session finished — results awaiting review';
    case 'screening.released':
      return 'Results released to the patient';
    case 'patient.account_linked':
      return `Online account ${String(d.email ?? '')} linked after an ID check`;
    case 'patient.email_reassigned':
      return `Account email changed from ${String(d.from ?? '')} to ${String(d.to ?? '')} after an ID check`;
    case 'screening.cancelled':
      return 'Screening session cancelled';
  }
  const parts = Object.entries(d)
    .filter(([k, v]) => !HIDDEN_DETAIL_KEYS.has(k) && v !== null && v !== undefined && typeof v !== 'object')
    .map(([k, v]) => `${humanize(k)}: ${String(v)}`);
  return parts.length ? parts.join(' · ') : '—';
}

const STATUS_STYLES = {
  Success: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
  Completed: 'bg-blue-50 text-primary border-brand-200/80',
  Cancelled: 'bg-amber-50 text-amber-700 border-amber-200/80',
  Failed: 'bg-rose-50 text-rose-700 border-rose-200/80',
} as const;

/** Outcome derived from the recorded action itself. */
function statusOf(action: string): keyof typeof STATUS_STYLES {
  if (/(_failed|_denied|failed)$/.test(action)) return 'Failed';
  if (action.endsWith('cancelled')) return 'Cancelled';
  if (action.endsWith('.completed')) return 'Completed';
  return 'Success';
}

/** Up to five page numbers centred on the current page. */
function pageWindow(page: number, totalPages: number): number[] {
  const start = Math.max(1, Math.min(page - 2, totalPages - 4));
  return Array.from({ length: Math.min(5, totalPages) }, (_, i) => start + i);
}

export function ActivityLogs() {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('created');
  const [range, setRange] = useState<RangeKey>('today');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<LogsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const filterRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort, range });
      if (query.trim()) params.set('q', query.trim());
      setData(await get<LogsResponse>(`/api/audit-logs?${params}`));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load activity logs');
    } finally {
      setLoading(false);
    }
  }, [page, sort, range, query]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250); // debounce search
    return () => clearTimeout(timer);
  }, [load]);

  // ⌘K / Ctrl+K focuses the search field (the shortcut hinted in the input).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Filter popover: close on outside click / Escape.
  useEffect(() => {
    if (!filterOpen) return;
    const onClick = (e: MouseEvent) => {
      if (!filterRef.current?.contains(e.target as Node)) setFilterOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setFilterOpen(false);
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [filterOpen]);

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const exportParams = new URLSearchParams({ range });
  if (query.trim()) exportParams.set('q', query.trim());

  return (
    <div className="space-y-6 w-full min-w-0" data-purpose="activity-logs-workspace">
      {/* Controls bar: search + filter trigger, timeline pills */}
      <div className="flex flex-col 2xl:flex-row items-stretch 2xl:items-center justify-between gap-4" data-purpose="search-filter-toolbar">
        <div className="flex items-center gap-3 flex-1 w-full max-w-xl min-w-0">
          <div className="relative flex-1 min-w-0">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400" aria-hidden>
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <circle cx="11" cy="11" r="8" strokeWidth="2" />
                <line strokeLinecap="round" strokeWidth="2" x1="21" x2="16.65" y1="21" y2="16.65" />
              </svg>
            </div>
            <label className="sr-only" htmlFor="activity-search">
              Search patients, actions, or details
            </label>
            <input
              ref={searchRef}
              id="activity-search"
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Search Patients, actions, or details..."
              className="w-full pl-10 pr-4 sm:pr-14 py-2.5 bg-white border border-slate-300 rounded-xl text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary shadow-sm transition"
            />
            <span className="absolute inset-y-0 right-0 pr-3 hidden sm:flex items-center pointer-events-none" aria-hidden>
              <kbd className="px-1.5 py-0.5 text-[10px] font-semibold text-slate-400 bg-slate-100 border border-slate-300 rounded font-sans">
                {IS_MAC ? '⌘K' : 'Ctrl K'}
              </kbd>
            </span>
          </div>

          <div ref={filterRef} className="relative shrink-0" data-purpose="filter-dropdown-container">
            <button
              type="button"
              id="filterButton"
              title="Filter & Sort"
              aria-label="Filter & Sort"
              aria-haspopup="menu"
              aria-expanded={filterOpen}
              onClick={() => setFilterOpen((o) => !o)}
              className={`p-2.5 bg-white border rounded-xl shadow-sm transition-colors flex items-center justify-center group touch-target ${
                filterOpen ? 'border-primary bg-brand-50/50 text-primary' : 'border-slate-300 text-slate-600 hover:border-primary hover:bg-brand-50/50 hover:text-primary'
              }`}
            >
              <svg className="w-5 h-5 transition-colors" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                />
              </svg>
            </button>
            {filterOpen && (
              <div
                role="menu"
                aria-labelledby="filterButton"
                className="absolute right-0 mt-2 w-48 bg-white rounded-xl shadow-xl border border-slate-200/90 py-1.5 z-40"
              >
                <div className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-100">
                  Sort &amp; Filter By
                </div>
                {SORTS.map((opt) => {
                  const active = sort === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      onClick={() => {
                        setSort(opt.key);
                        setPage(1);
                        setFilterOpen(false);
                      }}
                      className={`w-full text-left px-3.5 py-2 text-sm flex items-center justify-between group transition-colors ${
                        active ? 'text-primary bg-brand-50/70 font-semibold' : 'text-slate-700 hover:bg-brand-50 hover:text-primary'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span className={active ? '' : 'font-medium'}>{opt.label}</span>
                        {active ? (
                          <span className="text-[10px] bg-brand-100 text-primary-dark px-1.5 py-0.5 rounded font-bold">{opt.hint}</span>
                        ) : (
                          <span className="text-xs text-slate-400">{opt.hint}</span>
                        )}
                      </span>
                      <svg
                        className={`w-4 h-4 ${active ? 'text-primary' : 'text-slate-400 group-hover:text-primary'}`}
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        aria-hidden
                      >
                        {opt.icon}
                      </svg>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center justify-end gap-2 self-end 2xl:self-center shrink-0">
          <span className="text-xs text-slate-500 font-medium">Timeline:</span>
          <div className="inline-flex rounded-lg p-0.5 bg-slate-200/70 text-xs font-medium" role="group" aria-label="Timeline">
            {RANGES.map((entry) => (
              <button
                key={entry.key}
                type="button"
                aria-pressed={range === entry.key}
                onClick={() => {
                  setRange(entry.key);
                  setPage(1);
                }}
                className={`px-2.5 py-1 rounded-md whitespace-nowrap transition ${
                  range === entry.key ? 'bg-white text-slate-900 shadow-sm font-semibold' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {entry.label}
              </button>
            ))}
          </div>
          <a
            href={`/api/audit-logs/export.csv?${exportParams}`}
            title="Export CSV"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-600 hover:border-primary hover:text-primary shadow-sm transition"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
              <path d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
            </svg>
            Export
          </a>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}

      {/* Activity logs table card */}
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-sm overflow-hidden" data-purpose="activity-table-card">
        <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Activity logs (scrollable)">
          <table className={`w-full min-w-[720px] text-left border-collapse transition-opacity ${loading && data ? 'opacity-60' : ''}`} id="activity-logs-table">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80">
                {[
                  ['Time / Date', 'w-[18%] whitespace-nowrap'],
                  ['Action', 'w-[20%] whitespace-nowrap'],
                  ['Patient', 'w-[22%] whitespace-nowrap'],
                  ['Details', 'w-[28%]'],
                  ['Status', 'w-[12%] whitespace-nowrap text-center'],
                ].map(([h, cls]) => (
                  <th key={h} scope="col" className={`py-2.5 px-4 2xl:px-5 text-[11px] font-semibold tracking-wider text-slate-500 uppercase text-left ${cls}`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {loading && !data && (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-slate-400">
                    Loading activity logs…
                  </td>
                </tr>
              )}
              {data && data.logs.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-slate-500">
                    {query.trim() ? 'No activity matches your search.' : 'No activity in this period.'}
                  </td>
                </tr>
              )}
              {data?.logs.map((row) => {
                const at = parseTs(row.createdAt);
                const status = statusOf(row.action);
                const label = row.label === row.action ? humanize(row.action) : row.label;
                const name = row.patient ? (row.patient.name ?? 'Unknown patient') : row.actor;
                const tint = row.patient ? tintFor(AVATAR_TINTS, row.patient.id) : 'bg-slate-100 text-slate-500';
                const detail = describe(row);
                return (
                  <tr key={row.id} className="hover:bg-slate-50/60 transition-colors group">
                    <td className="py-2.5 px-4 2xl:px-5 whitespace-nowrap">
                      <div className="text-xs font-semibold text-slate-800">
                        {at.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', year: '2-digit' })}
                      </div>
                      <div className="text-[11px] text-slate-400 font-normal leading-tight">
                        {at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 2xl:px-5 whitespace-nowrap">
                      <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-700">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${DOT_COLORS[row.label] ?? 'bg-slate-400'}`} />
                        {label}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 2xl:px-5 whitespace-nowrap">
                      <div className="flex items-center gap-2.5">
                        <div className={`w-7 h-7 rounded-full flex items-center justify-center font-bold text-[11px] shrink-0 ${tint}`}>
                          {initials(name) || '—'}
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-900 group-hover:text-primary transition-colors leading-tight truncate max-w-[180px]">
                            {name}
                          </div>
                          <div className="text-[11px] text-slate-400 leading-tight">
                            {row.patient
                              ? row.patient.code
                                ? `ID: ${row.patient.code}`
                                : 'ID pending'
                              : row.actorRole
                                ? humanize(row.actorRole)
                                : 'System'}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="py-2.5 px-4 2xl:px-5 text-xs text-slate-600 max-w-0" title={detail}>
                      <div className="truncate max-w-md">{detail}</div>
                    </td>
                    <td className="py-2.5 px-4 2xl:px-5 text-center whitespace-nowrap">
                      <span
                        className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border shadow-[0_1px_2px_rgba(0,0,0,0.02)] ${STATUS_STYLES[status]}`}
                      >
                        {status}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Pagination footer */}
        <div className="px-5 py-3 border-t border-slate-100 bg-slate-50/50 flex flex-col sm:flex-row items-center justify-between gap-3" data-purpose="pagination-footer">
          <span className="text-xs text-slate-500 font-medium">
            Showing{' '}
            <span className="font-semibold text-slate-700">{data && data.total > 0 ? (data.page - 1) * data.pageSize + 1 : 0}</span>–
            <span className="font-semibold text-slate-700">{data ? Math.min(data.page * data.pageSize, data.total) : 0}</span> of{' '}
            <span className="font-semibold text-slate-700">{data?.total ?? 0}</span> activity logs
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-600 hover:text-slate-900 hover:border-slate-300 disabled:opacity-50 disabled:text-slate-400 disabled:hover:border-slate-200 transition"
            >
              Previous
            </button>
            {pageWindow(page, totalPages).map((n) => (
              <button
                key={n}
                type="button"
                aria-current={n === page ? 'page' : undefined}
                onClick={() => setPage(n)}
                className={`w-7 h-7 rounded-lg text-xs flex items-center justify-center transition ${
                  n === page
                    ? 'bg-primary text-white font-semibold shadow-sm'
                    : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100 font-medium'
                }`}
              >
                {n}
              </button>
            ))}
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
              className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-600 hover:text-slate-900 hover:border-slate-300 disabled:opacity-50 disabled:text-slate-400 disabled:hover:border-slate-200 transition"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
