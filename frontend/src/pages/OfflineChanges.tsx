import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, get } from '../lib/api';
import { pendingWrites, QUEUE_CHANGED_EVENT, statusOf, type PendingWrite } from '../lib/offline/store';
import { discardUnreadableWrites, discardWrite, retryWrite, syncNow, useSyncState } from '../lib/offline/sync';
import type { Patient } from '../lib/types';
import { useConnectivity } from '../stores/connectivity';
import { Badge, Modal, Note, Panel, PanelHeader, plural } from '../components/admin/ui';
import { IcClock } from '../components/admin/icons';
import { EmptyState, PageHead } from '../components/hw/ui';
import '../styles/hw.css';

/**
 * Offline changes (audit M3): every change queued on this device, its sync
 * state and, for a conflict or a refused change, the reason. Staff can
 * review a change against the record now on PeekSee, retry it when that is
 * safe, apply a conflicted edit after reviewing it, or discard it after
 * confirming. Nothing here resolves a conflict automatically.
 */

const OP_LABEL: Record<PendingWrite['op'], string> = {
  patient_create: 'New patient registration',
  patient_update: 'Edit to a patient record',
};

/** Plain-language reasons per server code (no patient data). */
const REASON: Record<string, string> = {
  CONFLICT: 'Someone changed this record on PeekSee after this offline edit. Review the differences before applying it.',
  VERSION_UNKNOWN:
    'This edit was saved before PeekSee tracked record versions, so it can\'t be checked automatically. Review it before applying it.',
  DUPLICATE_EMAIL: 'A patient with this email is already registered. Check Patients before retrying or discarding.',
  INCOMPLETE: 'The registration is missing required details (name, date of birth or sex).',
  NOT_FOUND: 'The patient record no longer exists on PeekSee. It may have been deleted.',
  INVALID: 'This change contains data PeekSee does not accept.',
  FORBIDDEN: 'Your clinic role cannot register or edit patients. Ask the front desk to make this change, then discard it here.',
};

function reasonOf(w: PendingWrite): string {
  const status = statusOf(w);
  if (status === 'pending') return 'Waiting to sync.';
  return (w.problem && REASON[w.problem.code]) ?? w.problem?.message ?? 'PeekSee could not apply this change.';
}

function StatusChip({ write }: { write: PendingWrite }) {
  const s = statusOf(write);
  if (s === 'conflict') return <Badge tone="off">Conflict</Badge>;
  if (s === 'failed') return <Badge tone="off">Not synced</Badge>;
  return <Badge tone="warn">Waiting</Badge>;
}

const FIELDS: { key: string; server: keyof Patient; label: string }[] = [
  { key: 'fullName', server: 'full_name', label: 'Full name' },
  { key: 'dob', server: 'dob', label: 'Date of birth' },
  { key: 'gender', server: 'gender', label: 'Sex' },
  { key: 'phone', server: 'phone', label: 'Phone' },
  { key: 'email', server: 'email', label: 'Email' },
  { key: 'address', server: 'address', label: 'Address' },
];

const show = (v: unknown) => (v === undefined || v === null || v === '' ? '—' : String(v));
const patientIdOf = (w: PendingWrite) => (w.op === 'patient_update' && typeof w.data.id === 'string' ? w.data.id : null);
const nameOf = (w: PendingWrite) => (typeof w.data.fullName === 'string' && w.data.fullName ? w.data.fullName : 'Patient');

type Step = 'review' | 'confirm-apply' | 'confirm-discard';

function ReviewDialog({ write, onClose, onDone }: { write: PendingWrite; onClose: () => void; onDone: (msg: string) => void }) {
  const online = useConnectivity((s) => s.online);
  const [server, setServer] = useState<Patient | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('review');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = statusOf(write);
  const patientId = patientIdOf(write);

  useEffect(() => {
    if (!patientId || !online) return;
    get<{ patient: Patient }>(`/api/patients/${patientId}`)
      .then((r) => setServer(r.patient))
      .catch((e: unknown) => setServerError(e instanceof ApiError ? e.message : 'The current record could not be loaded.'));
  }, [patientId, online]);

  async function act(kind: 'retry' | 'apply' | 'discard') {
    setBusy(true);
    setError(null);
    try {
      if (kind === 'discard') {
        await discardWrite(write.clientUuid);
        onDone('The offline change was discarded.');
        return;
      }
      await retryWrite(write.clientUuid, kind === 'apply' && server?.version !== undefined ? { applyOverVersion: server.version } : {});
      const left = (await pendingWrites()).find((w) => w.clientUuid === write.clientUuid);
      if (!left) onDone('The change was synced to PeekSee.');
      else if (statusOf(left) === 'pending') onDone('PeekSee could not be reached. The change is waiting and will sync automatically.');
      else onDone(`The change still could not be applied: ${reasonOf(left)}`);
    } catch (e) {
      setError(
        kind === 'discard'
          ? `Not discarded: ${e instanceof ApiError ? e.message : 'connect to PeekSee to record the discard, then try again.'}`
          : e instanceof Error
            ? e.message
            : 'Something went wrong. Try again.',
      );
      setBusy(false);
    }
  }

  const close = () => !busy && onClose();
  const changedKeys = FIELDS.filter((f) => write.data[f.key] !== undefined);

  return (
    <Modal title={OP_LABEL[write.op]} onClose={close}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '12px 0' }}>
        <StatusChip write={write} />
        <span className="t2">Saved on this device {new Date(write.createdAt).toLocaleString()}</span>
      </div>
      <p style={{ margin: '0 0 14px', fontSize: 14 }}>{reasonOf(write)}</p>

      {step === 'review' && (
        <>
          <div style={{ overflowX: 'auto', marginBottom: 16 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
              <caption className="t2" style={{ textAlign: 'left', marginBottom: 6 }}>
                {patientId ? 'Offline values compared with the record now on PeekSee' : 'Details in this registration'}
              </caption>
              <thead>
                <tr style={{ textAlign: 'left' }}>
                  <th scope="col" style={{ padding: '6px 8px 6px 0' }}>Field</th>
                  <th scope="col" style={{ padding: '6px 8px' }}>Offline change</th>
                  {patientId && <th scope="col" style={{ padding: '6px 8px' }}>Now on PeekSee</th>}
                </tr>
              </thead>
              <tbody>
                {changedKeys.map((f) => {
                  const differs = server ? show(server[f.server]) !== show(write.data[f.key]) : false;
                  return (
                    <tr key={f.key} style={{ borderTop: '1px solid #DDE7F4', background: differs ? '#FFF7E6' : undefined }}>
                      <th scope="row" style={{ padding: '6px 8px 6px 0', fontWeight: 500 }}>
                        {f.label}
                        {differs && <span className="sr-only"> (different)</span>}
                      </th>
                      <td style={{ padding: '6px 8px', overflowWrap: 'anywhere' }}>{show(write.data[f.key])}</td>
                      {patientId && (
                        <td style={{ padding: '6px 8px', overflowWrap: 'anywhere' }}>
                          {server ? show(server[f.server]) : '…'}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {patientId && !online && <p className="t2" style={{ margin: '8px 0 0' }}>Connect to PeekSee to see the current record.</p>}
            {serverError && <p className="t2" role="alert" style={{ margin: '8px 0 0' }}>{serverError}</p>}
          </div>
          {error && (
            <div style={{ marginBottom: 12 }}>
              <Note role="alert">{error}</Note>
            </div>
          )}
          <div className="acts-row">
            {status === 'conflict' && (
              <button type="button" className="btn3" disabled={server?.version === undefined || busy} onClick={() => setStep('confirm-apply')}>
                Apply my changes…
              </button>
            )}
            {status === 'failed' && (
              <button type="button" className="btn3" disabled={!online || busy} onClick={() => void act('retry')}>
                {busy ? 'Retrying…' : 'Retry'}
              </button>
            )}
            {status !== 'pending' && (
              <button type="button" className="btn2 danger" disabled={busy} onClick={() => setStep('confirm-discard')}>
                Discard…
              </button>
            )}
            {patientId && (
              <Link to={`/patients/${patientId}`} className="btn2" onClick={onClose}>
                Open record
              </Link>
            )}
            <button type="button" className="btn2" onClick={close} disabled={busy}>
              Close
            </button>
          </div>
        </>
      )}

      {step === 'confirm-apply' && (
        <div role="group" aria-label="Confirm applying the offline change">
          <p style={{ margin: '0 0 14px', fontSize: 14 }}>
            <b>Apply your offline values over the record now on PeekSee?</b> The fields highlighted in the review will be replaced.
            If the record changes again before this reaches PeekSee, it will be refused and you can review it again.
          </p>
          {error && (
            <div style={{ marginBottom: 12 }}>
              <Note role="alert">{error}</Note>
            </div>
          )}
          <div className="acts-row">
            <button type="button" className="btn3" disabled={busy || !online} onClick={() => void act('apply')}>
              {busy ? 'Applying…' : 'Yes, apply my changes'}
            </button>
            <button type="button" className="btn2" disabled={busy} onClick={() => setStep('review')}>
              Back
            </button>
          </div>
        </div>
      )}

      {step === 'confirm-discard' && (
        <div role="group" aria-label="Confirm discarding the offline change">
          <p style={{ margin: '0 0 14px', fontSize: 14 }}>
            <b>Discard this offline change?</b> It is removed from this device and can&apos;t be recovered. The record on PeekSee is
            not changed. The discard is recorded in the activity log.
          </p>
          {error && (
            <div style={{ marginBottom: 12 }}>
              <Note role="alert">{error}</Note>
            </div>
          )}
          <div className="acts-row">
            <button type="button" className="btn2 danger" disabled={busy} onClick={() => void act('discard')}>
              {busy ? 'Discarding…' : 'Discard change'}
            </button>
            <button type="button" className="btn2" disabled={busy} onClick={() => setStep('review')}>
              Keep it
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/**
 * Changes this account saved before its password was reset elsewhere: no key
 * can open them, so nobody (staff or PeekSee) can read or sync them. They are
 * removed only after confirmation, with an audit row (ids only).
 */
function UnreadableNotice({ count, onDone }: { count: number; onDone: (msg: string) => void }) {
  const online = useConnectivity((s) => s.online);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function discard() {
    setBusy(true);
    setError(null);
    try {
      await discardUnreadableWrites();
      setConfirming(false);
      onDone(`${plural(count, 'change')} that couldn't be opened ${count === 1 ? 'was' : 'were'} removed.`);
    } catch (e) {
      setError(`Not removed: ${e instanceof ApiError ? e.message : 'connect to PeekSee to record the removal, then try again.'}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Note role="alert">
      <b>{plural(count, 'offline change')} can&apos;t be opened.</b> {count === 1 ? 'It was' : 'They were'} saved on this device
      before your password was reset, so {count === 1 ? 'it is' : 'they are'} locked with a key that no longer exists and can&apos;t be
      synced. Re-enter the change{count === 1 ? '' : 's'} if needed.{' '}
      {!confirming ? (
        <button type="button" className="btn2 danger" style={{ minHeight: 32, marginLeft: 8 }} onClick={() => setConfirming(true)}>
          Remove…
        </button>
      ) : (
        <span role="group" aria-label="Confirm removing changes that can't be opened" style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8, marginLeft: 8 }}>
          <button type="button" className="btn2 danger" style={{ minHeight: 32 }} disabled={busy || !online} onClick={() => void discard()}>
            {busy ? 'Removing…' : 'Yes, remove them'}
          </button>
          <button type="button" className="btn2" style={{ minHeight: 32 }} disabled={busy} onClick={() => setConfirming(false)}>
            Keep
          </button>
        </span>
      )}
      {error && <span role="alert" style={{ display: 'block', marginTop: 6 }}>{error}</span>}
    </Note>
  );
}

export function OfflineChanges() {
  const online = useConnectivity((s) => s.online);
  const { phase, lastSyncedAt, unreadable } = useSyncState();
  const [writes, setWrites] = useState<PendingWrite[] | null>(null);
  const [open, setOpen] = useState<PendingWrite | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setWrites(await pendingWrites());
  }, []);

  useEffect(() => {
    void load();
    const onChange = () => void load();
    window.addEventListener(QUEUE_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(QUEUE_CHANGED_EVENT, onChange);
  }, [load]);

  const attention = writes?.filter((w) => statusOf(w) !== 'pending') ?? [];
  const waiting = writes?.filter((w) => statusOf(w) === 'pending') ?? [];
  // Conflicts and refused changes first, then the oldest waiting change.
  const ordered = [...attention, ...waiting];

  return (
    <div className="hw-page" style={{ maxWidth: 1040 }}>
      <PageHead
        title="Offline changes"
        sub="Changes saved on this device while PeekSee was unreachable."
        action={
          <button
            type="button"
            className="btn2"
            disabled={!online || phase === 'syncing' || waiting.length === 0}
            onClick={() => void syncNow().then(load)}
          >
            {phase === 'syncing' ? 'Syncing…' : 'Sync now'}
          </button>
        }
      />
      {notice && (
        <p role="status" className="bd b-ok" style={{ alignSelf: 'flex-start' }}>
          {notice}
        </p>
      )}
      {unreadable > 0 && <UnreadableNotice count={unreadable} onDone={(msg) => setNotice(msg)} />}
      <Panel labelledBy="oc-h">
        <PanelHeader id="oc-h" icon={<IcClock />} title="Sync status" />
        <p className="ps" style={{ marginBottom: 14 }}>
          {writes === null
            ? 'Loading…'
            : writes.length === 0
              ? online
                ? 'Everything on this device is synced with PeekSee.'
                : 'Offline. Nothing is waiting on this device.'
              : `${plural(waiting.length, 'change')} waiting · ${plural(attention.length, 'change')} need${attention.length === 1 ? 's' : ''} attention`}
          {lastSyncedAt ? ` · Last synced ${new Date(lastSyncedAt).toLocaleTimeString()}` : ''}
        </p>

        {writes === null && <EmptyState title="Loading offline changes…" role="status" />}
        {writes?.length === 0 && <EmptyState title="No offline changes." />}
        <ul className="stack tight" style={{ listStyle: 'none', margin: 0, padding: 0 }} aria-label="Offline changes">
          {ordered.map((w) => (
            <li key={w.clientUuid} className="lrow" style={{ flexWrap: 'wrap' }}>
              <div style={{ minWidth: 0, flex: '1 1 260px' }}>
                <p className="t1" style={{ margin: 0 }}>
                  {OP_LABEL[w.op]} · {nameOf(w)}
                </p>
                <p className="t2" style={{ margin: 0 }}>
                  {reasonOf(w)} Saved {new Date(w.createdAt).toLocaleString()}.
                </p>
              </div>
              <div className="acts-row">
                <StatusChip write={w} />
                <button
                  type="button"
                  className="btn2 sm"
                  onClick={() => {
                    setNotice(null);
                    setOpen(w);
                  }}
                  aria-label={`Review ${OP_LABEL[w.op].toLowerCase()} for ${nameOf(w)}`}
                >
                  Review
                </button>
              </div>
            </li>
          ))}
        </ul>
      </Panel>

      {open && (
        <ReviewDialog
          write={open}
          onClose={() => setOpen(null)}
          onDone={(msg) => {
            setOpen(null);
            setNotice(msg);
            void load();
          }}
        />
      )}
    </div>
  );
}
