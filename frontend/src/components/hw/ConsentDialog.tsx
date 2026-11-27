import { useId, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { recordAssistedConsent, type ConsentSummary } from '../../lib/consent';
import { usePublishedNotice } from '../patient/ConsentNotice';
import { IcFile } from '../admin/icons';
import { Field, Modal, Note } from '../admin/ui';
import { SignaturePad } from './SignaturePad';

const option = { display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 15, lineHeight: 1.45, minHeight: 40 } as const;
const legend = { fontSize: 14, fontWeight: 600, color: '#0B2545', marginBottom: 6 } as const;
const fieldset = { border: 0, padding: 0, margin: '0 0 16px' } as const;
const noticeBox = {
  maxHeight: 180,
  overflowY: 'auto',
  border: '1px solid #E2E8F0',
  borderRadius: 12,
  padding: '12px 14px',
  background: '#F8FAFC',
  fontSize: 14,
  lineHeight: 1.55,
  whiteSpace: 'pre-wrap',
} as const;

type Mode = 'record' | 'withdraw';

/**
 * Staff-assisted consent (audit H2). Staff present the CURRENT published
 * notice, the signer chooses care (required for screening) and research
 * (optional) separately, signs, and both decisions are recorded together
 * through POST /api/patients/:id/consents/assisted. Nothing is preselected:
 * research consent is never assumed. `withdraw` records a research withdrawal
 * (also signed). The server checks the notice version, the signature and
 * staff permission; this form is not the only gate.
 */
export function ConsentDialog({
  patient,
  mode = 'record',
  onClose,
  onRecorded,
}: {
  patient: { id: string; full_name: string };
  mode?: Mode;
  onClose: () => void;
  onRecorded: (consents: ConsentSummary) => void;
}) {
  const ids = useId();
  const { notice, failed } = usePublishedNotice();
  const [care, setCare] = useState<'granted' | 'declined' | null>(null);
  const [research, setResearch] = useState<'granted' | 'declined' | null>(null);
  const [signer, setSigner] = useState<'patient' | 'guardian'>('patient');
  const [signedBy, setSignedBy] = useState('');
  const [relationship, setRelationship] = useState('');
  const [presented, setPresented] = useState(false);
  const [signature, setSignature] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One id per form: a resent submit (double tap, retry) records nothing twice.
  const requestId = useRef(crypto.randomUUID());

  const guardianOk = signer === 'patient' || (signedBy.trim().length >= 2 && relationship.trim().length >= 2);
  const choicesOk = mode === 'withdraw' || (care !== null && research !== null);
  const ready = !!notice && choicesOk && presented && !!signature && guardianOk && !busy;

  async function submit() {
    if (!notice || !signature) return;
    setBusy(true);
    setError(null);
    try {
      const res = await recordAssistedConsent(patient.id, {
        requestId: requestId.current,
        noticeVersion: notice.version,
        ...(mode === 'withdraw' ? { research: 'withdrawn' as const } : { care: care!, research: research! }),
        signaturePng: signature,
        ...(signer === 'guardian' ? { signedBy: signedBy.trim(), signerRelationship: relationship.trim() } : {}),
      });
      onRecorded(res.consents);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The consent was not saved. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const careText = notice?.consents.find((c) => c.type === 'care');
  const researchText = notice?.consents.find((c) => c.type === 'research');

  return (
    <Modal
      title={mode === 'withdraw' ? 'Withdraw research consent' : 'Record consent'}
      icon={<IcFile />}
      onClose={() => !busy && onClose()}
    >
      <p className="t2" style={{ fontSize: 14, lineHeight: 1.55, marginTop: 0 }}>
        For <b style={{ color: '#0B2545' }}>{patient.full_name}</b>.{' '}
        {mode === 'withdraw'
          ? 'Their images will no longer be used for AI research from now on. Screening and care are not affected.'
          : 'Present the notice below and let the signer decide each part separately. Declining research does not affect screening.'}
      </p>

      {failed && <Note role="alert">The consent notice could not be loaded. Check the connection and reopen this form.</Note>}
      {!notice && !failed && <p className="t2">Loading the consent notice…</p>}

      {notice && (
        <>
          <p className="t2" style={{ fontSize: 13, margin: '0 0 8px' }}>
            Privacy notice <b className="mono">{notice.version}</b> (current version)
          </p>
          {[mode === 'record' ? careText : null, researchText].map(
            (c) =>
              c && (
                <div key={c.type} style={{ marginBottom: 12 }}>
                  <div style={legend}>{c.title ?? c.label}</div>
                  <div style={noticeBox} tabIndex={0} aria-label={`${c.label} notice text`}>
                    {c.body ??
                      `The text of notice ${notice.version} is not stored in PeekSee. Present the printed notice for this version.`}
                  </div>
                </div>
              ),
          )}

          {mode === 'record' && (
            <>
              <fieldset style={fieldset}>
                <legend style={legend}>Screening and care (required to screen)</legend>
                <label style={option}>
                  <input type="radio" name={`${ids}-care`} checked={care === 'granted'} onChange={() => setCare('granted')} />
                  Agrees to screening and care
                </label>
                <label style={option}>
                  <input type="radio" name={`${ids}-care`} checked={care === 'declined'} onChange={() => setCare('declined')} />
                  Declines — no screening will be done
                </label>
              </fieldset>
              <fieldset style={fieldset}>
                <legend style={legend}>Use of eye images for AI research (optional)</legend>
                <label style={option}>
                  <input type="radio" name={`${ids}-research`} checked={research === 'granted'} onChange={() => setResearch('granted')} />
                  Agrees to research use
                </label>
                <label style={option}>
                  <input type="radio" name={`${ids}-research`} checked={research === 'declined'} onChange={() => setResearch('declined')} />
                  Declines research use
                </label>
              </fieldset>
            </>
          )}

          <fieldset style={fieldset}>
            <legend style={legend}>Who is signing</legend>
            <label style={option}>
              <input type="radio" name={`${ids}-signer`} checked={signer === 'patient'} onChange={() => setSigner('patient')} />
              The patient
            </label>
            <label style={option}>
              <input type="radio" name={`${ids}-signer`} checked={signer === 'guardian'} onChange={() => setSigner('guardian')} />
              A guardian or representative
            </label>
            {signer === 'guardian' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" style={{ marginTop: 8 }}>
                <Field label="Signer's full name" htmlFor={`${ids}-name`}>
                  <input id={`${ids}-name`} className="inp" value={signedBy} maxLength={120} onChange={(e) => setSignedBy(e.target.value)} />
                </Field>
                <Field label="Relationship to the patient" htmlFor={`${ids}-rel`}>
                  <input
                    id={`${ids}-rel`}
                    className="inp"
                    value={relationship}
                    maxLength={40}
                    placeholder="e.g. daughter, guardian"
                    onChange={(e) => setRelationship(e.target.value)}
                  />
                </Field>
              </div>
            )}
          </fieldset>

          <label style={{ ...option, marginBottom: 12 }}>
            <input type="checkbox" checked={presented} onChange={(e) => setPresented(e.target.checked)} />
            <span>
              I presented notice <b className="mono">{notice.version}</b> to the signer and answered their questions.
            </span>
          </label>

          <div style={legend} id={`${ids}-sig`}>
            Signature
          </div>
          <SignaturePad labelledBy={`${ids}-sig`} onChange={setSignature} disabled={busy} />
        </>
      )}

      {error && (
        <div style={{ marginTop: 12 }}>
          <Note role="alert">{error}</Note>
        </div>
      )}
      <div className="acts-row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
        <button type="button" onClick={onClose} className="btn2" disabled={busy}>
          Cancel
        </button>
        <button type="button" disabled={!ready} onClick={() => void submit()} className="btn">
          {busy ? 'Saving…' : mode === 'withdraw' ? 'Record withdrawal' : 'Save consent'}
        </button>
      </div>
    </Modal>
  );
}
