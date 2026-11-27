import { useCallback, useEffect, useState } from 'react';
import { ApiError } from '../../lib/api';
import {
  DECISION_LABEL,
  getConsents,
  signatureUrl,
  type ConsentHistoryRow,
  type ConsentState,
  type ConsentSummary,
} from '../../lib/consent';
import { IcFile } from '../admin/icons';
import { Modal, Note, Panel, PanelHeader } from '../admin/ui';
import { ConsentDialog } from './ConsentDialog';

const TONE: Record<string, string> = { granted: 'b-ok', declined: 'b-mute', withdrawn: 'b-warn' };
const METHOD: Record<string, string> = { online: 'online sign-up', staff_assisted: 'staff-assisted' };
const TYPE_LABEL = { care: 'Screening and care', research: 'AI research use' } as const;

function StatusRow({ type, state, latest }: { type: 'care' | 'research'; state: ConsentState; latest?: ConsentHistoryRow }) {
  return (
    <div className="lrow" style={{ cursor: 'default', alignItems: 'flex-start' }}>
      <span style={{ minWidth: 0 }}>
        <span className="t1" style={{ display: 'block' }}>
          {TYPE_LABEL[type]} {type === 'care' ? <span className="t2">· required to screen</span> : <span className="t2">· optional</span>}
        </span>
        <span className="t2 tabular-nums">
          {state.decision
            ? `${state.at?.slice(0, 10) ?? ''} · notice ${state.noticeVersion} · ${METHOD[state.method ?? ''] ?? ''}${
                latest?.recordedBy ? ` · recorded by ${latest.recordedBy}` : ''
              }${latest?.signedBy ? ` · signed by ${latest.signedBy}${latest.signerRelationship ? ` (${latest.signerRelationship})` : ''}` : ''}`
            : 'Not recorded yet'}
        </span>
      </span>
      <span className={`bd ${state.decision ? TONE[state.decision] : 'b-warn'}`}>
        {state.decision ? DECISION_LABEL[state.decision] : 'Not recorded'}
      </span>
    </div>
  );
}

/**
 * Patient record → Consent (audit H2): current care and research decisions,
 * the full append-only history, and the staff actions (record consent,
 * withdraw research). Entries are never edited or removed; a change is a
 * new signed entry.
 */
export function ConsentCard({
  patient,
  canRecord,
  onChanged,
}: {
  patient: { id: string; full_name: string };
  canRecord: boolean;
  onChanged?: (consents: ConsentSummary) => void;
}) {
  const [current, setCurrent] = useState<ConsentSummary | null>(null);
  const [history, setHistory] = useState<ConsentHistoryRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'record' | 'withdraw' | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [signature, setSignature] = useState<ConsentHistoryRow | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await getConsents(patient.id);
      setCurrent(res.current);
      setHistory(res.history);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load the consent records');
    }
  }, [patient.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const latest = (type: 'care' | 'research') => history.find((h) => h.type === type);

  return (
    <Panel labelledBy="consent-h">
      <PanelHeader id="consent-h" icon={<IcFile />} orange title="Consent">
        {current && (
          <span className={`bd ${current.care.decision === 'granted' ? 'b-ok' : 'b-warn'}`}>
            {current.care.decision === 'granted' ? 'Ready to screen' : 'Care consent needed'}
          </span>
        )}
      </PanelHeader>
      {error && <Note role="alert">{error}</Note>}
      {saved && (
        <Note tone="blue" role="status">
          {saved}
        </Note>
      )}
      {current && (
        <div className="stack tight">
          <StatusRow type="care" state={current.care} latest={latest('care')} />
          <StatusRow type="research" state={current.research} latest={latest('research')} />
        </div>
      )}

      {canRecord && current && (
        <div className="acts-row" style={{ marginTop: 14 }}>
          <button type="button" className="btn2" onClick={() => setDialog('record')}>
            <IcFile />
            Record consent
          </button>
          {current.research.decision === 'granted' && (
            <button type="button" className="btn2" onClick={() => setDialog('withdraw')}>
              Withdraw research consent
            </button>
          )}
          {history.length > 0 && (
            <button type="button" className="btn2" aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)}>
              {showHistory ? 'Hide history' : `History (${history.length})`}
            </button>
          )}
        </div>
      )}

      {showHistory && (
        <ul className="stack tight" style={{ listStyle: 'none', padding: 0, margin: '12px 0 0' }} aria-label="Consent history">
          {history.map((h) => (
            <li key={h.id} className="lrow" style={{ cursor: 'default' }}>
              <span style={{ minWidth: 0 }}>
                <span className="t1" style={{ display: 'block' }}>
                  {TYPE_LABEL[h.type]}: {DECISION_LABEL[h.decision]}
                </span>
                <span className="t2 tabular-nums">
                  {h.at} · notice {h.noticeVersion} · {METHOD[h.method]}
                  {h.recordedBy ? ` · ${h.recordedBy}` : ''}
                  {h.signedBy ? ` · signed by ${h.signedBy}` : ''}
                </span>
              </span>
              {h.hasSignature ? (
                <button type="button" className="btn2 sm" onClick={() => setSignature(h)}>
                  View signature
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {dialog && (
        <ConsentDialog
          patient={patient}
          mode={dialog}
          onClose={() => setDialog(null)}
          onRecorded={(consents) => {
            setDialog(null);
            setCurrent(consents);
            setSaved(dialog === 'withdraw' ? 'Research consent withdrawal recorded.' : 'Consent recorded.');
            onChanged?.(consents);
            void load(); // refresh the history
          }}
        />
      )}

      {signature && (
        <Modal title="Signature" icon={<IcFile />} onClose={() => setSignature(null)}>
          <p className="t2" style={{ fontSize: 14, marginTop: 0 }}>
            {TYPE_LABEL[signature.type]}: {DECISION_LABEL[signature.decision]} · {signature.at}
          </p>
          <img
            src={signatureUrl(patient.id, signature.id)}
            alt={`Signature for ${TYPE_LABEL[signature.type]}, ${signature.at}`}
            style={{ width: '100%', maxHeight: 220, objectFit: 'contain', border: '1px solid #E2E8F0', borderRadius: 12, background: '#fff' }}
          />
        </Modal>
      )}
    </Panel>
  );
}
