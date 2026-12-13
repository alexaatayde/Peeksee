import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { PasswordField, SubmitButton } from '../components/form';
import { ApiError, post } from '../lib/api';

type State = 'checking' | 'ready' | 'done' | 'expired' | 'used' | 'invalid';

const ICON: Record<State, string> = {
  checking: 'hourglass_top',
  ready: 'person_check',
  done: 'verified',
  expired: 'schedule',
  used: 'done_all',
  invalid: 'error',
};
const TITLE: Record<State, string> = {
  checking: 'Checking your link…',
  ready: 'Activate your account',
  done: 'Your account is active',
  expired: 'Invitation expired',
  used: 'Invitation already used',
  invalid: 'Link not valid',
};
const STATE_FOR_CODE: Record<string, State> = {
  TOKEN_EXPIRED: 'expired',
  TOKEN_USED: 'used',
  TOKEN_REVOKED: 'invalid',
  INVALID_TOKEN: 'invalid',
};
const MIN_LENGTH_HINT = 8;

/**
 * Patient account activation (P6), opened from the invitation email a
 * health center sends after registering a walk-in patient:
 * /activate-account#token=…. The token sits in the URL fragment (never sent
 * to the server in the request line or a Referer); it is read once, removed
 * from the address bar, and kept only in memory. No sign-in is needed.
 */
export function ActivateAccount() {
  const token = useRef<string>('');
  const started = useRef(false);
  const [state, setState] = useState<State>('checking');
  const [message, setMessage] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [fieldError, setFieldError] = useState<{ password?: string; confirm?: string }>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (started.current) return; // StrictMode runs effects twice in development
    started.current = true;
    token.current = new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (!token.current) {
      setState('invalid');
      setMessage('This link is missing its activation code. Open the link from your invitation email again.');
      return;
    }
    post<{ email: string }>('/api/auth/patient/invitation/check', { token: token.current })
      .then((res) => {
        setEmail(res.email);
        setState('ready');
      })
      .catch((err: unknown) => {
        setState(err instanceof ApiError ? (STATE_FOR_CODE[err.code] ?? 'invalid') : 'invalid');
        setMessage(err instanceof ApiError ? err.message : 'Unable to check this link. Check the connection and reload.');
      });
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const errors: typeof fieldError = {};
    if (password.length < MIN_LENGTH_HINT) errors.password = `Use at least ${MIN_LENGTH_HINT} characters`;
    else if (password.length > 128) errors.password = 'Use at most 128 characters';
    if (confirm !== password) errors.confirm = 'The passwords do not match';
    setFieldError(errors);
    if (errors.password || errors.confirm) return;
    setSubmitting(true);
    setMessage(null);
    try {
      const res = await post<{ message: string; email: string }>('/api/auth/patient/invitation/accept', { token: token.current, password });
      token.current = '';
      setPassword('');
      setConfirm('');
      setEmail(res.email);
      setState('done');
      setMessage(res.message);
    } catch (err) {
      if (err instanceof ApiError && STATE_FOR_CODE[err.code]) {
        setState(STATE_FOR_CODE[err.code]);
        setMessage(err.message);
      } else if (err instanceof ApiError && err.code === 'VALIDATION') {
        setFieldError({ password: err.message }); // the unit's password rules
      } else {
        setMessage(err instanceof ApiError ? err.message : 'Unable to activate the account. Try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  const bad = state === 'expired' || state === 'used' || state === 'invalid';
  return (
    <AuthChrome portal="Patient">
      <div className="w-full max-w-[440px]">
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card space-y-4">
          <div className="text-center">
            <span
              className={`material-symbols-outlined text-4xl ${
                state === 'done' ? 'text-emerald-600' : bad ? (state === 'expired' ? 'text-amber-500' : 'text-rose-500') : 'text-sky-600'
              }`}
              aria-hidden
            >
              {ICON[state]}
            </span>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight">{TITLE[state]}</h1>
            {message && (
              <p role={bad ? 'alert' : 'status'} className="text-xs font-medium text-slate-600 mt-2 leading-relaxed">
                {message}
              </p>
            )}
          </div>

          {state === 'ready' && (
            <form className="space-y-4" onSubmit={(e) => void onSubmit(e)} noValidate>
              <p className="text-xs text-slate-500 leading-relaxed">
                Your health center created a PeekSee patient account for{' '}
                <b className="text-slate-800 break-all">{email}</b>. Choose your own password to activate it. Use at least{' '}
                {MIN_LENGTH_HINT} characters (your health center may require more). Nobody at the health center will know it.
              </p>
              <PasswordField
                id="new-password"
                label="New password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                error={fieldError.password}
                disabled={submitting}
              />
              <PasswordField
                id="confirm-password"
                label="Confirm new password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                error={fieldError.confirm}
                disabled={submitting}
              />
              <SubmitButton loading={submitting}>
                <span>{submitting ? 'Activating…' : 'Activate account'}</span>
              </SubmitButton>
            </form>
          )}

          {state === 'done' && email && (
            <p className="text-xs text-slate-500 text-center leading-relaxed">
              Sign in with <b className="text-slate-800 break-all">{email}</b> and the password you just chose.
            </p>
          )}

          {(state === 'done' || bad) && (
            <div className="flex flex-col items-center gap-3">
              <Link
                to="/login/patient"
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-full text-sm font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition-colors shadow-sm"
              >
                <span>{state === 'done' ? 'Sign in to the Patient Portal' : 'Go to Patient sign-in'}</span>
              </Link>
              {bad && (
                <p className="text-xs text-slate-500 text-center leading-relaxed">
                  {state === 'used'
                    ? 'Forgot the password you chose? Use “Forgot password” on the sign-in page.'
                    : 'Ask your health center to send you a new invitation.'}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </AuthChrome>
  );
}
