import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { SearchSortBar, type SortOption } from '../components/SearchSortBar';
import { Note, Panel } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead, Pagination } from '../components/hw/ui';
import { ApiError, get } from '../lib/api';
import type { ReportListResponse } from '../lib/types';
import { parseDbDate } from './Reports';

const PAGE_SIZE = 8;

type StatusKey = 'open' | 'review' | 'released' | '';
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

const STATUS_KEYS: StatusKey[] = ['open', 'review', 'released', ''];

const SESSION_LABEL: Record<string, string> = {
  in_progress: 'In Progress',
  captured: 'In Progress',
  analyzed: 'In Progress',
  pending_review: 'Awaiting Review',
  released: 'Released',
};

/**
 * Screening Sessions (P4, Doctor / Specialist): the clinic's screening
 * sessions from GET /api/screenings (screening.view on the server), opening
 * on those still in progress. Each row opens the existing session screen,
 * where capture, analysis and finishing work as before. New sessions start
 * from a Confirmed appointment or a patient record (consent gate unchanged).
 */
export function ScreeningSessions() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('status');
  const status: StatusKey = raw === null ? 'open' : STATUS_KEYS.includes(raw as StatusKey) ? (raw as StatusKey) : '';
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<SortKey>('date');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ReportListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort });
      if (q.trim()) qs.set('q', q.trim());
      if (status) qs.set('status', status);
      const res = await get<ReportListResponse>(`/api/screenings?${qs}`);
      if (id === latest.current) setData(res);
    } catch (err) {
      if (id === latest.current) setError(err instanceof ApiError ? err.message : 'Unable to load screening sessions');
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, [q, status, sort, page]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250); // debounce search
    return () => clearTimeout(timer);
  }, [load]);

  const rows = data?.screenings ?? [];
  const counts = data?.counts;
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const chips: { key: StatusKey; label: string; n: number | undefined }[] = [
    { key: 'open', label: 'In progress', n: counts?.open },
    { key: 'review', label: 'Awaiting review', n: counts?.review },
    { key: 'released', label: 'Released', n: counts?.released },
    { key: '', label: 'All', n: counts?.all },
  ];
  const emptyTitle =
    status === 'open'
      ? 'No sessions in progress'
      : status === 'review'
        ? 'No sessions awaiting review'
        : status === 'released'
          ? 'No released sessions'
          : 'No screening sessions yet';

  return (
    <div className="hw-page">
      <PageHead
        title="Screening Sessions"
        sub="Resume a session in progress or open a finished one. Start new sessions from a confirmed appointment or a patient record."
        action={
          <Link className="btn" to="/appointments">
            Confirmed appointments
          </Link>
        }
      />

      <Panel labelledBy="sessions-h">
        <h2 id="sessions-h" className="sr-only">
          Screening sessions
        </h2>
        <SearchSortBar
          id="session-search"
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
          <div className="chips" role="group" aria-label="Session status">
            {chips.map((c) => (
              <button
                key={c.key || 'all'}
                type="button"
                aria-pressed={status === c.key}
                onClick={() => {
                  setParams({ status: c.key || 'all' }, { replace: true });
                  setPage(1);
                }}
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
            <Note role="alert">
              {error}{' '}
              <button type="button" className="btn2 sm" onClick={() => void load()} style={{ marginLeft: 8 }}>
                Retry
              </button>
            </Note>
          </div>
        )}

        <div className="tw" tabIndex={0} role="region" aria-label="Screening sessions table (scrollable)" aria-busy={loading || undefined}>
          <table className="rtbl" style={{ minWidth: 600 }}>
            <thead>
              <tr>
                <th scope="col">Patient</th>
                <th scope="col">Patient ID</th>
                <th scope="col">Started</th>
                <th scope="col">Status</th>
                <th scope="col" className="end">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {loading && !data && !error && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState title="Loading screening sessions…" role="status" />
                  </td>
                </tr>
              )}
              {data && rows.length === 0 && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState title={emptyTitle} hint={q ? 'Adjust the search.' : undefined} />
                  </td>
                </tr>
              )}
              {rows.map((r) => {
                const open = !['pending_review', 'released'].includes(r.status);
                return (
                  <tr key={r.id}>
                    <td>
                      <div className="cell2">
                        <Avatar name={r.patientName} />
                        <span className="t1">{r.patientName}</span>
                      </div>
                    </td>
                    <td className="mono">{r.patientCode ?? '—'}</td>
                    <td className="num t2">{parseDbDate(r.startedAt ?? r.createdAt).toLocaleString('en-US')}</td>
                    <td>
                      <StatusBadge status={r.status} label={SESSION_LABEL[r.status] ?? 'In Progress'} />
                    </td>
                    <td className="end">
                      <Link
                        to={`/screenings/${r.id}`}
                        className={open ? 'btn3 sm' : 'btn2 sm'}
                        aria-label={`${open ? 'Resume' : 'Open'} session for ${r.patientName}`}
                      >
                        {open ? 'Resume' : 'Open'}
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <Pagination page={page} totalPages={totalPages} total={data?.total ?? 0} pageSize={PAGE_SIZE} noun="sessions" onPage={setPage} />
      </Panel>
    </div>
  );
}
