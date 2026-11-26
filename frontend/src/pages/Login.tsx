import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { Logo } from '../components/Logo';
import { Field, PasswordField, SubmitButton } from '../components/form';
import { ApiError } from '../lib/api';
import type { EmailDelivery } from '../lib/types';
import { portalForRole, portalHome, useAuth, type Portal } from '../stores/auth';

export type PortalRole = Portal;

const PORTAL_LABEL: Record<PortalRole, string> = {
  admin: 'Admin',
  healthworker: 'Healthworker',
  patient: 'Patient',
};

const WELCOME_TITLE: Record<PortalRole, string> = {
  admin: 'Welcome Admin',
  healthworker: 'Welcome Back',
  patient: 'Welcome Back',
};

const PORTAL_MESSAGE =
  'This account is not authorized to access this portal. Please use the correct portal for your account type.';

/** Stitch sign-in page, one code path for all three portals (role from URL).
 *  Each portal signs in ONLY through its own endpoint. */
export function Login() {
  const { role: roleParam } = useParams<{ role: string }>();
  const role: PortalRole = roleParam === 'admin' || roleParam === 'healthworker' ? roleParam : 'patient';
  const [searchParams] = useSearchParams();
  const expired = searchParams.get('expired') === '1';

  const login = useAuth((s) => s.login);
  const user = useAuth((s) => s.user);
  const status = useAuth((s) => s.status);
  const patientId = useAuth((s) => s.patientId);
  const clearExpiredFlag = useAuth((s) => s.clearExpiredFlag);
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Unverified-email state (403 EMAIL_UNVERIFIED): the credentials were
  // right, the account just needs the emailed link first — offer a resend.
  const [resending, setResending] = useState(false);
  const [resendNote, setResendNote] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  const RESEND_COOLDOWN_SECONDS = 60;

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  async function onResendVerification() {
    setResending(true);
    setResendError(null);
    setResendNote(null);
    try {
      const res = await fetch('/api/auth/patient/resend-verification', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const body = (await res.json()) as {
        delivery?: EmailDelivery;
        message?: string;
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new ApiError(res.status, 'ERROR', body.error?.message ?? 'Unable to resend the email');
      }
      setResendNote(body.message ?? 'Verification email sent.');
      setResendCooldown(RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      setResendError(err instanceof ApiError ? err.message : 'Unable to resend the email. Try again.');
    } finally {
      setResending(false);
    }
  }

  useEffect(() => {
    if (expired) setError('Your session has expired. Please sign in again.');
    // Consume the flag once shown.
    clearExpiredFlag();
  }, [expired, clearExpiredFlag]);

  // A signed-in user opening a portal URL: their own portal bounces them to
  // its home; another portal shows the server's authorization message.
  const sessionPortal = user ? portalForRole(user.role) : null;
  const portalMismatch = status === 'signedIn' && sessionPortal !== null && sessionPortal !== role;
  useEffect(() => {
    if (status === 'signedIn' && sessionPortal === role) {
      navigate(portalHome(sessionPortal, patientId, user?.role), { replace: true });
    }
  }, [status, sessionPortal, role, patientId, navigate, user?.role]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    const errs: typeof fieldErrors = {};
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errs.email = 'Enter a valid email address';
    if (!password) errs.password = 'Password is required';
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) {
      setSubmitting(false);
      return;
    }

    setLoading(true);
    setError(null);
    setErrorCode(null);
    setResendNote(null);
    setResendError(null);
    try {
      await login(email, password, role);
      const state = useAuth.getState();
      navigate(portalHome(state.portal ?? role, state.patientId, state.user?.role));
    } catch (err) {
      // Show the SERVER's message verbatim (Stitch error style below). The
      // code drives the extra unverified-email resend affordance.
      setError(err instanceof ApiError ? err.message : 'Unable to sign in. Try again.');
      setErrorCode(err instanceof ApiError ? err.code : null);
    } finally {
      setLoading(false);
      setSubmitting(false);
    }
  }

  if (portalMismatch) {
    return (
      <AuthChrome portal={PORTAL_LABEL[role]}>
        <div className="w-full max-w-[440px]">
          <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card text-center space-y-4">
            <span className="material-symbols-outlined text-4xl text-rose-500" aria-hidden>
              gpp_bad
            </span>
            <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5 leading-relaxed">
              {PORTAL_MESSAGE}
            </p>
            <Link
              to={`/login/${sessionPortal}`}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 py-2.5 rounded-full text-sm font-semibold text-white bg-[#185699] hover:bg-[#154c84] transition-colors shadow-sm"
            >
              <span>Go to my portal</span>
            </Link>
          </div>
        </div>
      </AuthChrome>
    );
  }

  return (
    <AuthChrome portal={PORTAL_LABEL[role]}>
      <div className="w-full max-w-[440px]">
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card">
          <div className="text-center mb-5">
            <div className="flex items-center justify-center gap-2 mb-3">
              <Logo className="h-10 w-auto" />
            </div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1.5">{WELCOME_TITLE[role]}</h1>
          </div>

          {error && (
            <p
              role="alert"
              className="mb-4 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5"
            >
              {error}
            </p>
          )}

          {/* Unverified-email state: the credentials were correct — offer a
              resend with a cooldown. The note repeats the server's honest
              delivery outcome (sent / queued / unavailable). */}
          {errorCode === 'EMAIL_UNVERIFIED' && (
            <div className="mb-4 p-3.5 bg-sky-50 border border-sky-200 rounded-xl text-left space-y-2">
              <div className="flex items-start gap-2.5">
                <span className="material-symbols-outlined text-[#185699] text-[18px] mt-0.5" aria-hidden>
                  mark_email_unread
                </span>
                <p className="text-[11px] leading-relaxed text-slate-600">
                  Check your inbox for the verification link we sent when you registered. Didn&apos;t get it? You
                  can send it again below.
                </p>
              </div>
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
              <button
                type="button"
                disabled={resending || resendCooldown > 0}
                onClick={() => void onResendVerification()}
                className="w-full px-4 bg-white hover:bg-sky-50 border border-sky-300 text-[#185699] text-sm font-semibold tracking-wide shadow-sm flex items-center justify-center gap-2 rounded-full py-2.5 transition-colors disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:bg-white min-h-[44px]"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden>
                  forward_to_inbox
                </span>
                <span>
                  {resending
                    ? 'Sending…'
                    : resendCooldown > 0
                      ? `Resend available in ${resendCooldown}s`
                      : 'Resend Verification Email'}
                </span>
              </button>
            </div>
          )}

          <form className="space-y-4" onSubmit={(e) => void onSubmit(e)} noValidate>
            <Field
              id="email"
              label="Email address"
              type="email"
              autoComplete="email"
              placeholder="e.g. bhw.jeangrey@peeksee.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              error={fieldErrors.email}
              disabled={loading}
            />
            <PasswordField
              id="password"
              label="Password"
              autoComplete="current-password"
              placeholder="••••••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              error={fieldErrors.password}
              disabled={loading}
            />
            <div className="flex items-center justify-between text-xs pt-0.5">
              <span />
              <Link
                to={role === 'patient' ? '/forgot-password/patient' : '/forgot-password'}
                className="text-xs font-medium text-sky-700 hover:text-sky-800 hover:underline transition-colors"
              >
                Forgot password?
              </Link>
            </div>
            <SubmitButton loading={loading} disabled={submitting && !loading}>
              <span>Sign In</span>
            </SubmitButton>
          </form>
          <div className="mt-4 text-center">
            <p className="text-xs text-slate-600 font-normal">
              Don&apos;t have an account?{' '}
              <Link className="text-sky-700 font-semibold hover:underline ml-1" to={`/register/${role}`}>
                Sign up
              </Link>
            </p>
          </div>
        </div>
      </div>
    </AuthChrome>
  );
}
