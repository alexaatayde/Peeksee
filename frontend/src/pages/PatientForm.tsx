import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ErrorBanner, LightButton } from '../components/patient/ui';
import { ApiError } from '../lib/api';
import type { Patient } from '../lib/types';

export interface PatientFormValues {
  fullName: string;
  dob: string;
  gender: string;
  phone: string;
  email: string;
  address: string;
}

/** Patient registration form, reused for walk-in creation and editing
 *  (Patient Record page and the report modal's Edit Info panel). */
export function PatientForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
  onDirtyChange,
  layout = 'card',
  extra,
}: {
  initial?: Patient;
  submitLabel: string;
  onSubmit: (values: PatientFormValues) => Promise<void>;
  onCancel?: () => void;
  /** Reports whether any field differs from `initial` (unsaved changes). */
  onDirtyChange?: (dirty: boolean) => void;
  /** `card`: standalone page card with heading. `plain`: fields only, for a
   *  modal that supplies its own frame and title. */
  layout?: 'card' | 'plain';
  /** Extra controls under the fields (walk-in registration: the invitation choice). */
  extra?: (values: { email: string }) => ReactNode;
}) {
  const [fullName, setFullName] = useState(initial?.full_name ?? '');
  const [dob, setDob] = useState(initial?.dob ?? '');
  const [gender, setGender] = useState(initial?.gender ?? '');
  const [phone, setPhone] = useState(initial?.phone ?? '');
  const [email, setEmail] = useState(initial?.email ?? '');
  const [address, setAddress] = useState(initial?.address ?? '');

  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const dirty =
    fullName !== (initial?.full_name ?? '') ||
    dob !== (initial?.dob ?? '') ||
    gender !== (initial?.gender ?? '') ||
    phone !== (initial?.phone ?? '') ||
    email !== (initial?.email ?? '') ||
    address !== (initial?.address ?? '');
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    const errs: Record<string, string> = {};
    if (fullName.trim().length < 2) errs.fullName = 'Enter the full name';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) errs.dob = 'Enter a valid date of birth (YYYY-MM-DD)';
    if (!gender) errs.gender = 'Select a gender';
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errs.email = 'Enter a valid email address';
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) {
      setSubmitting(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      await onSubmit({
        fullName: fullName.trim(),
        dob,
        gender,
        phone: phone.trim() || '',
        email: email.trim() || '',
        address: address.trim() || '',
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to save the patient. Try again.');
    } finally {
      setLoading(false);
      setSubmitting(false);
    }
  }

  const plain = layout === 'plain';
  return (
    <div className={plain ? undefined : 'bg-pk-surface border-[1.5px] border-pk-border-panel rounded-pk-panel px-[26px] py-6'}>
      {!plain && (
        <div className="mb-5">
          <h2 className="text-[17px] font-medium tracking-[-0.01em] text-pk-ink">{initial ? 'Edit patient' : 'Patient details'}</h2>
          <p className="text-sm text-pk-muted mt-1">A Patient ID is assigned automatically when the record is saved.</p>
        </div>
      )}

      {error && <ErrorBanner className="mb-4 px-4 py-3 rounded-pk-row">{error}</ErrorBanner>}

      <form className={`grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-[18px] ${plain ? 'w-full' : 'max-w-3xl'}`} onSubmit={(e) => void submit(e)} noValidate>
        <FormField id="fullName" label="Full Name" required error={fieldErrors.fullName} full>
          <input
            id="fullName"
            className={INPUT}
            autoComplete="name"
            placeholder="e.g. Juan Dela Cruz"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            disabled={loading}
            aria-invalid={fieldErrors.fullName ? true : undefined}
            aria-describedby={fieldErrors.fullName ? 'fullName-error' : undefined}
          />
        </FormField>
        <FormField id="dob" label="Date of Birth" required error={fieldErrors.dob}>
          <input
            id="dob"
            className={INPUT}
            type="date"
            autoComplete="bday"
            value={dob}
            onChange={(e) => setDob(e.target.value)}
            disabled={loading}
            aria-invalid={fieldErrors.dob ? true : undefined}
            aria-describedby={fieldErrors.dob ? 'dob-error' : undefined}
          />
        </FormField>
        <FormField id="gender" label="Gender" required error={fieldErrors.gender}>
          <select
            id="gender"
            className={`${INPUT} appearance-none pr-10 bg-no-repeat bg-[right_14px_center] cursor-pointer`}
            style={{ backgroundImage: CHEVRON }}
            value={gender}
            onChange={(e) => setGender(e.target.value)}
            disabled={loading}
            aria-invalid={fieldErrors.gender ? true : undefined}
            aria-describedby={fieldErrors.gender ? 'gender-error' : undefined}
          >
            <option value="" disabled>
              Select gender
            </option>
            <option value="male">Male</option>
            <option value="female">Female</option>
            <option value="other">Other / Prefer not to say</option>
          </select>
        </FormField>
        <FormField id="phone" label="Phone Number" error={fieldErrors.phone}>
          <input
            id="phone"
            className={INPUT}
            type="tel"
            autoComplete="tel"
            placeholder="e.g. +63 912 345 6789"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            disabled={loading}
          />
        </FormField>
        <FormField id="email" label="Email Address" error={fieldErrors.email}>
          <input
            id="email"
            className={INPUT}
            type="email"
            autoComplete="email"
            placeholder="e.g. juan@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={loading}
            aria-invalid={fieldErrors.email ? true : undefined}
            aria-describedby={fieldErrors.email ? 'email-error' : undefined}
          />
        </FormField>
        <FormField id="address" label="Address" error={fieldErrors.address} full>
          <input
            id="address"
            className={INPUT}
            type="text"
            autoComplete="street-address"
            placeholder="e.g. 12 Rizal St, Manila"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            disabled={loading}
          />
        </FormField>
        {extra && <div className="sm:col-span-2">{extra({ email: email.trim() })}</div>}
        <div className="sm:col-span-2 flex flex-wrap items-center justify-end gap-3 pt-2">
          {onCancel && (
            <LightButton onClick={onCancel} className="min-h-[48px]">
              Cancel
            </LightButton>
          )}
          <button
            type="submit"
            disabled={loading || submitting}
            aria-busy={loading || undefined}
            className="inline-flex items-center justify-center gap-2.5 min-h-[48px] px-[22px] rounded-full border-0 bg-gradient-to-r from-pk-accent-from to-pk-accent text-pk-ink font-semibold text-[15px] shadow-pk-cta hover:brightness-[.97] disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pk-link"
          >
            {loading && <span aria-hidden className="inline-block h-4 w-4 rounded-full border-2 border-pk-ink/30 border-t-pk-ink animate-spin" />}
            {submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Same field metrics as the SuperAdmin forms (.fld / .inp), in Tailwind so the
 *  form also works inside modals rendered outside the portal root. */
const INPUT =
  'w-full min-h-[48px] px-4 border border-pk-border-input rounded-pk-input text-[15px] text-pk-ink bg-white placeholder:text-pk-muted-large focus:outline focus:outline-2 focus:outline-offset-1 focus:outline-pk-link aria-[invalid=true]:border-[#E8A487] disabled:bg-pk-track disabled:text-pk-muted';

const CHEVRON =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%234A6488' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")";

function FormField({
  id,
  label,
  required,
  error,
  full,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  error?: string;
  full?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`flex flex-col gap-2 ${full ? 'sm:col-span-2' : ''}`}>
      <label htmlFor={id} className="text-sm font-medium text-pk-ink">
        {label}
        {required && (
          <span className="text-[#B42318] ml-0.5" aria-hidden="true">
            *
          </span>
        )}
      </label>
      {children}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-[13px] text-[#9E3A0C]">
          {error}
        </p>
      )}
    </div>
  );
}
