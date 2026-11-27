import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { Field, SubmitButton } from '../components/form';
import { Logo } from '../components/Logo';
import { ApiError, post } from '../lib/api';

const CARD = 'bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card';
const PRIMARY_LINK =
  'w-full px-4 bg-[#185699] hover:bg-[#0e437c] text-white text-sm font-semibold tracking-wide shadow-sm flex items-center justify-center gap-2 rounded-full py-2.5 transition-colors min-h-[44px]';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Patient portal (audit H4): request a reset link by email. The answer is
 * the same whether or not the address has an account, so nothing about
 * accounts is revealed here.
 */
function PatientForgotPassword() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!EMAIL_RE.test(email.trim())) {
      setError('Enter a valid email address');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await post<{ message: string }>('/api/auth/patient/forgot-password', { email: email.trim() });
      setSent(res.message);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to send the request. Check the connection and try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthChrome portal="Patient">
      <div className="w-full max-w-[440px]">
        <div className={CARD}>
          <div className="flex items-center justify-center gap-2 mb-3">
            <Logo className="h-10 w-auto" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1.5 text-center">Forgot password?</h1>
          {sent ? (
            <div className="space-y-4">
              <p role="status" className="text-sm text-slate-600 leading-relaxed text-center">
                {sent}
              </p>
              <Link to="/login/patient" className={PRIMARY_LINK}>
                <span>Back to Patient sign-in</span>
              </Link>
            </div>
          ) : (
            <>
              <p className="text-sm text-slate-500 leading-relaxed mb-6 text-center">
                Enter the email address of your Patient Portal account. We&apos;ll email you a link to choose a new password.
              </p>
              <form className="space-y-4" onSubmit={(e) => void onSubmit(e)} noValidate>
                <Field
                  id="forgot-email"
                  label="Email address"
                  type="email"
                  autoComplete="email"
                  placeholder="e.g. patient@example.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setError(null);
                  }}
                  error={error ?? undefined}
                  disabled={loading}
                />
                <SubmitButton loading={loading}>
                  <span>{loading ? 'Sending…' : 'Send reset link'}</span>
                </SubmitButton>
              </form>
              <div className="mt-4 text-center">
                <Link to="/login/patient" className="text-xs font-medium text-sky-700 hover:text-sky-800 hover:underline">
                  Back to Patient sign-in
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    </AuthChrome>
  );
}

/** Staff accounts: no email reset on the unit; the SuperAdmin issues a temporary password. */
function StaffForgotPassword() {
  return (
    <AuthChrome portal="Peeksee">
      <div className="w-full max-w-[440px]">
        <div className={`${CARD} text-center`}>
          <div className="flex items-center justify-center gap-2 mb-3">
            <Logo className="h-10 w-auto" />
          </div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1.5">Forgot password?</h1>
          <p className="text-sm text-slate-500 leading-relaxed mb-6">
            Staff passwords are reset by your SuperAdmin. Ask them to issue a temporary password for your account; you&apos;ll
            choose a new one when you sign in.
          </p>
          <Link to="/login" className={PRIMARY_LINK}>
            <span>Back to Sign In</span>
          </Link>
        </div>
      </div>
    </AuthChrome>
  );
}

export function ForgotPassword() {
  const { role } = useParams<{ role: string }>();
  return role === 'patient' ? <PatientForgotPassword /> : <StaffForgotPassword />;
}
