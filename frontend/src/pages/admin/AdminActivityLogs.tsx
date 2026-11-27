import { useCallback, useEffect, useMemo, useState } from 'react';
import { IcDownload, IcList } from '../../components/admin/icons';
import {
  DataTable,
  FilterChips,
  formatLogTime,
  initialsOf,
  Note,
  PageTop,
  PanelHeader,
  roleLabel,
  TableRow,
  useDebounced,
} from '../../components/admin/ui';
import { ApiError, get } from '../../lib/api';
import type { AuditLogEntry, AuditLogResponse } from '../../lib/types';

const COLUMNS = '1.1fr 1.4fr 1fr 1.7fr 1fr';
const PAGE_SIZE = 50;

/** Action select → server category (routes/audit-logs.ts ACTION_CATEGORIES). */
const ACTIONS = [
  { value: '', label: 'All actions' },
  { value: 'auth', label: 'Login / logout' },
  { value: 'patient_registered', label: 'Patient registered' },
  { value: 'screening_released', label: 'Screening released' },
  { value: 'report_printed', label: 'Report printed' },
  { value: 'user_changed', label: 'User changed' },
  { value: 'password_reset', label: 'Password reset' },
];

type RoleFilter = 'all' | 'superadmin' | 'admin' | 'healthworker';
const ROLES: { value: RoleFilter; label: string }[] = [
  { value: 'all', label: 'All roles' },
  { value: 'superadmin', label: 'SuperAdmin' },
  { value: 'admin', label: 'Admin' },
  { value: 'healthworker', label: 'Health Worker' },
];

/**
 * SuperAdmin Activity Logs (screens/ActivityLogs.html): the append-only audit
 * trail with user / action / date / role filters and CSV export of the same
 * slice. Read-only. (Admins keep their clinic Activity Logs at /activity-logs.)
 */
export function AdminActivityLogs() {
  const [userText, setUserText] = useState('');
  const user = useDebounced(userText.trim());
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [role, setRole] = useState<RoleFilter>('all');
  const [logs, setLogs] = useState<AuditLogEntry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const filterQuery = useMemo(() => {
    const p = new URLSearchParams();
    if (user) p.set('user', user);
    if (action) p.set('action', action);
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    if (role !== 'all') p.set('role', role);
    return p.toString();
  }, [user, action, from, to, role]);

  const fetchPage = useCallback(
    (n: number) => get<AuditLogResponse>(`/api/audit-logs?${filterQuery}${filterQuery ? '&' : ''}page=${n}&pageSize=${PAGE_SIZE}`),
    [filterQuery],
  );

  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetchPage(1)
      .then((res) => {
        if (cancelled) return;
        setLogs(res.logs);
        setTotal(res.total);
        setPage(1);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Unable to load the activity logs');
      });
    return () => {
      cancelled = true;
    };
  }, [fetchPage]);

  async function loadMore() {
    setLoadingMore(true);
    try {
      const res = await fetchPage(page + 1);
      setLogs((prev) => [...(prev ?? []), ...res.logs]);
      setTotal(res.total);
      setPage(page + 1);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load more entries');
    } finally {
      setLoadingMore(false);
    }
  }

  const dateError = from && to && from > to ? '“From” must be on or before “To”.' : null;

  return (
    <>
      <PageTop
        crumb="Audit / Activity Logs"
        title="Activity Logs"
        sub="Every action by every user. Append-only — entries can't be edited or deleted."
        action={
          <a className="btn2" href={`/api/audit-logs/export.csv${filterQuery ? `?${filterQuery}` : ''}`} download>
            <IcDownload />
            Export CSV
          </a>
        }
      />

      <section className="fillp" aria-label="Filters">
        {/* Four columns on desktop (as designed); wraps on narrow screens. */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 16 }}>
          <div className="fld">
            <label htmlFor="l-user">User</label>
            <input className="inp" id="l-user" placeholder="Any user" value={userText} onChange={(e) => setUserText(e.target.value)} />
          </div>
          <div className="fld">
            <label htmlFor="l-act">Action</label>
            <select className="inp" id="l-act" value={action} onChange={(e) => setAction(e.target.value)}>
              {ACTIONS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
          </div>
          <div className="fld">
            <label htmlFor="l-from">From</label>
            <input className="inp" id="l-from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="fld">
            <label htmlFor="l-to">To</label>
            <input className="inp" id="l-to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
        <div style={{ marginTop: 16 }}>
          <FilterChips label="Filter by role" options={ROLES} value={role} onChange={setRole} />
        </div>
      </section>

      {(error || dateError) && <Note role="alert">{dateError ?? error}</Note>}

      <section className="panel" aria-labelledby="h-log">
        <PanelHeader id="h-log" icon={<IcList />} title="Log entries">
          {logs && <span className="chip">{total === 1 ? '1 entry' : `${total} entries`}</span>}
        </PanelHeader>
        <DataTable columns={COLUMNS} minWidth={880} headers={['Time', 'User', 'Role', 'Action', 'Target']}>
          {!logs && !error && <p className="t2" style={{ margin: '8px 18px' }}>Loading entries…</p>}
          {logs?.length === 0 && <p className="t2" style={{ margin: '8px 18px' }}>No entries match these filters.</p>}
          {logs?.map((l) => (
            <TableRow key={l.id} columns={COLUMNS} style={{ minHeight: 56 }}>
              <span className="t2">{formatLogTime(l.createdAt)}</span>
              <span className="cell2">
                <span className="av sm">{initialsOf(l.actor)}</span>
                <span className="t1">{l.actor}</span>
              </span>
              <span className="t2">{roleLabel(l.actorRole) || '—'}</span>
              <span>{l.text.action}</span>
              <span className="mono">{l.text.target ?? '—'}</span>
            </TableRow>
          ))}
        </DataTable>
        {logs && logs.length < total && (
          <div style={{ display: 'flex', justifyContent: 'center', marginTop: 16 }}>
            <button className="btn2" type="button" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : `Show more (${total - logs.length} left)`}
            </button>
          </div>
        )}
      </section>
    </>
  );
}
