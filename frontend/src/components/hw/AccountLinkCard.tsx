import { useState } from 'react';
import { ApiError, post } from '../../lib/api';
import type { Patient, PatientAccount } from '../../lib/types';
import { IcCheckCircle, IcShield } from '../admin/icons';
import { Field, Modal, Note, Panel, PanelHeader } from '../admin/ui';

const checkbox = { display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 14, lineHeight: 1.5 } as const;

/** What the staff member should do next, per server error code (the server message is always shown too). */
const NEXT_STEP: Record<string, string> = {
  LINK_CODE_EXPIRED: 'Ask the patient to tap “Get a new code” in the portal.',
  LINK_CODE_USED: 'Ask the patient to tap “Get a new code” in the portal.',
  LINK_CODE_INVALID: 'Check each character with the patient. If it still fails, ask for a new code.',
  TOO_MANY_ATTEMPTS: 'Wait a few minutes before trying again.',
};

/** Accepted while typing: letters, digits, spaces and a dash (the server normalizes look-alikes). */
const typedLength = (value: string) => value.replace(/[\s-]/g, '').length;

/**
 * Account linking (audit H1), staff side, on the patient record. After the
 * clinic's ID check, staff enter the one-time code the patient shows from the
 * portal; POST /api/patients/:id/link-account ties that account to THIS record
 * (server-side: code hash lookup, 15-minute expiry, single use, per-staff
 * attempt limit, audit log). Accounts are never matched by email.
 */
export function AccountLinkCard({
  patient,
  account,
  canLink,
  onLinked,
}: {
  patient: Patient;
  account: PatientAccount | null;
  canLink: boolean;
  onLinked: (patient: Patient, account: PatientAccount) => void;
}) {
  const [open, setOpen] = useState(false);
  const [idChecked, setIdChecked] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; next?: string } | null>(null);
  const [justLinked, setJustLinked] = useState(false);

  const linked = account?.linked ?? false;
  const email = account?.email ?? null;

  const close = () => {
    setOpen(false);
    setCode(''); // never kept after the dialog closes
    setIdChecked(false);
    setError(null);
  };

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await post<{ patient: Patient; account: PatientAccount }>(`/api/patients/${patient.id}/link-account`, {
        code: code.trim(),
      });
      onLinked(res.patient, res.account);
      setJustLinked(true);
      close();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? { message: err.message, next: NEXT_STEP[err.code] }
          : { message: 'Unable to link the account. Check the connection and try again.' },
      );
    } finally {
      setBusy(false);
    }
  }

  const ready = idChecked && typedLength(code) >= 8 && !busy;

  return (
    <Panel labelledBy="acct-h">
      <PanelHeader id="acct-h" icon={<IcShield />} title="Online Account">
        <span className={`bd ${linked ? 'b-ok' : email ? 'b-warn' : 'b-mute'}`}>
          {linked ? 'Linked' : email ? 'Not linked' : 'No account'}
        </span>
      </PanelHeader>
      {justLinked && linked && (
        <Note tone="blue" role="status" icon={<IcCheckCircle />}>
          Account linked. The patient can now see released screening reports in the portal.
        </Note>
      )}
      <p className="t2" style={{ fontSize: 14, lineHeight: 1.55, margin: 0 }}>
        {linked ? (
          <>
            Linked to <b style={{ color: '#0B2545' }}>{email}</b>
            {account?.identityConfirmedAt ? `. Identity confirmed ${account.identityConfirmedAt.slice(0, 10)}.` : '.'} Released
            results are visible in the patient portal.
          </>
        ) : email ? (
          <>
            <b style={{ color: '#0B2545' }}>{email}</b> registered online and is waiting for an in-person ID check. Released
            results stay hidden from the portal until the account is linked.
          </>
        ) : (
          <>No online account is linked to this record. A patient with a portal account can link it here after an ID check.</>
        )}
      </p>
      {canLink && !linked && (
        <div className="acts-row" style={{ marginTop: 14 }}>
          <button type="button" className="btn2" onClick={() => setOpen(true)}>
            <IcShield />
            Link Online Account
          </button>
        </div>
      )}

      {open && (
        <Modal title="Link online account" icon={<IcShield />} onClose={close}>
          <p className="t2" style={{ fontSize: 14, lineHeight: 1.55 }}>
            Check the patient&apos;s identity first, following the clinic&apos;s ID procedure. Then ask them to open{' '}
            <b>Settings → Link Your Patient Record</b> in the portal and enter the code they show you.
          </p>
          <label style={checkbox}>
            <input type="checkbox" checked={idChecked} onChange={(e) => setIdChecked(e.target.checked)} />
            <span>
              I checked a valid ID and it matches this record: <b style={{ color: '#0B2545' }}>{patient.full_name}</b>, born{' '}
              <span className="tabular-nums">{patient.dob}</span>.
            </span>
          </label>
          <Field label="Linking code" htmlFor="link-code" hint="8 characters, shown as XXXX-XXXX. Works once, for 15 minutes.">
            <input
              id="link-code"
              className="inp mono"
              style={{ letterSpacing: '0.12em', textTransform: 'uppercase' }}
              value={code}
              maxLength={12}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX"
              onChange={(e) => {
                setCode(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && ready) void submit();
              }}
            />
          </Field>
          {error && (
            <Note role="alert">
              {error.message}
              {error.next && <> {error.next}</>}
            </Note>
          )}
          <div className="acts-row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" onClick={close} className="btn2">
              Cancel
            </button>
            <button type="button" disabled={!ready} onClick={() => void submit()} className="btn">
              {busy ? 'Linking…' : 'Link Account'}
            </button>
          </div>
        </Modal>
      )}
    </Panel>
  );
}
