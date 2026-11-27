import { useCallback, useEffect, useRef, useState } from 'react';
import { IconClose, IconFile } from './icons';
import { Modal } from './Modal';
import { usePatient } from './PatientContext';
import { usePublishedNotice } from './ConsentNotice';
import {
  DarkButton,
  ErrorBanner,
  IconCircle,
  InnerCard,
  LightButton,
  LoadError,
  Panel,
  PanelHeader,
  RoundButton,
  Skeleton,
  SuccessBanner,
} from './ui';
import { ApiError } from '../../lib/api';
import {
  DECISION_LABEL,
  getConsents,
  withdrawResearchConsent,
  type ConsentHistoryRow,
  type ConsentState,
  type ConsentSummary,
} from '../../lib/consent';
import { parseDbDate } from '../../lib/patientFormat';

const FROW = 'flex flex-wrap items-start gap-x-6 gap-y-2 py-3.5 px-5 border-t border-[#E9F0FA] first:border-t-0';
const METHOD: Record<string, string> = { online: 'Online sign-up', staff_assisted: 'At the health center' };
const TYPE: Record<'care' | 'research', { title: string; note: string }> = {
  care: {
    title: 'Screening and care',
    note: 'Required for eye screening. To change it, or for questions about your records, please talk to staff at the health center.',
  },
  research: {
    title: 'Use of my eye images for AI research',
    note: 'Optional. Saying no never affects your screening or care.',
  },
};
const PILL: Record<string, string> = {
  granted: 'bg-[var(--pk-st-completed-bg)] text-[var(--pk-st-completed-fg)]',
  declined: 'bg-pk-hover text-pk-ink',
  withdrawn: 'bg-[var(--pk-st-pending-bg)] text-[var(--pk-st-pending-fg)]',
  none: 'bg-pk-hover text-pk-muted',
};

function fmtDate(value: string | null): string {
  return value ? parseDbDate(value).toLocaleDateString() : '';
}

function DecisionPill({ state }: { state: ConsentState }) {
  const key = state.decision ?? 'none';
  return (
    <span className={`inline-flex items-center min-h-[30px] px-3 rounded-full text-[13px] font-medium whitespace-nowrap ${PILL[key]}`}>
      {state.decision ? DECISION_LABEL[state.decision] : 'Not recorded'}
    </span>
  );
}

/**
 * Settings → Consent & Privacy (audit H7). The signed-in patient's own
 * consent decisions and history (GET /api/patients/:id/consents — the server
 * allows only their own record), the published notice, and withdrawal of the
 * OPTIONAL research consent. Care consent is view-only here: changes go
 * through the health center.
 */
export function ConsentPrivacyPanel() {
  const { patient } = usePatient();
  const { notice, failed: noticeFailed } = usePublishedNotice();
  const [current, setCurrent] = useState<ConsentSummary | null>(null);
  const [history, setHistory] = useState<ConsentHistoryRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [showNotice, setShowNotice] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const requestId = useRef('');

  const recordId = patient?.recordId;
  const load = useCallback(async () => {
    if (!recordId) return;
    setLoadError(null);
    try {
      const res = await getConsents(recordId);
      setCurrent(res.current);
      setHistory(res.history);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : 'Unable to load your consent records.');
    }
  }, [recordId]);

  useEffect(() => {
    void load();
  }, [load]);

  const openConfirm = () => {
    requestId.current = crypto.randomUUID(); // one per confirmation
    setError(null);
    setConfirming(true);
  };

  async function confirmWithdraw() {
    if (!notice) return;
    setBusy(true);
    setError(null);
    try {
      const res = await withdrawResearchConsent(notice.version, requestId.current);
      setCurrent(res.consents);
      setConfirming(false);
      setDone(true);
      void load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Your withdrawal was not saved. Check the connection and try again.');
      if (err instanceof ApiError && err.code === 'RESEARCH_NOT_GRANTED') void load();
    } finally {
      setBusy(false);
    }
  }

  if (!patient) return null;
  const empty = current !== null && !current.care.decision && !current.research.decision;

  return (
    <Panel aria-labelledby="consent">
      <PanelHeader
        className="mb-[18px]"
        icon={
          <IconCircle>
            <IconFile />
          </IconCircle>
        }
        title="Consent & Privacy"
        titleId="consent"
        subtitle="Your decisions about screening and about research use of your eye images"
        right={
          <LightButton type="button" onClick={() => setShowNotice(true)} className="min-h-[44px] px-5 text-sm">
            View consent notice
          </LightButton>
        }
      />
      {done && <SuccessBanner className="mb-3.5 px-4 py-3 rounded-pk-row">Your research consent has been withdrawn.</SuccessBanner>}

      {loadError ? (
        <LoadError message={loadError} onRetry={() => void load()} />
      ) : !current ? (
        <div className="space-y-3" role="status" aria-label="Loading your consent records">
          <Skeleton className="h-14 rounded-pk-row" />
          <Skeleton className="h-14 rounded-pk-row" />
        </div>
      ) : empty ? (
        <p className="m-0 text-sm text-pk-text2">
          No consent is recorded for your account yet. Staff record it with you before your first screening.
        </p>
      ) : (
        <>
          <InnerCard>
            {(['care', 'research'] as const).map((type) => {
              const state = current[type];
              return (
                <div key={type} className={FROW} data-testid={`consent-${type}`}>
                  <div className="flex-[1_1_300px]">
                    <div className="text-[15px] font-medium">{TYPE[type].title}</div>
                    {state.decision && (
                      <div className="text-[13px] text-pk-muted mt-0.5 tabular-nums">
                        {fmtDate(state.at)} · notice {state.noticeVersion} · {METHOD[state.method ?? ''] ?? ''}
                      </div>
                    )}
                    <div className="text-[13px] text-pk-text2 mt-1">{TYPE[type].note}</div>
                    {type === 'research' && state.decision === 'granted' && (
                      <div className="mt-3">
                        <LightButton type="button" onClick={openConfirm} className="min-h-[44px] px-5 text-sm">
                          Withdraw research consent
                        </LightButton>
                      </div>
                    )}
                  </div>
                  <DecisionPill state={state} />
                </div>
              );
            })}
          </InnerCard>

          {history.length > 0 && (
            <div className="mt-3.5">
              <button
                type="button"
                className="min-h-[44px] text-sm font-medium text-pk-link"
                aria-expanded={showHistory}
                onClick={() => setShowHistory((v) => !v)}
              >
                {showHistory ? 'Hide consent history' : `Show consent history (${history.length})`}
              </button>
              {showHistory && (
                <ul className="m-0 mt-2 p-0 list-none space-y-2" aria-label="Consent history">
                  {history.map((h) => (
                    <li key={h.id} className="text-sm text-pk-text2 tabular-nums">
                      <span className="text-pk-ink font-medium">{fmtDate(h.at)}</span> · {TYPE[h.type].title}:{' '}
                      {DECISION_LABEL[h.decision]} · notice {h.noticeVersion} · {METHOD[h.method]}
                      {h.signedBy ? ` · signed by ${h.signedBy}` : ''}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}

      {confirming && (
        <Modal label="Withdraw research consent" role="alertdialog" onClose={() => !busy && setConfirming(false)} className="max-w-[440px] pt-8 px-7 pb-7">
          <div className="absolute top-3.5 right-3.5">
            <RoundButton label="Close" onClick={() => !busy && setConfirming(false)}>
              <IconClose />
            </RoundButton>
          </div>
          <p className="m-0 mb-3 text-xl font-medium tracking-[-0.01em] leading-[1.3]">Withdraw research consent?</p>
          <ul className="m-0 mb-5 pl-5 text-sm leading-[1.6] text-pk-text2 space-y-1">
            <li>Your eye images will not be used for AI research from now on.</li>
            <li>Research use that already happened lawfully before today cannot be undone.</li>
            <li>Your screenings, reports, appointments and account stay exactly as they are.</li>
          </ul>
          {noticeFailed && <ErrorBanner className="mb-4 px-4 py-3 rounded-pk-row">The consent notice could not be loaded. Try again later.</ErrorBanner>}
          {error && <ErrorBanner className="mb-4 px-4 py-3 rounded-pk-row">{error}</ErrorBanner>}
          <div className="flex flex-wrap gap-3">
            <DarkButton onClick={() => void confirmWithdraw()} disabled={busy || !notice} aria-busy={busy || undefined}>
              {busy ? 'Withdrawing…' : 'Yes, withdraw'}
            </DarkButton>
            <LightButton onClick={() => setConfirming(false)} disabled={busy}>
              Keep my consent
            </LightButton>
          </div>
        </Modal>
      )}

      {showNotice && (
        <Modal label="Consent notice" onClose={() => setShowNotice(false)} className="max-w-[560px] pt-8 px-7 pb-7">
          <div className="absolute top-3.5 right-3.5">
            <RoundButton label="Close" onClick={() => setShowNotice(false)}>
              <IconClose />
            </RoundButton>
          </div>
          <p className="m-0 mb-1 text-xl font-medium tracking-[-0.01em]">Consent notice</p>
          {noticeFailed && <ErrorBanner className="my-3 px-4 py-3 rounded-pk-row">The consent notice could not be loaded.</ErrorBanner>}
          {notice && (
            <>
              <p className="m-0 mb-4 text-[13px] text-pk-muted">
                Current version {notice.version}
                {current?.care.noticeVersion && current.care.noticeVersion !== notice.version
                  ? ` · you consented under version ${current.care.noticeVersion}`
                  : ''}
              </p>
              <div className="max-h-[50vh] overflow-y-auto space-y-4 text-sm leading-[1.6] text-pk-text2" tabIndex={0}>
                {notice.consents.map((c) => (
                  <section key={c.type}>
                    <h3 className="m-0 mb-1 text-[15px] font-medium text-pk-ink">{c.title ?? c.label}</h3>
                    <p className="m-0 whitespace-pre-wrap">
                      {c.body ?? `The text of notice ${notice.version} is kept at the health center. Ask staff for a copy.`}
                    </p>
                  </section>
                ))}
              </div>
            </>
          )}
        </Modal>
      )}
    </Panel>
  );
}
