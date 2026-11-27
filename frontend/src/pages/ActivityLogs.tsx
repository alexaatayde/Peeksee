import { useCallback, useEffect, useRef, useState } from 'react';
import { IS_MAC } from '../components/SearchSortBar';
import { ApiError, get } from '../lib/api';
import { IcDownload, IcSearch } from '../components/admin/icons';
import { Note, Panel } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead, Pagination } from '../components/hw/ui';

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
  Success: 'b-ok',
  Completed: 'b-neu',
  Cancelled: 'b-warn',
  Failed: 'b-alert',
} as const;

/** Outcome derived from the recorded action itself. */
function statusOf(action: string): keyof typeof STATUS_STYLES {
  if (/(_failed|_denied|failed)$/.test(action)) return 'Failed';
  if (action.endsWith('cancelled')) return 'Cancelled';
  if (action.endsWith('.completed')) return 'Completed';
  return 'Success';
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
    <div className="hw-page" data-purpose="activity-logs-workspace">
      <PageHead
        title="Activity Logs"
        sub="Read-only audit trail of patient, screening and sign-in activity."
        action={
          <a href={`/api/audit-logs/export.csv?${exportParams}`} title="Export CSV" className="btn2">
            <IcDownload />
            Export CSV
          </a>
        }
      />

      {error && <Note role="alert">{error}</Note>}

      <Panel labelledBy="logs-h">
        <h2 id="logs-h" className="sr-only">
          Activity log entries
        </h2>
        <div className="hw-bar" data-purpose="search-filter-toolbar">
          <label className="hw-search" htmlFor="activity-search">
            <IcSearch />
            <span className="sr-only">Search patients, actions, or details</span>
            <input
              ref={searchRef}
              id="activity-search"
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Search patients, actions or details"
            />
            <kbd className="hidden sm:inline" aria-hidden="true">
              {IS_MAC ? '⌘K' : 'Ctrl K'}
            </kbd>
          </label>
          <div className="seg" role="group" aria-label="Timeline">
            {RANGES.map((entry) => (
              <button
                key={entry.key}
                type="button"
                aria-pressed={range === entry.key}
                onClick={() => {
                  setRange(entry.key);
                  setPage(1);
                }}
              >
                {entry.label}
              </button>
            ))}
          </div>
          <span className="sp" />
          <div ref={filterRef} style={{ position: 'relative' }} data-purpose="filter-dropdown-container">
            <button
              type="button"
              id="filterButton"
              title="Filter & Sort"
              aria-label="Filter & Sort"
              aria-haspopup="menu"
              aria-expanded={filterOpen}
              onClick={() => setFilterOpen((o) => !o)}
              className="btn2"
            >
              <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 6h18M6 12h12M10 18h4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
              </svg>
              Sort: {SORTS.find((o) => o.key === sort)?.label}
            </button>
            {filterOpen && (
              <div
                role="menu"
                aria-labelledby="filterButton"
                className="absolute right-0 top-full mt-2 w-56 bg-white rounded-[18px] shadow-pk-menu border border-pk-border p-1.5 z-40"
              >
                <div className="px-3 pt-1.5 pb-1 text-xs font-semibold tracking-[0.06em] text-pk-muted uppercase">Sort &amp; Filter By</div>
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
                      className={`w-full min-h-[44px] text-left px-3 rounded-full text-sm flex items-center justify-between transition ${
                        active ? 'bg-pk-fill text-pk-ink font-medium' : 'text-pk-nav hover:bg-pk-hover hover:text-pk-ink'
                      }`}
                    >
                      <span>{opt.label}</span>
                      <span className="text-xs text-pk-muted">{opt.hint}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="tw" tabIndex={0} role="region" aria-label="Activity logs (scrollable)" data-purpose="activity-table-card">
          <table className="rtbl" style={{ minWidth: 820, opacity: loading && data ? 0.6 : 1 }} id="activity-logs-table">
            <thead>
              <tr>
                <th scope="col">Time / Date</th>
                <th scope="col">Action</th>
                <th scope="col">Patient</th>
                <th scope="col">Details</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState title="Loading activity logs…" role="status" />
                  </td>
                </tr>
              )}
              {data && data.logs.length === 0 && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState title={query.trim() ? 'No activity matches your search.' : 'No activity in this period.'} />
                  </td>
                </tr>
              )}
              {data?.logs.map((row) => {
                const at = parseTs(row.createdAt);
                const status = statusOf(row.action);
                const label = row.label === row.action ? humanize(row.action) : row.label;
                const name = row.patient ? (row.patient.name ?? 'Unknown patient') : row.actor;
                const detail = describe(row);
                return (
                  <tr key={row.id}>
                    <td className="num">
                      <span className="t1" style={{ display: 'block', fontSize: 14 }}>
                        {at.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric', year: '2-digit' })}
                      </span>
                      <span className="t2">{at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <span className="inline-flex items-center gap-2 text-sm">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${DOT_COLORS[row.label] ?? 'bg-slate-400'}`} aria-hidden="true" />
                        {label}
                      </span>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <div className="cell2">
                        <Avatar name={initials(name) ? name : '—'} />
                        <div style={{ minWidth: 0 }}>
                          <span className="t1" style={{ display: 'block', fontSize: 14, maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {name}
                          </span>
                          <span className="t2">
                            {row.patient
                              ? row.patient.code
                                ? `ID: ${row.patient.code}`
                                : 'ID pending'
                              : row.actorRole
                                ? humanize(row.actorRole)
                                : 'System'}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td className="t2" title={detail} style={{ maxWidth: 320 }}>
                      <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{detail}</div>
                    </td>
                    <td>
                      <span className={`bd ${STATUS_STYLES[status]}`}>{status}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div data-purpose="pagination-footer">
          <Pagination
            page={page}
            totalPages={totalPages}
            total={data?.total ?? 0}
            pageSize={data?.pageSize ?? PAGE_SIZE}
            noun="activity logs"
            onPage={setPage}
          />
        </div>
      </Panel>
    </div>
  );
}
