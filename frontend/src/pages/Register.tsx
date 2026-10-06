import { useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AuthChrome } from '../components/AuthChrome';
import { Field, PasswordField, SelectField, SubmitButton } from '../components/form';
import { ApiError, get } from '../lib/api';

export type RegisterRole = 'admin' | 'healthworker' | 'patient';

const PORTAL_LABEL: Record<RegisterRole, string> = {
  admin: 'Admin',
  healthworker: 'Healthworker',
  patient: 'Patient',
};

interface Facility {
  code: string;
  name: string;
  type: string;
}

/** Stitch sign-up page. One route, three role variants:
 *  - patient: self-registration → pending until an Admin issues the Patient ID
 *  - healthworker: registration → pending until a SuperAdmin approves
 *  - admin: access request → pending, cannot sign in until SuperAdmin approval
 */
export function Register() {
  const { role: roleParam } = useParams<{ role: string }>();
  const role: RegisterRole =
    roleParam === 'admin' || roleParam === 'healthworker' ? roleParam : 'patient';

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

  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (role !== 'healthworker') return;
    setFacilitiesLoading(true);
    get<{ facilities: Facility[] }>('/api/facilities')
      .then((res) => setFacilities(res.facilities))
      .catch(() => setFacilitiesError('Unable to load the facility list. Try again.'))
      .finally(() => setFacilitiesLoading(false));
  }, [role]);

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
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role,
          email,
          password,
          fullName,
          phone: phone || undefined,
          facilityCode: facilityCode || undefined,
          dob: role === 'patient' ? dob : undefined,
          gender: role === 'patient' ? gender : undefined,
          address: role === 'patient' ? address || undefined : undefined,
        }),
      });
      const body = (await res.json()) as { error?: { message?: string; code?: string } };
      if (!res.ok) {
        throw new ApiError(res.status, body.error?.code ?? 'ERROR', body.error?.message ?? 'Registration failed');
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
        : 'Your registration has been received. Visit the health center so an Administrator can verify your identity and issue your Patient ID, which activates your account.';

  return (
    <AuthChrome portal={PORTAL_LABEL[role]}>
      <div className={`w-full ${role === 'patient' ? 'max-w-[500px]' : 'max-w-[440px]'}`}>
        <div className="bg-white border border-slate-200/60 rounded-2xl p-6 sm:px-8 sm:py-6 tactile-card">
          <div className="text-center mb-5">
            <div className="flex items-center justify-center gap-2 mb-2">
              <img alt="Peeksee Logo" className="w-auto object-contain h-10" src="/logo_peeksee.svg" />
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

          {submitted ? (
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
                <span className="material-symbols-outlined text-[18px]">check_circle</span>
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
              <SubmitButton loading={loading} disabled={loading}>
                <span>
                  {role === 'patient' ? 'Register Patient' : role === 'admin' ? 'Create Account' : 'Create Account'}
                </span>
                <span className="material-symbols-outlined text-[18px]" aria-hidden>
                  arrow_forward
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
