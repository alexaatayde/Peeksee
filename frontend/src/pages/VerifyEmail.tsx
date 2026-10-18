import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { Field, SubmitButton } from '../components/form';
import { ApiError, post } from '../lib/api';
import type { EmailDelivery } from '../lib/types';

/**
 * Email verification landing (public): the verification link from the email
 * carries a one-time token in the URL. The token is submitted immediately to
 * the backend — it is never stored, logged, or displayed beyond this flow.
 * Distinct server codes drive the states: success / expired / used / invalid.
 */
type VerifyState = 'verifying' | 'verified' | 'expired' | 'used' | 'invalid';

const STATE_ICON: Record<VerifyState, string> = {
  verifying: 'hourglass_top',
  verified: 'verified',
  expired: 'schedule',
  used: 'done_all',
  invalid: 'error',
};

const STATE_TITLE: Record<VerifyState, string> = {
  verifying: 'Verifying…',
  verified: 'Email verified',
  expired: 'Verification link expired',
  used: 'Link already used',
  invalid: 'Verification failed',
};

const RESEND_COOLDOWN_SECONDS = 60;

export function VerifyEmail() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') ?? '';

  const [status, setStatus] = useState<VerifyState>('verifying');
  const [message, setMessage] = useState<string | null>(null);

  // Resend form state (when the link was invalid/expired/used).
  const [email, setEmail] = useState('');
  const [resending, setResending] = useState(false);
  const [resendNote, setResendNote] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  // The token is strictly single-use: the submission must happen EXACTLY
  // once per mount (React StrictMode re-runs effects in development, and a
  // second request would consume the replay and show a false failure).
  const submittedRef = useRef(false);

  useEffect(() => {
    if (!token) {
      setStatus('invalid');
      setMessage('This verification link is missing its token. Request a new one below.');
      return;
    }
    if (submittedRef.current) return;
    submittedRef.current = true;
    (async () => {
      try {
        const res = await post<{ message?: string }>('/api/auth/patient/verify-email', { token });
        setStatus('verified');
        setMessage(res.message ?? 'Your email address is verified.');
      } catch (err) {
        if (err instanceof ApiError && err.code === 'TOKEN_EXPIRED') {
          setStatus('expired');
        } else if (err instanceof ApiError && err.code === 'TOKEN_USED') {
          setStatus('used');
        } else {
          setStatus('invalid');
        }
        setMessage(err instanceof ApiError ? err.message : 'Unable to verify this link.');
      }
    })();
  }, [token]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  async function onResend(e: FormEvent) {
    e.preventDefault();
    setResending(true);
    setResendError(null);
    setResendNote(null);
    try {
      const res = await post<{ delivery?: EmailDelivery; message?: string }>(
        '/api/auth/patient/resend-verification',
        { email },
      );
      setResendNote(res.message ?? 'Verification email sent.');
      setResendCooldown(RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      setResendError(err instanceof ApiError ? err.message : 'Unable to resend the email. Try again.');
    } finally {
      setResending(false);
    }
  }

  return (
    <AuthChrome portal="Patient">
      <div className="w-full max-w-[440px]">
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card text-center space-y-4">
          <span
            className={`material-symbols-outlined text-4xl ${
              status === 'verified'
                ? 'text-emerald-600'
                : status === 'verifying'
                  ? 'text-sky-600'
                  : status === 'expired'
                    ? 'text-amber-500'
                    : 'text-rose-500'
            }`}
            aria-hidden
          >
            {STATE_ICON[status]}
          </span>
          <div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight">{STATE_TITLE[status]}</h1>
            {message && (
              <p role="status" className="text-xs font-medium text-slate-600 mt-2 leading-relaxed">
                {message}
              </p>
            )}
          </div>

          {status === 'verified' && (
            <p className="text-xs text-slate-500 leading-relaxed">
              Your email is verified — you can sign in now. Your Patient ID is issued at the health center when
              staff verify your identity.
            </p>
          )}

          {status !== 'verifying' && (
            <Link
              to="/login/patient"
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-full text-sm font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition-colors shadow-sm"
            >
              <span>{status === 'verified' ? 'Sign in to Patient Portal' : 'Go to Patient sign-in'}</span>
            </Link>
          )}

          {status !== 'verifying' && status !== 'verified' && (
            <form onSubmit={onResend} className="space-y-3 pt-3 border-t border-slate-100 text-left" noValidate>
              <p className="text-xs font-semibold text-slate-700">Resend Verification Email</p>
              <Field
                id="verify-email-resend"
                label="Email Address"
                type="email"
                autoComplete="email"
                placeholder="e.g. patient@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={resending}
              />
              {resendNote && (
                <p role="status" className="text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2.5">
                  {resendNote}
                </p>
              )}
              {resendError && (
                <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
                  {resendError}
                </p>
              )}
              <SubmitButton
                loading={resending}
                disabled={resending || resendCooldown > 0 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)}
              >
                <span>
                  {resending
                    ? 'Sending…'
                    : resendCooldown > 0
                      ? `Resend available in ${resendCooldown}s`
                      : 'Resend Verification Email'}
                </span>
              </SubmitButton>
            </form>
          )}
        </div>
      </div>
    </AuthChrome>
  );
}
