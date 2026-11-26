import { useCallback, useEffect, useState } from 'react';
import { ApiError, get, patch, post } from '../lib/api';
import { useAuth } from '../stores/auth';
import { IcKey, IcMonitor, IcShield, IcUser } from '../components/admin/icons';
import { Note, Panel, PanelHeader, roleLabel } from '../components/admin/ui';
import { Avatar, EmptyState, PageHead } from '../components/hw/ui';
import { rewrapOfflineKey } from '../lib/offline/store';
import '../styles/hw.css';

/**
 * Account settings (operators; SuperAdmins reach it as /admin/profile).
 * Profile and password are live. 2FA and log-in alerts are not built
 * (decided: neither is practical offline), so they are shown as "Not
 * available" rather than as switches. The device list shows the real
 * sessions with a "Sign out other devices" action.
 */

type Tab = 'profile' | 'sessions';

/** GET /api/settings/sessions: live sessions only (audit M2). */
interface SessionInfo {
  id: number;
  browser: string | null;
  os: string | null;
  signedInAt: string;
  lastActiveAt: string;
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
    <div className="hw-page" style={{ maxWidth: 1040 }}>
      <PageHead
        title="Settings"
        sub={
          <>
            {user?.fullName} · {roleLabel(user?.role)}
          </>
        }
      />
      <div className="seg" role="tablist" aria-label="Settings sections" style={{ alignSelf: 'flex-start' }}>
        {(
          [
            ['profile', 'Account & Profile'],
            ['sessions', 'Session / Device'],
          ] as const
        ).map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} type="button" onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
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
      // Keep this account's offline queue reachable with the new password (audit M3.1).
      await rewrapOfflineKey(newPassword).catch(() => {});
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
    <>
      <Panel labelledBy="set-profile">
        <PanelHeader id="set-profile" icon={<IcUser />} title="Profile Information">
          <button type="button" disabled={saving} onClick={() => void saveProfile()} className="btn3">
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </PanelHeader>
        <div className="cell2" style={{ marginBottom: 20 }}>
          <Avatar name={user?.fullName ?? ''} size="md" />
          <span className="t2">Profile pictures use your initials.</span>
        </div>
        <div className="form">
          <Field label="Name" id="settings-name" value={fullName} onChange={setFullName} />
          <Field label="Email" id="settings-email" type="email" value={email} onChange={setEmail} />
          <Field label="Phone Number" id="settings-phone" value={phone} onChange={setPhone} />
        </div>
        {error && (
          <div style={{ marginTop: 16 }}>
            <Note role="alert">{error}</Note>
          </div>
        )}
        {saved && (
          <p role="status" className="bd b-ok" style={{ marginTop: 16 }}>
            Profile updated.
          </p>
        )}
      </Panel>

      <Panel labelledBy="set-password">
        <PanelHeader id="set-password" icon={<IcKey />} orange title="Password Management" />
        <div className="form">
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
            hint="At least 8 characters."
          />
        </div>
        <p className="t2" style={{ margin: '14px 0 0' }}>
          Changing the password signs out every other device.
        </p>
        {pwError && (
          <div style={{ marginTop: 16 }}>
            <Note role="alert">{pwError}</Note>
          </div>
        )}
        {pwSaved && (
          <p role="status" className="bd b-ok" style={{ marginTop: 16 }}>
            Password updated.
          </p>
        )}
        <div style={{ marginTop: 18 }}>
          <button
            type="button"
            disabled={pwSaving || !oldPassword || newPassword.length < 8}
            onClick={() => void savePassword()}
            className="btn3"
          >
            {pwSaving ? 'Saving…' : 'Save Password'}
          </button>
        </div>
      </Panel>

      <Panel labelledBy="set-security">
        <PanelHeader id="set-security" icon={<IcShield />} title="Security" />
        {['Two-Factor Authentication', 'Log-In Alert Notification'].map((label) => (
          <div key={label} className="sw">
            <span className="t1">{label}</span>
            <span className="bd b-mute" title="Not available on offline PeekSee units">
              Not available
            </span>
          </div>
        ))}
      </Panel>
    </>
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
    <Panel labelledBy="set-devices">
      <PanelHeader id="set-devices" icon={<IcMonitor />} title="Manage Devices">
        <button
          type="button"
          disabled={revoking || (sessions?.filter((s) => !s.current).length ?? 0) === 0}
          onClick={() => void revokeOthers()}
          className="btn2"
        >
          {revoking ? 'Signing out…' : 'Sign out other devices'}
        </button>
      </PanelHeader>
      <p className="ps">Sessions signed in to this PeekSee device.</p>

      {error && (
        <div style={{ marginBottom: 14 }}>
          <Note role="alert">{error}</Note>
        </div>
      )}
      {revoked && (
        <p role="status" className="bd b-ok" style={{ marginBottom: 14 }}>
          Other devices signed out.
        </p>
      )}

      {!sessions && <EmptyState title="Loading devices…" role="status" />}
      {sessions?.length === 0 && <EmptyState title="No active sessions." />}
      <div className="stack tight">
        {sessions?.map((session) => (
          <div key={session.id} className="lrow">
            <div className="cell2">
              <span className="ph-i" aria-hidden="true">
                <IcMonitor />
              </span>
              <div style={{ minWidth: 0 }}>
                <p className="t1" style={{ margin: 0 }}>
                  {session.browser && session.os
                    ? `${session.browser} on ${session.os}`
                    : (session.browser ?? session.os ?? 'Unknown device')}
                </p>
                <p className="t2" style={{ margin: 0 }}>
                  Signed in {fmtDate(session.signedInAt)}
                  {!session.current && <> · Last active {fmtDate(session.lastActiveAt)}</>}
                </p>
              </div>
            </div>
            {session.current && <span className="bd b-ok">This Device</span>}
          </div>
        ))}
      </div>
    </Panel>
  );
}

function Field({
  label,
  id,
  value,
  onChange,
  type = 'text',
  autoComplete,
  hint,
}: {
  label: string;
  id: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
  hint?: string;
}) {
  return (
    <div className="fld">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="inp" type={type} autoComplete={autoComplete} value={value} onChange={(e) => onChange(e.target.value)} />
      {hint && <span className="hint">{hint}</span>}
    </div>
  );
}
