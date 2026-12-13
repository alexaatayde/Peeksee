import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { IcPlus } from '../components/admin/icons';
import { Note, Panel } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead, Pagination } from '../components/hw/ui';
import { SearchSortBar, type SortOption } from '../components/SearchSortBar';
import { ApiError, get } from '../lib/api';
import { ageOf, type PatientListItem, type PatientListResponse } from '../lib/types';
import { parseDbDate } from './Reports';
import { useCan } from '../lib/useCan';

const PAGE_SIZE = 10;

type SortKey = 'created' | 'name' | 'code';
type StatusKey = '' | 'active' | 'archived';
type AccountKey = '' | 'linked' | 'not_linked' | 'none';

const SORT_OPTIONS: SortOption<SortKey>[] = [
  { key: 'created', label: 'Newest', hint: 'Registered', icon: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z' },
  { key: 'name', label: 'Name', hint: 'A–Z', icon: 'M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12' },
  { key: 'code', label: 'Patient ID', hint: 'PK01-P0001…', icon: 'M7 20l4-16m2 16l4-16M6 9h14M4 15h14' },
];

const STATUS_CHIPS: { key: StatusKey; label: string }[] = [
  { key: '', label: 'All' },
  { key: 'active', label: 'Active' },
  { key: 'archived', label: 'Archived' },
];

const ACCOUNT_OPTIONS: { key: AccountKey; label: string }[] = [
  { key: '', label: 'Any online account' },
  { key: 'linked', label: 'Linked' },
  { key: 'not_linked', label: 'Not linked' },
  { key: 'none', label: 'No account' },
];

const ACCOUNT_BADGE: Record<PatientListItem['account'], { label: string; tone: string }> = {
  linked: { label: 'Linked', tone: 'b-ok' },
  not_linked: { label: 'Not linked', tone: 'b-warn' },
  none: { label: 'No account', tone: 'b-mute' },
};

const pick = <T extends string>(value: string | null, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback;

/**
 * Clinic Patient List (audit H3): every patient record from GET /api/patients
 * with server-side search (name, Patient ID), status and online-account
 * filters, sorting and pagination. The search state lives in the URL, so
 * opening a record and coming back (browser Back or "Back to patients")
 * restores it.
 */
export function Patients() {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const status = pick<StatusKey>(params.get('status'), ['', 'active', 'archived'], '');
  const account = pick<AccountKey>(params.get('account'), ['', 'linked', 'not_linked', 'none'], '');
  const sort = pick<SortKey>(params.get('sort'), ['created', 'name', 'code'], 'created');
  const page = Math.max(1, Math.floor(Number(params.get('page'))) || 1);

  const [qInput, setQInput] = useState(q);
  const [data, setData] = useState<PatientListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the newest request may update the table (fast typing, quick filter changes).
  const latest = useRef(0);

  /** Merges changes into the URL (empty values dropped); filter changes go back to page 1. */
  const update = useCallback(
    (changes: Record<string, string | number | null>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [key, value] of Object.entries(changes)) {
            if (value === null || value === '' || (key === 'page' && value === 1)) next.delete(key);
            else next.set(key, String(value));
          }
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  // Typing: debounce, trim, and reset to page 1.
  useEffect(() => {
    const trimmed = qInput.trim();
    if (trimmed === q) return;
    const timer = setTimeout(() => update({ q: trimmed || null, page: null }), 250);
    return () => clearTimeout(timer);
  }, [qInput, q, update]);

  const load = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), sort });
      if (q) qs.set('q', q);
      if (status) qs.set('status', status);
      if (account) qs.set('account', account);
      const res = await get<PatientListResponse>(`/api/patients?${qs}`);
      if (id === latest.current) setData(res);
    } catch (err) {
      if (id === latest.current) setError(err instanceof ApiError ? err.message : 'Unable to load patients');
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, [q, status, account, sort, page]);

  useEffect(() => {
    void load();
  }, [load]);

  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // A page past the end (records removed meanwhile): go to the last page.
  useEffect(() => {
    if (data && total > 0 && page > totalPages) update({ page: totalPages });
  }, [data, total, page, totalPages, update]);

  const rows = data?.patients ?? [];
  // Registering walk-ins is front-desk work (P3).
  const canRegister = useCan('patients.register');
  const filtered = Boolean(q || status || account);
  const from = `${location.pathname}${location.search}`;

  return (
    <div className="hw-page">
      <PageHead
        title="Patients"
        sub="Find a patient to open their record, link their online account, record consent or start a screening."
        action={
          canRegister ? (
            <Link to="/patients/new" className="btn">
              <IcPlus />
              Register Patient
            </Link>
          ) : undefined
        }
      />
      <Panel>
        <SearchSortBar
          id="patient-search"
          value={qInput}
          onChange={setQInput}
          placeholder="Search by patient name or Patient ID"
          sort={sort}
          onSort={(key) => update({ sort: key === 'created' ? null : key, page: null })}
          options={SORT_OPTIONS}
        >
          <div className="chips" role="group" aria-label="Record status">
            {STATUS_CHIPS.map((c) => (
              <button
                key={c.key || 'all'}
                type="button"
                aria-pressed={status === c.key}
                onClick={() => update({ status: c.key || null, page: null })}
                className={status === c.key ? 'fchip on' : 'fchip'}
              >
                {c.label}
              </button>
            ))}
          </div>
          <label className="sr-only" htmlFor="patient-account">
            Online account
          </label>
          <select
            id="patient-account"
            className="inp"
            style={{ width: 'auto', minHeight: 44 }}
            value={account}
            onChange={(e) => update({ account: e.target.value || null, page: null })}
          >
            {ACCOUNT_OPTIONS.map((o) => (
              <option key={o.key || 'any'} value={o.key}>
                {o.label}
              </option>
            ))}
          </select>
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

        <p className="sr-only" role="status" aria-live="polite">
          {loading ? 'Loading patients' : `${total} ${total === 1 ? 'patient' : 'patients'}`}
        </p>

        <div className="tw" tabIndex={0} role="region" aria-label="Patients table (scrollable)" aria-busy={loading || undefined}>
          <table className="rtbl" style={{ minWidth: 640 }}>
            <thead>
              <tr>
                <th scope="col">Patient</th>
                <th scope="col">Patient ID</th>
                <th scope="col">Age · Sex</th>
                <th scope="col">Online account</th>
                <th scope="col">Status</th>
                <th scope="col">Registered</th>
                <th scope="col" className="end">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {loading && !data && (
                <tr>
                  <td colSpan={7}>
                    <EmptyState title="Loading patients…" role="status" />
                  </td>
                </tr>
              )}
              {!error && data && rows.length === 0 && (
                <tr>
                  <td colSpan={7}>
                    <EmptyState
                      title={filtered ? 'No patients match' : 'No patients yet'}
                      hint={
                        filtered ? (
                          <button
                            type="button"
                            className="more"
                            onClick={() => {
                              setQInput('');
                              update({ q: null, status: null, account: null, page: null });
                            }}
                          >
                            Clear search and filters
                          </button>
                        ) : (
                          'Use Register Patient to add the first record.'
                        )
                      }
                    />
                  </td>
                </tr>
              )}
              {rows.map((p) => (
                <tr key={p.id}>
                  <td>
                    <div className="cell2">
                      <Avatar name={p.full_name} />
                      <span className="t1" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {p.full_name}
                      </span>
                    </div>
                  </td>
                  <td className="mono">{p.patient_code ?? '—'}</td>
                  <td className="num" style={{ textTransform: 'capitalize' }}>
                    {ageOf(p.dob)} · {p.gender === 'unspecified' ? '—' : p.gender}
                  </td>
                  <td>
                    <span className={`bd ${ACCOUNT_BADGE[p.account].tone}`}>{ACCOUNT_BADGE[p.account].label}</span>
                  </td>
                  <td>
                    <StatusBadge status={p.status} />
                  </td>
                  <td className="num t2">{parseDbDate(p.created_at).toLocaleDateString()}</td>
                  <td className="end">
                    <Link
                      to={`/patients/${p.id}`}
                      state={{ from }}
                      className="btn2 sm"
                      aria-label={`Open record for ${p.full_name}`}
                    >
                      Open record
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <Pagination page={Math.min(page, totalPages)} totalPages={totalPages} total={total} pageSize={PAGE_SIZE} noun="patients" onPage={(n) => update({ page: n })} />
      </Panel>
    </div>
  );
}
