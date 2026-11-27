import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { Logo } from '../components/Logo';
import { Field, PasswordField, SelectField, SubmitButton } from '../components/form';
import { useMeta } from '../stores/meta';
import { ConsentNotice, usePublishedNotice, type ConsentChoice } from '../components/patient/ConsentNotice';
import { ApiError, get } from '../lib/api';
import type { EmailDelivery } from '../lib/types';
import { portalForRole, portalHome, useAuth, type Portal } from '../stores/auth';

export type RegisterRole = Portal;

const PORTAL_LABEL: Record<RegisterRole, string> = {
  admin: 'Admin',
  healthworker: 'Healthworker',
  patient: 'Patient',
};

const PORTAL_MESSAGE =
  'This account is not authorized to access this portal. Please use the correct portal for your account type.';

interface Facility {
  code: string;
  name: string;
  type: string;
}

/** Stitch sign-up page. One route, three role variants — each portal submits
 *  ONLY to its own sign-up endpoint; the role is assigned by the server.
 *  - patient: self-registration → Patient ID assigned automatically; sign-in after email verification
 *  - healthworker: registration → pending until a SuperAdmin approves
 *  - admin: access request → pending, cannot sign in until SuperAdmin approval
 */
export function Register() {
  const { role: roleParam } = useParams<{ role: string }>();
  const role: RegisterRole =
    roleParam === 'admin' || roleParam === 'healthworker' ? roleParam : 'patient';

  const user = useAuth((s) => s.user);
  const status = useAuth((s) => s.status);
  const patientId = useAuth((s) => s.patientId);
  const navigate = useNavigate();

  const [facilities, setFacilities] = useState<Facility[]>([]);
  const [facilitiesLoading, setFacilitiesLoading] = useState(role === 'healthworker');
  const [facilitiesError, setFacilitiesError] = useState<string | null>(null);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [dob, setDob] = useState('');
  const [gender, setGender] = useState('');
  const [address, setAddress] = useState('');
  const [facilityCode, setFacilityCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  // Patients agree to the notice published by the SuperAdmin (care required, research optional).
  const { notice, failed: noticeFailed } = usePublishedNotice();
  const patientSignup = useMeta((s) => s.patientSignup);
  const [consent, setConsent] = useState<ConsentChoice>({ care: false, research: false });

  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  // Check-your-email state: the delivery outcome + message come from the
  // server (sign-up response / resend response). The UI never invents
  // "email sent" — it repeats exactly what the server reported.
  const [emailDelivery, setEmailDelivery] = useState<EmailDelivery | null>(null);
  const [emailNote, setEmailNote] = useState<string | null>(null);
  // Development builds of the backend explain a failed send (stage + SMTP
  // code, never credentials). Production never sends it.
  const [emailDiagnostic, setEmailDiagnostic] = useState<{ stage: string; code?: string; responseCode?: number; hint: string } | null>(null);
  const [resending, setResending] = useState(false);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  /** Client-side cooldown between resends (the server rate limit sits on top). */
  const RESEND_COOLDOWN_SECONDS = 60;

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  async function resendVerification() {
    setResending(true);
    setResendError(null);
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
      // Never assume "sent" when the server did not say so.
      setEmailDelivery(body.delivery ?? 'unavailable');
      setEmailNote(body.message ?? null);
      if (body.delivery === 'sent') setEmailDiagnostic(null);
      setResendCooldown(RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      setResendError(err instanceof ApiError ? err.message : 'Unable to resend the email. Try again.');
    } finally {
      setResending(false);
    }
  }

  useEffect(() => {
    if (role !== 'healthworker') return;
    setFacilitiesLoading(true);
    get<{ facilities: Facility[] }>('/api/facilities')
      .then((res) => setFacilities(res.facilities))
      .catch(() => setFacilitiesError('Unable to load the facility list. Try again.'))
      .finally(() => setFacilitiesLoading(false));
  }, [role]);

  // A signed-in user opening a portal URL: their own portal bounces them to
  // its home; another portal shows the server's authorization message.
  const sessionPortal = user ? portalForRole(user.role) : null;
  const portalMismatch = status === 'signedIn' && sessionPortal !== null && sessionPortal !== role;
  useEffect(() => {
    if (status === 'signedIn' && sessionPortal === role) {
      navigate(portalHome(sessionPortal, patientId, user?.role), { replace: true });
    }
  }, [status, sessionPortal, role, patientId, navigate, user?.role]);

  function validate(): Record<string, string> {
    const errs: Record<string, string> = {};
    if (fullName.trim().length < 2) errs.fullName = 'Enter your full name';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errs.email = 'Enter a valid email address';
    if (role === 'patient') {
      if (!dob) errs.dob = 'Date of birth is required';
      if (!gender) errs.gender = 'Select a gender';
    }
    if (role === 'healthworker') {
      if (!phone.trim()) errs.phone = 'Mobile phone number is required';
      if (!facilityCode) errs.facilityCode = 'Select your station / facility';
    }
    if (role === 'patient' && notice && !consent.care) errs.consent = 'Consent to screening and care is required to register';
    if (password.length < 8) errs.password = 'Password must be at least 8 characters';
    if (confirmPassword !== password) errs.confirmPassword = 'Passwords do not match';
    return errs;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const errs = validate();
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) return;

    setLoading(true);
    setError(null);
    try {
      // The portal sign-up endpoint assigns the role; the body never carries
      // a role/portal/status field.
      const res = await fetch(`/api/auth/${role}/signup`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          password,
          fullName,
          phone: phone || undefined,
          facilityCode: facilityCode || undefined,
          dob: role === 'patient' ? dob : undefined,
          gender: role === 'patient' ? gender : undefined,
          address: role === 'patient' ? address || undefined : undefined,
          // Sent with the version shown; the server refuses an outdated notice.
          consent:
            role === 'patient' && notice ? { noticeVersion: notice.version, care: consent.care, research: consent.research } : undefined,
        }),
      });
      const body = (await res.json()) as {
        email?: {
          delivery?: EmailDelivery;
          message?: string;
          diagnostic?: { stage: string; code?: string; responseCode?: number; hint: string };
        };
        error?: { message?: string; code?: string };
      };
      if (!res.ok) {
        throw new ApiError(res.status, body.error?.code ?? 'ERROR', body.error?.message ?? 'Registration failed');
      }
      if (role === 'patient' && body.email) {
        setEmailDelivery(body.email.delivery ?? 'unavailable');
        setEmailNote(body.email.message ?? null);
        setEmailDiagnostic(body.email.diagnostic ?? null);
      }
      setSubmitted(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to register. Try again.');
    } finally {
      setLoading(false);
    }
  }

  const pendingTitle =
    role === 'admin'
      ? 'Awaiting SuperAdmin approval'
      : role === 'healthworker'
        ? 'Registration Submitted — Awaiting Approval'
        : 'Registration Submitted — Awaiting Verification';

  const pendingBody =
    role === 'admin'
      ? 'Your admin access request has been submitted and is currently pending SuperAdmin approval. You will not be able to sign in until it is approved.'
      : role === 'healthworker'
        ? 'Your account registration has been submitted and is currently pending Admin verification prior to granting clinical access.'
        : 'Your registration has been received. Verify your email to sign in, then visit the health center so staff can verify your identity and issue your Patient ID.';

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
      <div className={`w-full ${role === 'patient' ? 'max-w-[500px]' : 'max-w-[440px]'}`}>
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card">
          <div className="text-center mb-5">
            <div className="flex items-center justify-center gap-2 mb-2">
              <Logo className="h-10 w-auto" />
            </div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1">
              {role === 'patient' ? 'Patient Registration' : role === 'admin' ? 'Create Admin Account' : 'Create an account'}
            </h1>
            {role === 'patient' && (
              <p className="text-sm text-slate-500 font-normal">Enter patient details to register for cataract screening</p>
            )}
          </div>

          {error && (
            <p
              role="alert"
              className="mb-4 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5"
            >
              {error}
            </p>
          )}

          {submitted && role === 'patient' ? (
            <div className="space-y-2">
              {/* Patient email verification (the Email Address field is the
                  verification channel, not just contact information). The
                  card is honest about delivery: it shows exactly what the
                  server reported — sent, queued (retrying), or unavailable.
                  It never claims "email sent" unless the SMTP send succeeded. */}
              <div
                className={`p-3.5 border rounded-xl flex items-start gap-2.5 text-left ${
                  emailDelivery === 'sent' ? 'bg-sky-50 border-sky-200' : 'bg-amber-50 border-amber-200'
                }`}
              >
                <span
                  className={`material-symbols-outlined ${emailDelivery === 'sent' ? 'text-[#185699]' : 'text-amber-600'} text-[20px] mt-0.5`}
                  aria-hidden
                >
                  {emailDelivery === 'unavailable' ? 'error' : emailDelivery === 'queued' ? 'schedule' : 'mark_email_read'}
                </span>
                <div className="space-y-1 flex-1">
                  <p className="text-xs font-semibold text-slate-900">
                    {emailDelivery === 'unavailable'
                      ? 'Email could not be sent'
                      : emailDelivery === 'queued'
                        ? 'Email queued — we will keep trying'
                        : 'Check your email'}
                  </p>
                  <p className="text-[11px] leading-relaxed text-slate-600">
                    {emailNote ?? 'Please check your email to verify your PeekSee account.'}
                  </p>
                  {emailDelivery !== 'sent' && emailDiagnostic && (
                    <p className="text-[11px] leading-relaxed text-amber-800 font-mono break-words">
                      Dev diagnostic — stage: {emailDiagnostic.stage}
                      {emailDiagnostic.code ? `, code: ${emailDiagnostic.code}` : ''}
                      {emailDiagnostic.responseCode ? `, SMTP ${emailDiagnostic.responseCode}` : ''}. {emailDiagnostic.hint}
                    </p>
                  )}
                  <p className="text-[11px] leading-relaxed text-slate-600">
                    You can sign in as soon as your email is verified. Your Patient ID is issued at the health
                    center — visit the staff to verify your identity.
                  </p>
                </div>
              </div>
              {resendError && (
                <p role="alert" className="text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5">
                  {resendError}
                </p>
              )}
              <button
                type="button"
                disabled={resending || resendCooldown > 0}
                onClick={() => void resendVerification()}
                className="w-full px-4 bg-white hover:bg-sky-50 border border-sky-300 text-[#185699] text-sm font-semibold tracking-wide shadow-sm flex items-center justify-center gap-2 rounded-full py-2.5 mt-3 transition-colors disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:bg-white min-h-[44px]"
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
              <div className="mt-3 text-center">
                <p className="text-xs text-slate-500 font-normal">
                  Already verified?{' '}
                  <Link className="text-[#185699] font-medium hover:underline ml-1" to={`/login/${role}`}>
                    Sign in
                  </Link>
                </p>
              </div>
            </div>
          ) : submitted ? (
            <div className="space-y-2">
              {/* Stitch pending callout (healthworker sign-up visual) */}
              <div className="p-3.5 bg-sky-50 border border-sky-200 rounded-xl flex items-start gap-2.5 text-left">
                <span className="material-symbols-outlined text-[#185699] text-[20px] mt-0.5">pending_actions</span>
                <div className="space-y-1 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-slate-900">
                      {role === 'patient' ? 'Requires Admin verification prior to login' : 'Requires SuperAdmin approval prior to login'}
                    </p>
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-sky-100 text-[#185699] border border-sky-200/40">
                      Pending
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-slate-600">{pendingBody}</p>
                </div>
              </div>
              <button
                type="button"
                disabled
                className="w-full px-4 bg-[#185699] text-white text-sm font-semibold tracking-wide shadow-sm flex items-center justify-center gap-2 rounded-full py-2.5 mt-3 opacity-95 cursor-default min-h-[44px]"
              >
                <span className="material-symbols-outlined text-[18px]" aria-hidden>
                  check_circle
                </span>
                <span>{pendingTitle}</span>
              </button>
              <div className="mt-3 text-center">
                <p className="text-xs text-slate-500 font-normal">
                  Already have an account?{' '}
                  <Link className="text-[#185699] font-medium hover:underline ml-1" to={`/login/${role}`}>
                    Sign in
                  </Link>
                </p>
              </div>
            </div>
          ) : role === 'patient' && patientSignup === false ? (
            // System Settings → "Allow patient self sign-up" is off (the server refuses it too).
            <p role="status" className="text-sm text-slate-700 bg-sky-50 border border-sky-200 rounded-xl px-4 py-3">
              Online sign-up is turned off. Please register at the health center.
            </p>
          ) : (
            <form className="space-y-3.5" onSubmit={(e) => void onSubmit(e)} noValidate>
              <Field
                id="fullName"
                label="Full Name"
                autoComplete="name"
                placeholder={role === 'admin' ? 'Dr. Maria Santos, MD' : role === 'healthworker' ? 'e.g. Jean Grey, RN' : 'e.g. Anthony Edward Stark'}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                error={fieldErrors.fullName}
                disabled={loading}
              />
              {role === 'patient' && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field
                      id="dob"
                      label="Date of Birth"
                      type="date"
                      autoComplete="bday"
                      value={dob}
                      onChange={(e) => setDob(e.target.value)}
                      error={fieldErrors.dob}
                      disabled={loading}
                    />
                    <SelectField
                      id="gender"
                      label="Gender"
                      value={gender}
                      onChange={(e) => setGender(e.target.value)}
                      error={fieldErrors.gender}
                      disabled={loading}
                    >
                      <option value="" disabled>
                        Select Gender
                      </option>
                      <option value="male">Male</option>
                      <option value="female">Female</option>
                      <option value="other">Other / Prefer not to say</option>
                    </SelectField>
                  </div>
                  <Field
                    id="phone"
                    label="Phone Number"
                    type="tel"
                    autoComplete="tel"
                    placeholder="e.g. +1 (212) 970-4133"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    error={fieldErrors.phone}
                    disabled={loading}
                  />
                </>
              )}
              <Field
                id="email"
                label={role === 'admin' ? 'Email Address' : 'Email address'}
                type="email"
                autoComplete="email"
                placeholder={role === 'admin' ? 'e.g. admin@rhu.gov.ph' : 'e.g. anthony.stark@example.com'}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                error={fieldErrors.email}
                disabled={loading}
              />
              {role === 'healthworker' && (
                <>
                  <Field
                    id="phone"
                    label="Mobile Phone Number"
                    type="tel"
                    autoComplete="tel"
                    placeholder="e.g. +63 912 345 6789"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    error={fieldErrors.phone}
                    disabled={loading}
                  />
                  <SelectField
                    id="station"
                    label="Station / RHU Facility Code"
                    value={facilityCode}
                    onChange={(e) => setFacilityCode(e.target.value)}
                    error={fieldErrors.facilityCode}
                    disabled={loading || facilitiesLoading}
                  >
                    <option value="" disabled>
                      {facilitiesLoading ? 'Loading facilities…' : 'Select Station / Facility'}
                    </option>
                    {facilities.map((f) => (
                      <option key={f.code} value={f.code}>
                        {f.name} ({f.code})
                      </option>
                    ))}
                  </SelectField>
                  {facilitiesError && (
                    <p role="alert" className="text-xs font-medium text-rose-600">
                      {facilitiesError}
                    </p>
                  )}
                </>
              )}
              {role === 'patient' && (
                <Field
                  id="address"
                  label="Address"
                  type="text"
                  autoComplete="street-address"
                  placeholder="e.g. 10880 Malibu Point, Malibu, CA 90265"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  error={fieldErrors.address}
                  disabled={loading}
                />
              )}
              <PasswordField
                id="password"
                label={role === 'healthworker' ? 'Create Password' : 'Password'}
                autoComplete="new-password"
                placeholder="••••••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                error={fieldErrors.password}
                disabled={loading}
              />
              <PasswordField
                id="confirmPassword"
                label="Confirm Password"
                autoComplete="new-password"
                placeholder="••••••••••••"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                error={fieldErrors.confirmPassword}
                disabled={loading}
              />
              {role === 'patient' && (
                <ConsentNotice
                  notice={notice}
                  failed={noticeFailed}
                  value={consent}
                  onChange={setConsent}
                  error={fieldErrors.consent}
                  disabled={loading}
                />
              )}
              <SubmitButton loading={loading} disabled={loading}>
                <span>
                  {role === 'patient' ? 'Register Patient' : role === 'admin' ? 'Create Account' : 'Create Account'}
                </span>
              </SubmitButton>
            </form>
          )}
          {!submitted && (
            <div className="mt-4 text-center">
              <p className="text-sm text-slate-500 font-normal">
                {role === 'patient' ? 'Already registered?' : 'Already have an account?'}
                <Link className="text-[#185699] font-medium hover:underline ml-1" to={`/login/${role}`}>
                  Sign in
                </Link>
              </p>
            </div>
          )}
        </div>
      </div>
    </AuthChrome>
  );
}
