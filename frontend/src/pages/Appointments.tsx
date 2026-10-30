import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { SearchSortBar, type SortOption } from '../components/SearchSortBar';
import { ApiError, get } from '../lib/api';
import type { AppointmentListResponse, AppointmentRow } from '../lib/types';
import { AVATAR_TINTS, initialsOf, pageItems, parseDbDate } from './Reports';
import { tintFor } from '../lib/avatarTint';

const PAGE_SIZE = 8;

type SortKey = 'date' | 'name' | 'code';

const SORT_OPTIONS: SortOption<SortKey>[] = [
  {
    key: 'name',
    label: 'A-Z',
    hint: 'Name',
    icon: 'M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12',
  },
  {
    key: 'code',
    label: 'ID',
    hint: 'P001...',
    icon: 'M7 20l4-16m2 16l4-16M6 9h14M4 15h14',
  },
  {
    key: 'date',
    label: 'Date',
    hint: 'Upcoming',
    icon: 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z',
  },
];

const CALENDAR_PATH = 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z';
const EDIT_PATH =
  'M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z';

/** "10:30AM" — the compact form the Stitch table uses. */
function formatTime(value: string): string {
  return parseDbDate(value).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', '');
}

function timeWindow(row: AppointmentRow): string {
  const start = formatTime(row.scheduledAt);
  return row.endsAt ? `${start} - ${formatTime(row.endsAt)}` : start;
}

/** Appointments (Stitch `peeksee_appointments`): search + sort filter at the
 *  top of the card (matching Patient Reports), above a paginated appointment table. Rows come from `GET /api/appointments`; until
 *  the appointments API exists on this unit the table shows an empty state. */
export function Appointments() {
  const navigate = useNavigate();

  const [q, setQ] = useState('');
  const [sort, setSort] = useState<SortKey>('date');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<AppointmentListResponse | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(PAGE_SIZE),
        sort,
      });
      if (q.trim()) params.set('q', q.trim());
      setData(await get<AppointmentListResponse>(`/api/appointments?${params}`));
      setUnavailable(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // Appointments API not deployed yet — show an empty schedule, not an error.
        setUnavailable(true);
        setData({ appointments: [], total: 0, page: 1, pageSize: PAGE_SIZE });
      } else {
        setError(err instanceof ApiError ? err.message : 'Unable to load appointments');
      }
    } finally {
      setLoading(false);
    }
  }, [q, sort, page]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250); // debounce search
    return () => clearTimeout(timer);
  }, [load]);

  const rows = data?.appointments ?? [];
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="mx-auto space-y-3.5 w-full">
      {/* Appointments card */}
      <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-4 sm:p-6">
        <SearchSortBar
          id="appointment-search"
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

        <div className="mt-3.5 flex items-center justify-between">
          <h2 className="text-base font-bold tracking-tight text-slate-900">Appointments</h2>
        </div>

        {error && (
          <p
            role="alert"
            className="mt-3.5 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5"
          >
            {error}
          </p>
        )}

        <div
          className="border border-slate-200/80 rounded-xl bg-white shadow-xs mt-3.5 overflow-hidden"
          data-purpose="table-wrapper"
        >
          <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Appointments table (scrollable)">
            <table className="w-full min-w-[560px] text-left border-collapse text-xs table-fixed">
              <colgroup>
                <col className="w-[15%]" />
                <col className="w-[32%]" />
                <col className="w-[18%]" />
                <col className="w-[23%]" />
                <col className="w-[12%]" />
              </colgroup>
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 font-semibold text-slate-500 text-[10px] uppercase tracking-wider">
                  {['Patient ID', 'Patient Name', 'Date', 'Time', 'Action'].map((h) => (
                    <th
                      key={h}
                      scope="col"
                      className={`py-2 px-4 font-semibold align-middle whitespace-nowrap tracking-wider uppercase ${
                        h === 'Patient Name' ? 'text-left' : 'text-center'
                      }`}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700 font-normal">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50/80 transition-colors group">
                    <td className="py-2 px-4 font-mono font-semibold text-slate-700 text-center align-middle text-xs truncate">
                      {r.patientCode ?? '—'}
                    </td>
                    <td className="py-2 px-4 align-middle">
                      <div className="flex items-center gap-2 min-w-0">
                        <div
                          className={`w-6 h-6 rounded-full font-bold flex items-center justify-center text-[10px] shrink-0 ${
                            tintFor(AVATAR_TINTS, r.patientId)
                          }`}
                        >
                          {initialsOf(r.patientName)}
                        </div>
                        <span className="truncate text-xs font-semibold text-slate-800">{r.patientName}</span>
                      </div>
                    </td>
                    <td className="py-2 px-4 text-slate-500 text-center align-middle text-xs font-medium whitespace-nowrap">
                      {parseDbDate(r.scheduledAt).toLocaleDateString('en-US')}
                    </td>
                    <td className="py-2 px-4 text-slate-500 text-center align-middle text-xs font-medium whitespace-nowrap">
                      {timeWindow(r)}
                    </td>
                    <td className="py-2 px-4 text-center align-middle">
                      <div className="flex items-center justify-center gap-1">
                        <button
                          type="button"
                          title="Edit note"
                          aria-label={`Open patient record for ${r.patientName}`}
                          onClick={() => navigate(`/patients/${r.patientId}`)}
                          className="w-6 h-6 rounded-lg text-slate-400 hover:text-sky-700 hover:bg-sky-50 transition inline-flex items-center justify-center p-1 touch-target"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path d={EDIT_PATH} strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          title="Schedule appointment"
                          aria-label={`Reschedule appointment for ${r.patientName}`}
                          disabled
                          className="w-6 h-6 rounded-lg text-slate-400 hover:text-sky-700 hover:bg-sky-50 transition inline-flex items-center justify-center p-1 touch-target disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-slate-400"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path d={CALENDAR_PATH} strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
                          </svg>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* Status messages sit outside the scroll region so they stay readable on phones */}
          {loading && !data && <p className="py-10 text-center text-xs text-slate-400">Loading appointments…</p>}
          {!loading && data && rows.length === 0 && (
            <div className="py-10 px-4 text-center">
              <p className="text-sm font-semibold text-slate-700">No appointments found</p>
              <p className="text-xs text-slate-500 mt-1">
                {unavailable
                  ? 'Appointment booking is not enabled on this unit yet.'
                  : q
                    ? 'Adjust the search to find an appointment.'
                    : 'Booked and walk-in appointments appear here.'}
              </p>
            </div>
          )}
        </div>

        {/* Pagination */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-500 px-1 py-2.5 mt-2">
          <span className="font-medium">
            Showing{' '}
            <strong className="text-slate-800 font-semibold">
              {data && data.total > 0 ? (data.page - 1) * data.pageSize + 1 : 0}-
              {data ? Math.min(data.page * data.pageSize, data.total) : 0}
            </strong>{' '}
            of <strong className="text-slate-800 font-semibold">{data?.total ?? 0}</strong> patients
          </span>
          <nav aria-label="Pagination" className="flex items-center flex-wrap gap-1.5">
            <button
              className="px-2.5 py-1 rounded-lg border bg-white hover:bg-sky-50 font-medium transition text-xs leading-none inline-flex items-center justify-center shadow-xs disabled:opacity-40 disabled:hover:bg-white touch-target"
              style={{
                borderColor: 'rgba(24,86,153,0.35)',
                color: 'rgb(24,86,153)',
              }}
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous
            </button>
            {pageItems(page, totalPages).map((n, i) =>
              n === 'gap' ? (
                <span key={`gap-${i}`} className="w-5 h-6 flex items-center justify-center text-xs text-slate-400" aria-hidden>
                  ...
                </span>
              ) : (
                <button
                  key={n}
                  type="button"
                  aria-current={n === page ? 'page' : undefined}
                  onClick={() => setPage(n)}
                  className={`w-6 h-6 rounded-lg flex items-center justify-center text-xs transition leading-none touch-target ${
                    n === page
                      ? 'text-white font-semibold bg-[#185699] shadow-xs'
                      : 'hover:bg-slate-100 text-slate-600 font-medium'
                  }`}
                >
                  {n}
                </button>
              ),
            )}
            <button
              className="px-2.5 py-1 rounded-lg text-white font-medium transition-colors text-xs leading-none inline-flex items-center justify-center shadow-sm bg-[#185699] hover:bg-[#154c84] disabled:opacity-40 touch-target"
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
