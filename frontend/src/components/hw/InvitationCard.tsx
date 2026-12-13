import { useCallback, useEffect, useState } from 'react';
import { ApiError, get, post } from '../../lib/api';
import type { InvitationStatus } from '../../lib/types';
import { IcMail } from '../admin/icons';
import { Modal, Note, Panel, PanelHeader, formatDateTime } from '../admin/ui';

const ACCOUNT: Record<InvitationStatus['account'], [string, string]> = {
  none: ['b-mute', 'No account'],
  awaiting_activation: ['b-warn', 'Not activated yet'],
  unverified: ['b-warn', 'Email not verified'],
  active: ['b-ok', 'Activated'],
  disabled: ['b-mute', 'Deactivated'],
};
const LINK: Record<InvitationStatus['invitation']['state'], string> = {
  none: 'No invitation sent yet.',
  active: 'Invitation link is valid until',
  expired: 'The invitation link expired. Send a new one if the patient still needs it.',
  used: 'The patient used the invitation and chose their own password.',
  revoked: 'The last invitation link was withdrawn or replaced.',
};
const DELIVERY: Record<NonNullable<InvitationStatus['delivery']>['status'], [string, string]> = {
  queued: ['b-warn', 'Email queued'],
  sent: ['b-ok', 'Email sent'],
  failed: ['b-alert', 'Email failed'],
  expired: ['b-mute', 'Email not sent'],
  cancelled: ['b-mute', 'Email not sent'],
};

/**
 * Portal account invitation for a walk-in record (P6), staff with the
 * patients.invite capability only. Shows the account, link and email state
 * the server reports — never the link itself — and lets the Secretary send a
 * new invitation (earlier links stop working) or withdraw the current one.
 * "Email sent" only means the mail server accepted it; the account is
 * active only once the patient has chosen a password.
 */
export function InvitationCard({ patientId, onChange }: { patientId: string; onChange?: (status: InvitationStatus) => void }) {
  const [status, setStatus] = useState<InvitationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'send' | 'revoke' | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const apply = useCallback(
    (next: InvitationStatus) => {
      setStatus(next);
      onChange?.(next);
    },
    [onChange],
  );

  useEffect(() => {
    let live = true;
    get<InvitationStatus>(`/api/patients/${patientId}/invitation`)
      .then((s) => live && apply(s))
      .catch((err: unknown) => live && setError(err instanceof ApiError ? err.message : 'Unable to load the invitation status.'));
    return () => {
      live = false;
    };
  }, [patientId, apply]);

  async function act(kind: 'send' | 'revoke') {
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      const next = await post<InvitationStatus>(`/api/patients/${patientId}/invitation${kind === 'revoke' ? '/revoke' : ''}`, {});
      apply(next);
      setNotice(
        kind === 'revoke'
          ? 'Invitation withdrawn. Its link no longer works.'
          : next.delivery?.status === 'sent'
            ? 'New invitation sent. Earlier links no longer work.'
            : 'New invitation created. Earlier links no longer work. The email has not been delivered yet.',
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to update the invitation. Check the connection and try again.');
    } finally {
      setBusy(null);
      setConfirmRevoke(false);
    }
  }

  // Nothing to manage for a record with no portal account.
  if (status && status.account === 'none') return null;

  return (
    <Panel labelledBy="invite-h">
      <PanelHeader id="invite-h" icon={<IcMail />} title="Account Invitation">
        {status && <span className={`bd ${ACCOUNT[status.account][0]}`}>{ACCOUNT[status.account][1]}</span>}
      </PanelHeader>
      {!status && !error && <p className="t2" style={{ fontSize: 14, margin: 0 }}>Loading…</p>}
      {error && <Note role="alert">{error}</Note>}
      {notice && (
        <Note tone="blue" role="status">
          {notice}
        </Note>
      )}
      {status && (
        <div style={{ display: 'grid', gap: 10, fontSize: 14, lineHeight: 1.55 }} className="t2">
          <p style={{ margin: 0 }}>
            Account: <b style={{ color: '#0B2545' }}>{status.email}</b>
            {status.account === 'awaiting_activation' && ' — the patient has not chosen a password yet.'}
          </p>
          <p style={{ margin: 0 }} data-testid="invite-link-state">
            {LINK[status.invitation.state]}
            {status.invitation.state === 'active' && status.invitation.expiresAt && <> {formatDateTime(status.invitation.expiresAt)}.</>}
          </p>
          {status.delivery && (
            <p style={{ margin: 0, display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <span className={`bd ${DELIVERY[status.delivery.status][0]}`}>{DELIVERY[status.delivery.status][1]}</span>
              <span>{status.delivery.message}</span>
            </p>
          )}
        </div>
      )}
      {status && (status.canSend || status.canRevoke) && (
        <div className="acts-row" style={{ marginTop: 14 }}>
          {status.canSend && (
            <button type="button" className="btn2" disabled={busy !== null} onClick={() => void act('send')}>
              {busy === 'send' ? 'Sending…' : status.invitation.state === 'none' ? 'Send invitation' : 'Resend invitation'}
            </button>
          )}
          {status.canRevoke && (
            <button type="button" className="btn2" disabled={busy !== null} onClick={() => setConfirmRevoke(true)}>
              Withdraw invitation
            </button>
          )}
        </div>
      )}
      {confirmRevoke && (
        <Modal title="Withdraw invitation?" onClose={() => setConfirmRevoke(false)}>
          <p className="t2" style={{ fontSize: 14, lineHeight: 1.55 }}>
            The current invitation link will stop working and an unsent email is cancelled. You can send a new invitation later.
          </p>
          <div className="acts-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn2" onClick={() => setConfirmRevoke(false)}>
              Cancel
            </button>
            <button type="button" className="btn" disabled={busy !== null} onClick={() => void act('revoke')}>
              {busy === 'revoke' ? 'Withdrawing…' : 'Withdraw'}
            </button>
          </div>
        </Modal>
      )}
    </Panel>
  );
}
