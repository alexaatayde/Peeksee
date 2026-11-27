import { useState, type FormEvent } from 'react';
import { DarkButton, ErrorBanner, INPUT_CLASS, LightButton, SuccessBanner } from './ui';
import { ApiError } from '../../lib/api';
import { cancelEmailChange, requestEmailChange, resendEmailChange } from '../../lib/patientApi';
import { useAuth } from '../../stores/auth';

const FROW = 'flex flex-wrap items-center gap-x-6 gap-y-2 py-3.5 px-5 border-t border-[#E9F0FA] first:border-t-0';
const FLBL = 'flex-[0_0_220px] max-[760px]:basis-full text-[15px] font-medium';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Profile → Email (audit M1). The current address is the verified sign-in
 * and password-recovery address. A new address is only requested here: we
 * send a confirmation link to it, and the account switches when its owner
 * opens that link (the /confirm-email page).
 */
export function EmailChangeRow() {
  const user = useAuth((s) => s.user);
  const setUser = useAuth((s) => s.setUser);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  if (!user) return null;
  const pending = user.pendingEmail ?? null;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!EMAIL_RE.test(value.trim())) {
      setError('Enter a valid email address');
      return;
    }
    void run(async () => {
      setUser(await requestEmailChange(value));
      setEditing(false);
      setValue('');
      setNote('Confirmation link sent. Open it from the new inbox to finish the change.');
    });
  };

  return (
    <div className={FROW}>
      <span className={FLBL}>Email</span>
      <div className="flex-[1_1_300px] min-w-0 space-y-2.5">
        <div className="text-[15px] break-all">
          {user.email} <span className="text-[13px] text-pk-muted">· used to sign in</span>
        </div>
        {note && <SuccessBanner className="px-4 py-3 rounded-pk-row">{note}</SuccessBanner>}
        {error && <ErrorBanner className="px-4 py-3 rounded-pk-row">{error}</ErrorBanner>}
        {pending ? (
          <div role="status" className="rounded-pk-row bg-pk-fill px-4 py-3 text-sm text-pk-text2 leading-[1.5]">
            Waiting for confirmation: <strong className="text-pk-ink font-medium break-all">{pending}</strong>. Open the link we sent to
            that address. Until then, keep signing in with {user.email}.
            <div className="flex flex-wrap gap-2.5 mt-3">
              <LightButton type="button" disabled={busy} onClick={() => void run(async () => {
                await resendEmailChange();
                setNote('A new confirmation link is on its way. Earlier links no longer work.');
              })} className="min-h-[44px] px-5 text-sm">
                Resend link
              </LightButton>
              <LightButton type="button" disabled={busy} onClick={() => void run(async () => {
                setUser(await cancelEmailChange());
                setNote('Email change cancelled.');
              })} className="min-h-[44px] px-5 text-sm">
                Cancel change
              </LightButton>
            </div>
          </div>
        ) : editing ? (
          <form className="flex flex-wrap items-end gap-3" onSubmit={submit} noValidate>
            <div className="flex-[1_1_240px] max-w-[340px]">
              <label htmlFor="new-email" className="block text-[13px] text-pk-muted mb-1.5">
                New email address
              </label>
              <input
                id="new-email"
                className={INPUT_CLASS}
                type="email"
                autoComplete="email"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                disabled={busy}
              />
            </div>
            <DarkButton type="submit" disabled={busy} aria-busy={busy || undefined} className="!min-h-[48px] !px-[22px]">
              Send confirmation link
            </DarkButton>
            <LightButton type="button" disabled={busy} onClick={() => setEditing(false)} className="!min-h-[48px] px-5">
              Cancel
            </LightButton>
          </form>
        ) : (
          <LightButton type="button" onClick={() => setEditing(true)} className="min-h-[44px] px-5 text-sm">
            Change email
          </LightButton>
        )}
      </div>
    </div>
  );
}
