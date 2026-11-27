import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, get } from '../lib/api';
import { IcSearch } from '../components/admin/icons';
import { Note, Panel } from '../components/admin/ui';
import { EmptyState, PageHead, Pagination } from '../components/hw/ui';
import '../styles/hw.css';

/**
 * My Activity (audit M6): the signed-in Health Worker's own recorded actions
 * from GET /api/audit-logs/mine. The server decides whose entries these are
 * (the session's user); nothing here can ask for anyone else's. Read-only.
 * "Today" and the From/To dates are the clinic's calendar days (M4).
 */

type RangeKey = 'all' | 'today' | '7d' | 'month';

export interface MyActivityRow {
  id: number;
  action: string;
  label: string;
  text: { action: string; target: string | null };
  category: string;
  categoryLabel: string;
  outcome: 'failed' | 'conflict' | 'cancelled' | 'withdrawn' | 'discarded' | null;
  patient: { id: string; code: string | null } | null;
  createdAt: string;
}

interface MyActivityResponse {
  activities: MyActivityRow[];
  categories: { key: string; label: string }[];
  total: number;
  page: number;
  pageSize: number;
}

const PAGE_SIZE = 15;

const RANGES: { key: RangeKey; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'today', label: 'Today' },
  { key: '7d', label: '7 days' },
  { key: 'month', label: '30 days' },
];

const OUTCOME_LABEL: Record<NonNullable<MyActivityRow['outcome']>, { text: string; tone: string }> = {
  failed: { text: 'Failed', tone: 'b-off' },
  conflict: { text: 'Conflict', tone: 'b-off' },
  cancelled: { text: 'Cancelled', tone: 'b-neu' },
  withdrawn: { text: 'Withdrawn', tone: 'b-neu' },
  discarded: { text: 'Discarded', tone: 'b-neu' },
};

/** Stored UTC timestamps ("2026-11-16 09:30:00" or ISO) → Date. */
function parseTs(value: string): Date {
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

export function MyActivity() {
  const [query, setQuery] = useState('');
  const [range, setRange] = useState<RangeKey>('all');
  const [category, setCategory] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<MyActivityResponse | null>(null);
  const [categories, setCategories] = useState<{ key: string; label: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (query.trim()) params.set('q', query.trim());
    if (range !== 'all') params.set('range', range);
    if (category) params.set('category', category);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    try {
      const res = await get<MyActivityResponse>(`/api/audit-logs/mine?${params}`);
      setData(res);
      if (res.categories?.length) setCategories(res.categories);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load your activity.');
    } finally {
      setLoading(false);
    }
  }, [page, query, range, category, from, to]);

  useEffect(() => {
    const t = setTimeout(() => void load(), query ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, query]);

  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(1);
  };
  const filtered = Boolean(query.trim() || range !== 'all' || category || from || to);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="hw-page" data-purpose="my-activity-workspace">
      <PageHead title="My Activity" sub="Actions you have taken in PeekSee, newest first. Read-only." />

      {error && (
        <Note role="alert">
          {error}{' '}
          <button type="button" className="btn3" style={{ minHeight: 32, marginLeft: 8 }} onClick={() => void load()}>
            Retry
          </button>
        </Note>
      )}

      <Panel labelledBy="my-activity-h">
        <h2 id="my-activity-h" className="sr-only">
          Your activity
        </h2>
        <div className="hw-bar" data-purpose="search-filter-toolbar" style={{ flexWrap: 'wrap' }}>
          <label className="hw-search" htmlFor="my-activity-search">
            <IcSearch />
            <span className="sr-only">Search actions or Patient IDs</span>
            <input
              id="my-activity-search"
              type="text"
              value={query}
              onChange={(e) => reset(setQuery)(e.target.value)}
              placeholder="Search actions or Patient IDs"
            />
          </label>
          <div className="seg" role="group" aria-label="Timeline">
            {RANGES.map((entry) => (
              <button key={entry.key} type="button" aria-pressed={range === entry.key} onClick={() => reset(setRange)(entry.key)}>
                {entry.label}
              </button>
            ))}
          </div>
          <label className="fld" style={{ minWidth: 180 }}>
            <span className="sr-only">Category</span>
            <select className="inp" value={category} onChange={(e) => reset(setCategory)(e.target.value)} aria-label="Category">
              <option value="">All categories</option>
              {categories.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
              <option value="other">Other</option>
            </select>
          </label>
          <label className="fld">
            <span className="t2">From</span>
            <input className="inp" type="date" value={from} max={to || undefined} onChange={(e) => reset(setFrom)(e.target.value)} aria-label="From date" />
          </label>
          <label className="fld">
            <span className="t2">To</span>
            <input className="inp" type="date" value={to} min={from || undefined} onChange={(e) => reset(setTo)(e.target.value)} aria-label="To date" />
          </label>
          {filtered && (
            <button
              type="button"
              className="btn2"
              onClick={() => {
                setQuery('');
                setRange('all');
                setCategory('');
                setFrom('');
                setTo('');
                setPage(1);
              }}
            >
              Clear filters
            </button>
          )}
        </div>

        <div className="tw" tabIndex={0} role="region" aria-label="Your activity (scrollable)">
          <table className="rtbl" style={{ minWidth: 720, opacity: loading && data ? 0.6 : 1 }} aria-busy={loading || undefined}>
            <thead>
              <tr>
                <th scope="col">Time / Date</th>
                <th scope="col">Activity</th>
                <th scope="col">Category</th>
                <th scope="col">Patient</th>
                <th scope="col">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState title="Loading your activity…" role="status" />
                  </td>
                </tr>
              )}
              {!loading && !data && error && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState title="Your activity could not be loaded." />
                  </td>
                </tr>
              )}
              {data && data.activities.length === 0 && (
                <tr>
                  <td colSpan={5}>
                    <EmptyState title={filtered ? 'No activity matches these filters.' : 'No activity recorded yet.'} />
                  </td>
                </tr>
              )}
              {data?.activities.map((row) => {
                const at = parseTs(row.createdAt);
                const outcome = row.outcome ? OUTCOME_LABEL[row.outcome] : null;
                return (
                  <tr key={row.id}>
                    <td className="num">
                      <span className="t1" style={{ display: 'block', fontSize: 14 }}>
                        {at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}
                      </span>
                      <span className="t2">{at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span>
                    </td>
                    <td>
                      <span className="t1" style={{ fontSize: 14 }}>
                        {row.text.action}
                      </span>
                    </td>
                    <td className="t2" style={{ whiteSpace: 'nowrap' }}>
                      {row.categoryLabel}
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {row.patient ? (
                        <Link to={`/patients/${row.patient.id}`} className="more" style={{ minHeight: 0 }}>
                          {row.patient.code ?? 'ID pending'}
                        </Link>
                      ) : (
                        <span className="t2">—</span>
                      )}
                    </td>
                    <td>{outcome ? <span className={`bd ${outcome.tone}`}>{outcome.text}</span> : <span className="t2">—</span>}</td>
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
          noun="activities"
          onPage={setPage}
        />
      </Panel>
    </div>
  );
}
