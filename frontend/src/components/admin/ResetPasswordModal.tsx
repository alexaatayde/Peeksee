import { useState } from 'react';
import { ApiError, post } from '../../lib/api';
import type { ManagedUser, ResetPasswordResponse } from '../../lib/types';
import { IcCheck, IcKey } from './icons';
import { initialsOf, Modal, Note, roleLabel, SwitchRow } from './ui';

/**
 * Reset password (screens/ResetPassword.html). Step 1 picks the options;
 * step 2 shows the temporary password once, with a copy button. The password
 * lives only in this component's state and is gone when the modal closes.
 */
export function ResetPasswordModal({ user, onClose }: { user: ManagedUser; onClose: () => void }) {
  const [force, setForce] = useState(true);
  const [signout, setSignout] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ResetPasswordResponse | null>(null);
  const [copied, setCopied] = useState(false);

  async function generate() {
    setBusy(true);
    setError(null);
    try {
      setResult(await post<ResetPasswordResponse>(`/api/users/${user.id}/reset-password`, { forceChange: force, signOutAll: signout }));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to reset the password');
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.tempPassword);
      setCopied(true);
    } catch {
      setError('Copy failed. Select the password and copy it by hand.');
    }
  }

  return (
    <Modal title="Reset password" icon={<IcKey />} onClose={onClose}>
      <div className="cell2" style={{ padding: '14px 16px', borderRadius: 18, background: '#F0F5FB' }}>
        <span className="av sm">{initialsOf(user.fullName)}</span>
        <span style={{ minWidth: 0, flex: 1 }}>
          <span className="t1" style={{ display: 'block' }}>
            {user.fullName}
          </span>
          <span className="t2" style={{ display: 'block' }}>
            {user.email} · {roleLabel(user.role)}
          </span>
        </span>
      </div>

      {!result && (
        <>
          <p style={{ margin: 0, color: '#2C4A75' }}>
            A temporary password will be generated. Give it to the user in person — it is shown only once.
          </p>
          <div>
            <SwitchRow
              title="Require change on next login"
              hint="User must set a new password after signing in"
              on={force}
              onChange={setForce}
            />
            <SwitchRow title="Sign out all sessions" hint="Ends this user's active logins now" on={signout} onChange={setSignout} />
          </div>
          {error && <Note role="alert">{error}</Note>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
            <button className="btn2" type="button" onClick={onClose}>
              Cancel
            </button>
            <button className="btn" type="button" onClick={() => void generate()} disabled={busy}>
              {busy ? 'Generating…' : 'Generate temporary password'}
            </button>
          </div>
        </>
      )}

      {result && (
        <>
          <Note tone="blue" icon={<IcCheck />} role="status">
            Password reset. Logged to Activity Logs.
          </Note>
          <div className="fld">
            <label>Temporary password</label>
            <div className="pw">
              <span data-testid="temp-password">
                {result.tempPassword}
              </span>
              <button className="btn2" type="button" onClick={() => void copy()}>
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <span className="hint">Expires in 24 hours or after first use.</span>
          </div>
          {error && <Note role="alert">{error}</Note>}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button className="btn3" type="button" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
