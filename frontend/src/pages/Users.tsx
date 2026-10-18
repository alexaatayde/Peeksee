import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { StatusBadge } from '../components/Badges';
import { ApiError, get, post } from '../lib/api';
import type { ManagedUser, UserListResponse } from '../lib/types';

const ROLE_PILLS = [
  { key: '', label: 'All' },
  { key: 'admin', label: 'Admins' },
  { key: 'healthworker', label: 'Healthworkers' },
  { key: 'patient', label: 'Patients' },
] as const;

/** SuperAdmin user management: approve/reject pending access requests,
 *  create Admins directly. (Gap screen — Stitch has no equivalent page;
 *  visual language follows the patients table.) */
export function Users() {
  const [roleFilter, setRoleFilter] = useState('');
  const [searchParams] = useSearchParams();
  // Deep links (e.g. from the notifications panel) may preselect the status filter.
  const [statusFilter, setStatusFilter] = useState(() => {
    const initial = searchParams.get('status') ?? '';
    return ['pending', 'active', 'disabled'].includes(initial) ? initial : '';
  });
  const [q, setQ] = useState('');
  const [data, setData] = useState<UserListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState({ role: 'admin', fullName: '', email: '', password: '' });
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const params = new URLSearchParams();
      if (roleFilter) params.set('role', roleFilter);
      if (statusFilter) params.set('status', statusFilter);
      if (q) params.set('q', q);
      setData(await get<UserListResponse>(`/api/users?${params}`));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load users');
    }
  }, [roleFilter, statusFilter, q]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250);
    return () => clearTimeout(timer);
  }, [load]);

  async function act(id: number, action: 'approve' | 'reject') {
    setBusy(id);
    setError(null);
    try {
      await post(`/api/users/${id}/${action}`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to ${action}`);
    } finally {
      setBusy(null);
    }
  }

  async function createUser() {
    setCreating(true);
    setFormError(null);
    try {
      await post('/api/users', form);
      setCreateOpen(false);
      setForm({ role: 'admin', fullName: '', email: '', password: '' });
      await load();
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : 'Unable to create the account');
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="mx-auto space-y-4 w-full max-w-7xl">
      <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-slate-100">
          <div>
            <h2 className="text-base font-bold tracking-tight text-slate-900">User Management</h2>
            <p className="text-xs text-slate-500 mt-0.5">Approve access requests, create Admins, manage accounts</p>
          </div>
          <div className="flex items-center gap-3">
            <label className="sr-only" htmlFor="user-search">
              Search users
            </label>
            <input
              id="user-search"
              className="px-3.5 py-2 bg-slate-50 text-xs text-slate-900 placeholder-slate-400 border border-slate-200/80 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500 transition min-w-[220px]"
              placeholder="Search by name or email"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#185699] hover:bg-[#154c84] text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path d="M12 4v16m8-8H4" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
              </svg>
              Create Account
            </button>
          </div>
        </div>

        <div className="mt-3.5 flex items-center gap-2 pb-3 overflow-x-auto">
          {ROLE_PILLS.map((pill) => (
            <button
              key={pill.key}
              type="button"
              onClick={() => setRoleFilter(pill.key)}
              className={`inline-flex items-center px-3 py-1.5 text-xs font-semibold transition leading-none shadow-sm rounded-full touch-target ${
                roleFilter === pill.key ? 'text-white bg-[#185699]' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              {pill.label}
            </button>
          ))}
          <span className="mx-1 text-slate-300">|</span>
          {[
            { key: '', label: 'Any status' },
            { key: 'pending', label: 'Pending' },
            { key: 'active', label: 'Active' },
            { key: 'disabled', label: 'Disabled' },
          ].map((pill) => (
            <button
              key={pill.key}
              type="button"
              onClick={() => setStatusFilter(pill.key)}
              className={`inline-flex items-center px-3 py-1.5 text-xs font-medium transition leading-none shadow-xs rounded-full touch-target ${
                statusFilter === pill.key ? 'bg-slate-800 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
              }`}
            >
              {pill.label}
            </button>
          ))}
        </div>

        {error && (
          <p role="alert" className="mb-3 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}

        <div className="overflow-x-auto border border-slate-200/80 rounded-xl bg-white shadow-xs" data-purpose="table-wrapper">
          <table className="w-full text-left border-collapse text-xs table-fixed">
            <colgroup>
              <col className="w-[24%]" />
              <col className="w-[18%]" />
              <col className="w-[14%]" />
              <col className="w-[14%]" />
              <col className="w-[30%]" />
            </colgroup>
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/80 font-semibold text-slate-500 text-[11px] uppercase tracking-wider">
                {['User', 'Role', 'Status', 'Last Login', 'Action'].map((h) => (
                  <th key={h} scope="col" className="py-3 px-4 font-semibold whitespace-nowrap text-[10px] tracking-wider uppercase align-middle">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700 font-normal">
              {!data && (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-slate-400">
                    Loading users…
                  </td>
                </tr>
              )}
              {data?.users.map((u: ManagedUser) => (
                <tr key={u.id} className="hover:bg-slate-50/80 transition-colors">
                  <td className="py-2.5 px-4 align-middle">
                    <div className="flex items-center gap-2.5">
                      <div className="w-7 h-7 rounded-full bg-sky-100 text-sky-700 font-bold flex items-center justify-center text-[11px] shrink-0">
                        {u.fullName
                          .split(/\s+/)
                          .slice(0, 2)
                          .map((s) => s[0]?.toUpperCase() ?? '')
                          .join('')}
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-800 truncate">{u.fullName}</div>
                        <div className="text-[10px] text-slate-400 truncate">{u.email}</div>
                      </div>
                    </div>
                  </td>
                  <td className="py-2.5 px-4 align-middle capitalize text-[11px] font-semibold text-slate-600">{u.role}</td>
                  <td className="py-2.5 px-4 align-middle">
                    <StatusBadge status={u.status} />
                  </td>
                  <td className="py-2.5 px-4 align-middle text-[11px] text-slate-500 tabular-nums">{u.lastLoginAt?.slice(0, 16) ?? 'Never'}</td>
                  <td className="py-2.5 px-4 align-middle">
                    <div className="flex items-center gap-1.5">
                      {u.status === 'pending' && (
                        <>
                          <button
                            type="button"
                            disabled={busy === u.id}
                            onClick={() => void act(u.id, 'approve')}
                            className="px-3 py-1.5 rounded-full text-[11px] font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition leading-none shadow-xs touch-target"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={busy === u.id}
                            onClick={() => void act(u.id, 'reject')}
                            className="px-3 py-1.5 rounded-full text-[11px] font-medium border border-rose-200 text-rose-700 hover:bg-rose-50 transition leading-none shadow-xs touch-target"
                          >
                            Reject
                          </button>
                        </>
                      )}
                      {u.status === 'active' && (
                        <span className="text-[10px] text-slate-400">Active account</span>
                      )}
                      {u.status === 'disabled' && <span className="text-[10px] text-slate-400">Blocked</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create account dialog */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4" role="dialog" aria-modal="true">
          <div className="relative max-w-md w-full bg-white rounded-2xl shadow-2xl border border-slate-200/90 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/40">
              <h3 className="text-base font-bold text-slate-900">Create Account</h3>
              <button
                type="button"
                aria-label="Close dialog"
                onClick={() => setCreateOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-400 hover:text-slate-700 transition flex items-center justify-center"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
                </svg>
              </button>
            </div>
            <div className="p-6 space-y-3.5">
              <p className="text-xs text-slate-500">Accounts created here are active immediately (audit-logged).</p>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5" htmlFor="new-role">
                  Role
                </label>
                <select
                  id="new-role"
                  className="w-full px-3.5 py-2 text-sm text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#185699]"
                  value={form.role}
                  onChange={(e) => setForm({ ...form, role: e.target.value })}
                >
                  <option value="admin">Admin</option>
                  <option value="healthworker">Healthworker</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5" htmlFor="new-name">
                  Full Name
                </label>
                <input
                  id="new-name"
                  className="w-full px-3.5 py-2 text-sm text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#185699]"
                  value={form.fullName}
                  onChange={(e) => setForm({ ...form, fullName: e.target.value })}
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5" htmlFor="new-email">
                  Email
                </label>
                <input
                  id="new-email"
                  type="email"
                  className="w-full px-3.5 py-2 text-sm text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#185699]"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5" htmlFor="new-password">
                  Temporary Password (min 8 chars)
                </label>
                <input
                  id="new-password"
                  type="password"
                  className="w-full px-3.5 py-2 text-sm text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#185699]"
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                />
              </div>
              {formError && (
                <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
                  {formError}
                </p>
              )}
              <div className="flex items-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setCreateOpen(false)}
                  className="px-4 py-2 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={creating}
                  onClick={() => void createUser()}
                  className="flex-1 px-4 py-2 rounded-full text-xs font-semibold text-white shadow-sm transition leading-none bg-[#185699] hover:bg-[#154c84] disabled:opacity-60"
                >
                  {creating ? 'Creating…' : 'Create Account'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
