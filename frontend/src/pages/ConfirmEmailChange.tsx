import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { ApiError, post } from '../lib/api';
import { useAuth } from '../stores/auth';

type State = 'confirming' | 'done' | 'expired' | 'used' | 'invalid' | 'taken' | 'failed';

const TITLE: Record<State, string> = {
  confirming: 'Confirming your new email…',
  done: 'New email confirmed',
  expired: 'Link expired',
  used: 'Link already used',
  invalid: 'Link not valid',
  taken: 'Email already in use',
  failed: 'Could not confirm',
};
const ICON: Record<State, string> = {
  confirming: 'hourglass_top',
  done: 'verified',
  expired: 'schedule',
  used: 'done_all',
  invalid: 'error',
  taken: 'error',
  failed: 'error',
};
const FOR_CODE: Record<string, State> = { TOKEN_EXPIRED: 'expired', TOKEN_USED: 'used', INVALID_TOKEN: 'invalid', CONFLICT: 'taken' };

/**
 * Patient email change confirmation (audit M1), opened from the link sent to
 * the NEW address: /confirm-email#token=… The token is read from the URL
 * fragment once, removed from the address bar and submitted exactly once.
 */
export function ConfirmEmailChange() {
  const started = useRef(false);
  const [state, setState] = useState<State>('confirming');
  const [message, setMessage] = useState<string | null>(null);
  const status = useAuth((s) => s.status);
  const fetchMe = useAuth((s) => s.fetchMe);

  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice in development
    started.current = true;
    const token = new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (!token) {
      setState('invalid');
      setMessage('This link is missing its confirmation code. Request a new one from your account settings.');
      return;
    }
    post<{ message: string }>('/api/auth/patient/confirm-email-change', { token })
      .then((res) => {
        setState('done');
        setMessage(res.message);
        if (useAuth.getState().status === 'signedIn') void fetchMe(); // show the new address
      })
      .catch((err: unknown) => {
        setState(err instanceof ApiError ? (FOR_CODE[err.code] ?? 'failed') : 'failed');
        setMessage(err instanceof ApiError ? err.message : 'Unable to confirm right now. Check the connection and open the link again.');
      });
  }, [fetchMe]);

  const ok = state === 'done';
  return (
    <AuthChrome portal="Patient">
      <div className="w-full max-w-[440px]">
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card text-center space-y-4">
          <span
            className={`material-symbols-outlined text-4xl ${ok ? 'text-emerald-600' : state === 'confirming' ? 'text-sky-600' : 'text-rose-500'}`}
            aria-hidden
          >
            {ICON[state]}
          </span>
          <div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight">{TITLE[state]}</h1>
            {message && (
              <p role="status" className="text-xs font-medium text-slate-600 mt-2 leading-relaxed">
                {message}
              </p>
            )}
          </div>
          {state !== 'confirming' && (
            <Link
              to={status === 'signedIn' ? '/patient/settings' : '/login/patient'}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-full text-sm font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition-colors shadow-sm"
            >
              <span>{status === 'signedIn' ? 'Back to account settings' : 'Go to Patient sign-in'}</span>
            </Link>
          )}
        </div>
      </div>
    </AuthChrome>
  );
}
