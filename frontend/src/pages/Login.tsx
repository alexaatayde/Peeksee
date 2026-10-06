import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { Field, PasswordField, SubmitButton } from '../components/form';
import { ApiError } from '../lib/api';
import { useAuth } from '../stores/auth';

export type PortalRole = 'admin' | 'healthworker' | 'patient';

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

/** Stitch sign-in page, one code path for all three portals (role from URL). */
export function Login() {
  const { role: roleParam } = useParams<{ role: string }>();
  const role: PortalRole = roleParam === 'admin' || roleParam === 'healthworker' ? roleParam : 'patient';
  const [searchParams] = useSearchParams();
  const expired = searchParams.get('expired') === '1';

  const login = useAuth((s) => s.login);
  const clearExpiredFlag = useAuth((s) => s.clearExpiredFlag);
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; password?: string }>({});
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (expired) setError('Your session has expired. Please sign in again.');
    // Consume the flag once shown.
    clearExpiredFlag();
  }, [expired, clearExpiredFlag]);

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
    try {
      await login(email, password);
      navigate('/dashboard');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to sign in. Try again.');
    } finally {
      setLoading(false);
      setSubmitting(false);
    }
  }

  return (
    <AuthChrome portal={PORTAL_LABEL[role]}>
      <div className="w-full max-w-[440px]">
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card">
          <div className="text-center mb-5">
            <div className="flex items-center justify-center gap-2 mb-3">
              <img alt="Peeksee Logo" className="w-auto object-contain h-12" src="/logo_peeksee.svg" />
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
                to="/forgot-password"
                className="text-xs font-medium text-sky-700 hover:text-sky-800 hover:underline transition-colors"
              >
                Forgot password?
              </Link>
            </div>
            <SubmitButton loading={loading} disabled={submitting && !loading}>
              <span>Sign In</span>
              <span className="material-symbols-outlined text-[18px]" aria-hidden>
                arrow_forward
              </span>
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
