import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import logoUrl from '../assets/peeksee-logo.png';
import { Field, Note } from '../components/admin/ui';
import { ApiError, patch } from '../lib/api';
import { portalForRole, portalHome, useAuth } from '../stores/auth';
import { rewrapOfflineKey } from '../lib/offline/store';
import '../styles/admin.css';

/**
 * Forced password change after a SuperAdmin reset ("Require change on next
 * login"). RequireAuth sends a flagged user here; the server refuses every
 * other operator API call until PATCH /api/settings/password succeeds.
 */
export function ChangePassword() {
  const user = useAuth((s) => s.user);
  const setUser = useAuth((s) => s.setUser);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!user) return <Navigate to="/login" replace />;
  const home = portalHome(portalForRole(user.role) ?? 'admin', null, user.role);
  if (!user.mustChangePassword) return <Navigate to={home} replace />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (next.length < 8) return setError('Use at least 8 characters.');
    if (next !== confirm) return setError("The new passwords don't match.");
    if (next === current) return setError('Choose a new password, not the temporary one.');
    setBusy(true);
    try {
      await patch('/api/settings/password', { oldPassword: current, newPassword: next });
      // Keep this account's offline queue reachable with the new password (audit M3.1).
      await rewrapOfflineKey(next).catch(() => {});
      setUser({ ...user!, mustChangePassword: false });
      navigate(home, { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to change the password');
      setBusy(false);
    }
  }

  return (
    <div className="app" style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <form className="modal" onSubmit={(e) => void submit(e)} aria-labelledby="cp-h" style={{ boxShadow: '0 24px 60px rgba(11,37,69,.12)' }}>
        <img src={logoUrl} alt="Peeksee" style={{ height: 28, width: 'auto', alignSelf: 'flex-start' }} />
        <div>
          <h1 className="h1" id="cp-h" style={{ fontSize: 26 }}>
            Set a new password
          </h1>
          <p className="sub">Your password was reset. Choose a new one to continue.</p>
        </div>
        <Field label="Temporary password" htmlFor="cp-current">
          <input id="cp-current" className="inp" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        </Field>
        <Field label="New password" htmlFor="cp-new" hint="At least 8 characters.">
          <input id="cp-new" className="inp" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        </Field>
        <Field label="Confirm new password" htmlFor="cp-confirm">
          <input id="cp-confirm" className="inp" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </Field>
        {error && <Note role="alert">{error}</Note>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
          <button className="btn2" type="button" onClick={() => void logout().then(() => navigate('/login'))}>
            Log out
          </button>
          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save new password'}
          </button>
        </div>
      </form>
    </div>
  );
}
