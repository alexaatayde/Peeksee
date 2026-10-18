import { useCallback, useEffect, useState } from 'react';
import { ApiError, get, patch, post } from '../lib/api';
import { useAuth } from '../stores/auth';

/**
 * Settings page (Increment 4) — Stitch "Account & Profile" / "Session &
 * Device" layout. Profile and password are live; the 2FA and Log-In Alert
 * toggles render per Stitch but are decorative (decided: neither is
 * practical offline); the device list shows the real sessions with a
 * "Sign out other devices" action.
 */

type Tab = 'profile' | 'sessions';

interface SessionInfo {
  id: string;
  createdAt: string;
  expiresAt: string;
  current: boolean;
}

function fmtDate(iso: string): string {
  return new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).toLocaleString();
}

export function Settings() {
  const user = useAuth((s) => s.user);
  const [tab, setTab] = useState<Tab>('profile');

  return (
    <div className="mx-auto space-y-4 w-full max-w-5xl">
      <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6">
        <div className="flex items-center justify-between flex-wrap gap-3 pb-4 border-b border-slate-100">
          <h1 className="text-lg font-bold text-slate-900">Settings</h1>
          <p className="text-xs text-slate-500">
            {user?.fullName} · <span className="capitalize">{user?.role}</span>
          </p>
        </div>
        <div className="flex gap-6 pt-3" role="tablist" aria-label="Settings sections">
          {(
            [
              ['profile', 'Account & Profile'],
              ['sessions', 'Session / Device'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              type="button"
              onClick={() => setTab(key)}
              className={`pb-2 text-sm font-semibold transition border-b-2 touch-target ${
                tab === key ? 'border-[#185699] text-[#185699]' : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'profile' ? <ProfileTab /> : <SessionsTab />}
    </div>
  );
}

function ProfileTab() {
  const user = useAuth((s) => s.user);
  const setUser = useAuth((s) => s.setUser);
  const [fullName, setFullName] = useState(user?.fullName ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [pwSaving, setPwSaving] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSaved, setPwSaved] = useState(false);

  async function saveProfile() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await patch<{ user: typeof user }>('/api/settings/profile', {
        fullName: fullName.trim(),
        email: email.trim(),
        phone: phone || undefined,
      });
      setUser(res.user!);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to save changes');
    } finally {
      setSaving(false);
    }
  }

  async function savePassword() {
    setPwSaving(true);
    setPwError(null);
    setPwSaved(false);
    try {
      await patch('/api/settings/password', { oldPassword, newPassword });
      setOldPassword('');
      setNewPassword('');
      setPwSaved(true);
    } catch (err) {
      setPwError(err instanceof ApiError ? err.message : 'Unable to change the password');
    } finally {
      setPwSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      {/* Profile Information */}
      <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6 space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <h2 className="text-sm font-bold text-slate-900">Profile Information</h2>
          <button
            type="button"
            disabled={saving}
            onClick={() => void saveProfile()}
            className="px-3.5 py-2 bg-[#185699] hover:bg-[#154c84] disabled:opacity-60 text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
          >
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
        <div className="flex items-center gap-4">
          <div className="w-14 h-14 rounded-full bg-gradient-to-tr from-sky-100 to-indigo-100 flex items-center justify-center text-base font-bold text-sky-800 ring-1 ring-white shadow-inner shrink-0">
            {(user?.fullName ?? '')
              .split(/\s+/)
              .slice(0, 2)
              .map((s) => s[0]?.toUpperCase() ?? '')
              .join('')}
          </div>
          <div className="flex gap-2">
            {/* Stitch renders Delete/Update picture buttons — decorative only
                (decided: no uploads on the Pi; avatars are initials). */}
            <button type="button" aria-disabled="true" className="text-xs font-semibold text-slate-400 cursor-not-allowed">
              Delete
            </button>
            <button type="button" aria-disabled="true" className="text-xs font-semibold text-[#185699] cursor-not-allowed">
              Update
            </button>
          </div>
        </div>
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="Name" id="settings-name" value={fullName} onChange={setFullName} />
          <Field label="Email" id="settings-email" type="email" value={email} onChange={setEmail} />
          <Field label="Phone Number" id="settings-phone" value={phone} onChange={setPhone} />
        </div>
        {error && (
          <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
            {error}
          </p>
        )}
        {saved && (
          <p role="status" className="text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2.5">
            Profile updated.
          </p>
        )}
      </div>

      {/* Security */}
      <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6 space-y-4">
        <h2 className="text-sm font-bold text-slate-900 pb-3 border-b border-slate-100">Security</h2>
        <div className="space-y-3">
          {(
            [
              ['Two-Factor Authentication', true],
              ['Log-In Alert Notification', true],
            ] as const
          ).map(([label, on]) => (
            <div key={label} className="flex items-center justify-between gap-4">
              <span className="text-xs font-semibold text-slate-700">{label}</span>
              <span
                role="switch"
                aria-checked={on}
                aria-disabled="true"
                title="Not available offline — decorative only (per Stitch)"
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition ${on ? 'bg-[#185699]' : 'bg-slate-200'} opacity-70`}
              >
                <span className={`inline-block h-5 w-5 transform rounded-full bg-white transition ${on ? 'translate-x-5' : 'translate-x-0.5'}`} />
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Password Management */}
      <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6 space-y-4">
        <h2 className="text-sm font-bold text-slate-900 pb-3 border-b border-slate-100">Password Management</h2>
        <div className="grid sm:grid-cols-2 gap-4">
          <Field
            label="Old Password"
            id="settings-old-password"
            type="password"
            autoComplete="current-password"
            value={oldPassword}
            onChange={setOldPassword}
          />
          <Field
            label="New Password"
            id="settings-new-password"
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={setNewPassword}
          />
        </div>
        <p className="text-[11px] text-slate-500">Changing the password signs out every other device.</p>
        {pwError && (
          <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
            {pwError}
          </p>
        )}
        {pwSaved && (
          <p role="status" className="text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2.5">
            Password updated.
          </p>
        )}
        <button
          type="button"
          disabled={pwSaving || !oldPassword || newPassword.length < 8}
          onClick={() => void savePassword()}
          className="px-3.5 py-2 bg-[#185699] hover:bg-[#154c84] disabled:opacity-60 text-white text-xs font-semibold rounded-xl shadow-sm transition touch-target"
        >
          {pwSaving ? 'Saving…' : 'Save Password'}
        </button>
      </div>
    </div>
  );
}

function SessionsTab() {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revoked, setRevoked] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await get<{ sessions: SessionInfo[] }>('/api/settings/sessions');
      setSessions(res.sessions);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load devices');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revokeOthers() {
    setRevoking(true);
    setRevoked(false);
    try {
      await post('/api/settings/sessions/revoke');
      setRevoked(true);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to sign out other devices');
    } finally {
      setRevoking(false);
    }
  }

  return (
    <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6 space-y-4">
      <div className="flex items-center justify-between pb-3 border-b border-slate-100">
        <div>
          <h2 className="text-sm font-bold text-slate-900">Manage Devices</h2>
          <p className="text-xs text-slate-500 mt-0.5">Sessions signed in to this PeekSee device.</p>
        </div>
        <button
          type="button"
          disabled={revoking || (sessions?.filter((s) => !s.current).length ?? 0) === 0}
          onClick={() => void revokeOthers()}
          className="px-3.5 py-2 border border-sky-300 text-sky-700 hover:bg-sky-50 disabled:opacity-50 text-xs font-semibold rounded-xl transition touch-target"
        >
          {revoking ? 'Signing out…' : 'Sign out other devices'}
        </button>
      </div>

      {error && (
        <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
          {error}
        </p>
      )}
      {revoked && (
        <p role="status" className="text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2.5">
          Other devices signed out.
        </p>
      )}

      {!sessions && <p className="text-xs text-slate-400">Loading devices…</p>}
      {sessions?.length === 0 && <p className="text-xs text-slate-400">No active sessions.</p>}
      <div className="space-y-2">
        {sessions?.map((session) => (
          <div key={session.id} className="flex items-center justify-between gap-4 p-3 rounded-xl border border-slate-200/80">
            <div className="flex items-center gap-3 min-w-0">
              <span className="material-symbols-outlined text-[20px] text-slate-500" aria-hidden>
                monitor
              </span>
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-800 truncate">
                  PeekSee session <span className="font-mono text-[10px] text-slate-400">{session.id.slice(0, 8)}</span>
                </p>
                <p className="text-[10px] text-slate-400 mt-0.5">Signed in {fmtDate(session.createdAt)}</p>
              </div>
            </div>
            {session.current && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 leading-none shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                This Device
              </span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Field({
  label,
  id,
  value,
  onChange,
  type = 'text',
  autoComplete,
}: {
  label: string;
  id: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1.5">
        {label}
      </label>
      <input
        id={id}
        type={type}
        autoComplete={autoComplete}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-3.5 py-2.5 bg-slate-50 text-sm font-normal text-slate-900 placeholder-slate-400 border border-slate-200/80 rounded-xl focus:outline-none focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500 transition shadow-[inset_0_1px_2px_rgba(0,0,0,0.03)]"
      />
    </div>
  );
}
