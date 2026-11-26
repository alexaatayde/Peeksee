import { useEffect, useState } from 'react';
import { get } from '../../lib/api';

/** GET /api/consents/notice — the notice published by the SuperAdmin. */
export interface PublishedNotice {
  version: string;
  seq: number;
  consents: { type: 'care' | 'research'; required: boolean; label: string; title: string | null; body: string | null }[];
}

export interface ConsentChoice {
  care: boolean;
  research: boolean;
}

/** Loads the current notice once; null while loading or when it can't be reached. */
export function usePublishedNotice(): { notice: PublishedNotice | null; failed: boolean } {
  const [notice, setNotice] = useState<PublishedNotice | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    get<PublishedNotice>('/api/consents/notice')
      .then((n) => (n?.version && Array.isArray(n.consents) ? setNotice(n) : setFailed(true)))
      .catch(() => setFailed(true));
  }, []);
  return { notice, failed };
}

/**
 * Patient sign-up consent: shows the published notice exactly as written and
 * the two choices — care (required) and research (optional). The server
 * checks the choice and the notice version; this is not the only gate.
 */
export function ConsentNotice({
  notice,
  failed,
  value,
  onChange,
  error,
  disabled,
}: {
  notice: PublishedNotice | null;
  failed: boolean;
  value: ConsentChoice;
  onChange: (next: ConsentChoice) => void;
  error?: string;
  disabled?: boolean;
}) {
  if (failed) {
    return (
      <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
        The privacy notice could not be loaded. Check the connection and reload this page.
      </p>
    );
  }
  if (!notice) return <p className="text-xs text-slate-400">Loading the privacy notice…</p>;

  return (
    <fieldset className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5" data-testid="consent-notice">
      <legend className="px-1 text-xs font-semibold text-slate-700">Privacy notice and consent</legend>
      {notice.consents.map((c) => (
        <div key={c.type} className="space-y-2">
          {c.body && (
            <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 bg-white p-3">
              <p className="text-xs font-semibold text-slate-800">{c.title}</p>
              <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-slate-600">{c.body}</p>
            </div>
          )}
          <label className="flex items-start gap-2 text-xs text-slate-700">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 rounded border-slate-300"
              checked={value[c.type]}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, [c.type]: e.target.checked })}
            />
            <span>
              I agree: {c.title ?? c.label}
              {c.required ? <span className="text-rose-600"> *</span> : <span className="text-slate-400"> (optional)</span>}
            </span>
          </label>
        </div>
      ))}
      {error && (
        <p role="alert" className="text-xs font-medium text-rose-700">
          {error}
        </p>
      )}
    </fieldset>
  );
}
