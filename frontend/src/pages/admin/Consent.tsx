import { useCallback, useEffect, useState } from 'react';
import { IcClock, IcShield } from '../../components/admin/icons';
import { Badge, FilterChips, formatDateTime, Modal, Note, PageTop, parseServerTime } from '../../components/admin/ui';
import { ApiError, api, get, post } from '../../lib/api';
import type { ConsentAdmin } from '../../lib/types';

type Kind = 'care' | 'research';
type Text = Record<Kind, { title: string; body: string }>;

const KINDS: { value: Kind; label: string }[] = [
  { value: 'care', label: 'Care · required' },
  { value: 'research', label: 'Research · optional' },
];
const DEFAULT_TITLES: Record<Kind, string> = {
  care: 'Consent to Eye Screening and Care',
  research: 'Consent to Use Images for Research',
};

const dayFmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** Start from the draft, else the current published text, else empty with the default titles. */
function initialText(data: ConsentAdmin): Text {
  if (data.draft) return { care: { ...data.draft.care }, research: { ...data.draft.research } };
  const pick = (k: Kind) => ({ title: data.current[k].title ?? DEFAULT_TITLES[k], body: data.current[k].body ?? '' });
  return { care: pick('care'), research: pick('research') };
}

/**
 * SuperAdmin Consent Notice (screens/Consent.html). Publishing appends a new
 * version that patients see at sign-up; consent records already given keep
 * the version they agreed to.
 */
export function Consent() {
  const [data, setData] = useState<ConsentAdmin | null>(null);
  const [text, setText] = useState<Text | null>(null);
  const [kind, setKind] = useState<Kind>('care');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<'draft' | 'publish' | null>(null);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await get<ConsentAdmin>('/api/system/consent');
      setData(res);
      setText(initialText(res));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load the consent notice');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveDraft() {
    if (!text) return;
    setBusy('draft');
    setError(null);
    setNotice(null);
    try {
      const res = await api<ConsentAdmin>('/api/system/consent/draft', { method: 'PUT', body: JSON.stringify(text) });
      setData(res);
      setNotice('Draft saved. Patients still see the published version.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to save the draft');
    } finally {
      setBusy(null);
    }
  }

  function startPublish() {
    if (!text) return;
    setError(null);
    setNotice(null);
    const missing = (['care', 'research'] as const).find((k) => text[k].title.trim().length < 3 || text[k].body.trim().length < 40);
    if (missing) {
      setKind(missing);
      setError(`Write the ${missing} notice in full (a title and at least 40 characters of text) before publishing.`);
      return;
    }
    setConfirming(true);
  }

  async function publish() {
    if (!text) return;
    setBusy('publish');
    try {
      const res = await post<ConsentAdmin>('/api/system/consent/publish', text);
      setData(res);
      setText(initialText(res));
      setConfirming(false);
      setNotice(`Published ${res.current.label}. New sign-ups agree to this version from now on.`);
    } catch (err) {
      setConfirming(false);
      setError(err instanceof ApiError ? err.message : 'Unable to publish the notice');
    } finally {
      setBusy(null);
    }
  }

  const edit = (patch: Partial<{ title: string; body: string }>) => text && setText({ ...text, [kind]: { ...text[kind], ...patch } });

  return (
    <>
      <PageTop
        crumb="System / Consent Notice"
        title="Consent Notice"
        sub="The text patients agree to at sign-up and walk-in registration."
        action={
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <button className="btn2" type="button" onClick={() => void saveDraft()} disabled={!text || busy !== null}>
              {busy === 'draft' ? 'Saving…' : 'Save draft'}
            </button>
            <button className="btn" type="button" onClick={startPublish} disabled={!text || busy !== null}>
              Publish as {data?.nextLabel ?? '…'}
            </button>
          </div>
        }
      />

      {error && <Note role="alert">{error}</Note>}
      {notice && (
        <Note tone="blue" role="status">
          {notice}
        </Note>
      )}

      <div className="row">
        <section className="panel" style={{ flex: '999 1 560px', minWidth: 0 }} aria-labelledby="h-edit">
          <div className="ph">
            <h2 className="pt" id="h-edit">
              Edit notice
            </h2>
            <FilterChips label="Consent type" options={KINDS} value={kind} onChange={setKind} />
          </div>
          {text ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="fld">
                <label htmlFor="c-title">Title</label>
                <input className="inp" id="c-title" value={text[kind].title} onChange={(e) => edit({ title: e.target.value })} />
              </div>
              <div className="fld">
                <label htmlFor="c-body">Notice text</label>
                <textarea
                  className="inp"
                  id="c-body"
                  style={{ minHeight: 280 }}
                  value={text[kind].body}
                  placeholder={`Write the ${kind} consent text here: what is collected, why, who can see it, how long it is kept, and how to withdraw.`}
                  onChange={(e) => edit({ body: e.target.value })}
                />
                <span className="hint">
                  Patients see this exactly as written. Publishing creates a new version; past consents keep the version they agreed to.
                </span>
              </div>
              {data?.draft && (
                <span className="t2">
                  Draft saved {formatDateTime(data.draft.savedAt)} by {data.draft.savedBy}
                </span>
              )}
            </div>
          ) : (
            !error && <p className="t2">Loading…</p>
          )}
        </section>

        <section className="panel" style={{ flex: '1 1 320px', minWidth: 0 }} aria-labelledby="h-ver">
          <div className="ph">
            <span className="ph-i">
              <IcClock />
            </span>
            <h2 className="pt" id="h-ver">
              Versions
            </h2>
          </div>
          <div className="tbl">
            {data?.versions.map((v) => (
              <div key={v.seq} className="tr r" style={{ gridTemplateColumns: '1fr auto' }}>
                <span>
                  <span className="t1" style={{ display: 'block' }}>
                    {v.label}
                  </span>
                  <span className="t2">
                    Published {dayFmt.format(parseServerTime(v.publishedAt))} · {v.agreed.care} agreed
                    {!v.textStored && ' · text not stored in PeekSee'}
                  </span>
                </span>
                <Badge tone={v.current ? 'on' : 'neu'}>{v.current ? 'Current' : 'Retired'}</Badge>
              </div>
            ))}
          </div>
          <div style={{ marginTop: 16 }}>
            <Note tone="blue">Consent records are append-only and can't be edited.</Note>
          </div>
        </section>
      </div>

      {confirming && data && (
        <Modal title={`Publish ${data.nextLabel}?`} icon={<IcShield />} onClose={() => setConfirming(false)}>
          <p style={{ margin: 0, color: '#2C4A75' }}>
            Patients see the new text right away, and new sign-ups must agree to {data.nextLabel}. Consents already given stay linked to the
            version the patient agreed to. A published version can't be edited — publish another to change it.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'flex-end' }}>
            <button className="btn2" type="button" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button className="btn" type="button" onClick={() => void publish()} disabled={busy === 'publish'}>
              {busy === 'publish' ? 'Publishing…' : `Publish ${data.nextLabel}`}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
