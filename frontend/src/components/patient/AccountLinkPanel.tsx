import { useEffect, useState } from 'react';
import { IconShield } from './icons';
import { usePatient } from './PatientContext';
import { DarkButton, ErrorBanner, IconCircle, InfoPanel, InnerCard, Panel, PanelHeader, SuccessBanner } from './ui';
import { ApiError } from '../../lib/api';
import { createLinkCode } from '../../lib/patientApi';
import { parseDbDate } from '../../lib/patientFormat';
import type { LinkCode } from '../../lib/patientTypes';
import { subscribePatientUpdates } from '../../lib/liveUpdates';

function fmtClock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function fmtLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Account linking (audit H1), patient side. The patient opens a one-time
 * code and shows it to clinic staff after their ID check; staff enter it on
 * the patient record. Released results become visible once linked.
 *
 * The code lives only in this component's state: never in the URL, storage
 * or logs. A new code replaces the previous one on the server.
 */
export function AccountLinkPanel() {
  const { patient, reload } = usePatient();
  const [code, setCode] = useState<LinkCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Staff linked the account (live event, or a reconnect): re-read the record.
  useEffect(
    () =>
      subscribePatientUpdates((update) => {
        if (!update || update.reason === 'account_linked') reload();
      }),
    [reload],
  );

  // Once linked, the code has done its job.
  const linked = patient?.linked ?? false;
  useEffect(() => {
    if (linked) setCode(null);
  }, [linked]);

  useEffect(() => {
    if (!code) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [code]);

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      setCode(await createLinkCode());
      setNow(Date.now());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to create a code right now. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  if (!patient) return null;
  const left = code ? new Date(code.expiresAt).getTime() - now : 0;
  const expired = !!code && left <= 0;

  return (
    <Panel aria-labelledby="link">
      <PanelHeader
        className="mb-[18px]"
        icon={
          <IconCircle>
            <IconShield />
          </IconCircle>
        }
        title="Link Your Patient Record"
        titleId="link"
        subtitle="Connect this account to your record at the health center to see your released screening reports"
      />
      {linked ? (
        <SuccessBanner className="px-4 py-3 rounded-pk-row">
          Your account is linked to your patient record
          {patient.id ? ` (Patient ID ${patient.id})` : ''}
          {patient.linkedAt ? ` since ${parseDbDate(patient.linkedAt).toLocaleDateString()}` : ''}. Released screening reports
          appear in My Reports.
        </SuccessBanner>
      ) : (
        <InnerCard className="p-5">
          <div className="text-[15px] font-medium mb-1">Not linked yet</div>
          <p className="m-0 text-sm leading-[1.6] text-pk-text2">
            At your screening, staff check a valid ID first. Then show them the code below so they can enter it on your patient
            record. A code works once and expires after {code?.ttlMinutes ?? 15} minutes; getting a new code cancels the old one.
            Only show it to clinic staff.
          </p>
          {error && <ErrorBanner className="mt-3.5 px-4 py-3 rounded-pk-row">{error}</ErrorBanner>}
          {code && !expired && (
            <div className="mt-4" role="status" aria-live="polite">
              <div className="text-[13px] text-pk-muted mb-1">Your linking code</div>
              <div
                className="font-mono text-[34px] font-semibold tracking-[0.18em] text-pk-ink select-all"
                aria-label={`Linking code ${code.code.split('').join(' ')}`}
              >
                {code.code}
              </div>
              <div className="text-[13px] text-pk-muted mt-1">
                Expires at {fmtClock(code.expiresAt)} · <span className="tabular-nums">{fmtLeft(left)}</span> left
              </div>
            </div>
          )}
          {expired && (
            <InfoPanel className="mt-4 rounded-pk-panel p-4">This code has expired. Get a new code when you are with the staff member.</InfoPanel>
          )}
          <div className="mt-4">
            <DarkButton type="button" onClick={() => void open()} disabled={busy} aria-busy={busy || undefined}>
              {code ? 'Get a new code' : 'Show my linking code'}
            </DarkButton>
          </div>
        </InnerCard>
      )}
    </Panel>
  );
}
