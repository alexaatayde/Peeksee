import { useState, type FormEvent } from 'react';
import { Field, SelectField, SubmitButton } from '../components/form';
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

/** The Stitch patient-registration form, reused for walk-in creation and editing. */
export function PatientForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial?: Patient;
  submitLabel: string;
  onSubmit: (values: PatientFormValues) => Promise<void>;
  onCancel?: () => void;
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

  return (
    <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-6">
      <div className="pb-4 border-b border-slate-100 mb-5">
        <h2 className="text-base font-bold tracking-tight text-slate-900">{initial ? 'Edit Patient' : 'New Patient'}</h2>
        <p className="text-xs text-slate-500 mt-0.5">Patient records are pending until an Administrator issues the Patient ID</p>
      </div>

      {error && (
        <p
          role="alert"
          className="mb-4 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2.5"
        >
          {error}
        </p>
      )}

      <form className="space-y-3.5 max-w-lg" onSubmit={(e) => void submit(e)} noValidate>
        <Field
          id="fullName"
          label="Full Name"
          autoComplete="name"
          placeholder="e.g. Anthony Edward Stark"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
          error={fieldErrors.fullName}
          disabled={loading}
        />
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
          placeholder="e.g. +63 912 345 6789"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          error={fieldErrors.phone}
          disabled={loading}
        />
        <Field
          id="email"
          label="Email Address"
          type="email"
          autoComplete="email"
          placeholder="e.g. anthony.stark@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={fieldErrors.email}
          disabled={loading}
        />
        <Field
          id="address"
          label="Address"
          type="text"
          autoComplete="street-address"
          placeholder="e.g. 10880 Malibu Point, Malibu"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          error={fieldErrors.address}
          disabled={loading}
        />
        <div className="flex items-center gap-3 pt-2">
          <SubmitButton loading={loading} disabled={submitting && !loading} type="submit">
            {submitLabel}
          </SubmitButton>
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2.5 mt-3 rounded-full border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition leading-none shadow-xs min-h-[44px]"
            >
              Cancel
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
