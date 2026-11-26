import { useCallback, useEffect, useState } from 'react';
import { StatusBadge } from '../components/Badges';
import { PatientReportModal } from '../components/PatientReportModal';
import { SearchSortBar, type SortOption } from '../components/SearchSortBar';
import { ApiError, get } from '../lib/api';
import type { ReportListResponse, ReportListRow } from '../lib/types';
import { Note, Panel } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead, Pagination } from '../components/hw/ui';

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

/** Kept here for older imports; the helper lives in lib/pagination. */
export { pageItems } from '../lib/pagination';

/** Patient Reports: every non-cancelled screening as a Screening Report
 *  row — Released, or Pending Review until staff release it. Search, sort, status pills and pagination are
 *  server-side over real screening data. */
export function Reports() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<StatusKey>('');
  const [sort, setSort] = useState<SortKey>('date');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ReportListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Open and Process Review both show the report modal; the modal links on
  // to the review session for unreleased screenings.
  const [openId, setOpenId] = useState<number | null>(null);
  const closeModal = useCallback(() => setOpenId(null), []);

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

  const chips: { key: StatusKey; label: string; n: number | undefined }[] = [
    { key: '', label: 'All', n: counts?.all },
    { key: 'pending', label: 'Pending Review', n: counts?.pending },
    { key: 'released', label: 'Released', n: counts?.released },
  ];

  return (
    <div className="hw-page">
      <PageHead
        title="Patient Reports"
        sub="Screening Reports for every session. Open a report to review, release or download it."
      />

      <Panel labelledBy="reports-h">
        <h2 id="reports-h" className="sr-only">
          Screening Reports
        </h2>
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
        >
          <div className="chips" role="group" aria-label="Report status" data-purpose="status-pills">
            {chips.map((c) => (
              <button
                key={c.key || 'all'}
                type="button"
                aria-pressed={status === c.key}
                onClick={() => selectStatus(c.key)}
                className={status === c.key ? 'fchip on' : 'fchip'}
              >
                {c.label}
                <span className="num" style={{ marginLeft: 8, opacity: 0.75 }}>
                  {c.n ?? '–'}
                </span>
              </button>
            ))}
          </div>
        </SearchSortBar>

        {error && (
          <div style={{ marginBottom: 16 }}>
            <Note role="alert">{error}</Note>
          </div>
        )}

        <div className="tw" data-purpose="table-wrapper" tabIndex={0} role="region" aria-label="Patient reports table (scrollable)">
          <table className="rtbl" style={{ minWidth: 600 }}>
            <thead>
              <tr>
                <th scope="col">Patient</th>
                <th scope="col">Patient ID</th>
                <th scope="col">Date</th>
                <th scope="col">Time</th>
                <th scope="col">Status</th>
                <th scope="col" className="end">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {loading && !data && (
                <tr>
                  <td colSpan={6}>
                    <EmptyState title="Loading patient reports…" role="status" />
                  </td>
                </tr>
              )}
              {!loading && data && rows.length === 0 && (
                <tr>
                  <td colSpan={6}>
                    <EmptyState
                      title="No patient reports found"
                      hint={q || status ? 'Adjust the search or status filter.' : 'Reports appear here once a screening session is started.'}
                    />
                  </td>
                </tr>
              )}
              {rows.map((r) => {
                const done = r.status === 'released';
                return (
                  <tr key={r.id}>
                    <td>
                      <div className="cell2">
                        <Avatar name={r.patientName} />
                        <span className="t1" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {r.patientName}
                        </span>
                      </div>
                    </td>
                    <td className="mono">{r.patientCode ?? '—'}</td>
                    <td className="num">{formatDate(r.createdAt)}</td>
                    <td className="num t2">{timeWindow(r)}</td>
                    <td>
                      {done ? <StatusBadge status="released" label="Released" /> : <StatusBadge status="pending_review" label="Pending Review" />}
                    </td>
                    <td className="end">
                      <button
                        type="button"
                        title={done ? 'Open the Screening Report' : 'Open for review'}
                        aria-label={`${done ? 'View patient report' : 'Process review'} for ${r.patientName}`}
                        onClick={() => setOpenId(r.id)}
                        className={done ? 'btn2 sm' : 'btn3 sm'}
                      >
                        Open
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <Pagination
          page={page}
          totalPages={totalPages}
          total={data?.total ?? 0}
          pageSize={data?.pageSize ?? PAGE_SIZE}
          noun="reports"
          onPage={setPage}
        />
      </Panel>
      {openId !== null && <PatientReportModal screeningId={openId} onClose={closeModal} onChanged={() => void load()} />}
    </div>
  );
}
