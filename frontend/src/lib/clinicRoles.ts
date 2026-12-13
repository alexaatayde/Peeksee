/** Health Worker clinic roles (backend: src/lib/permissions.ts, migration 026).
 *  The subrole decides access; the professional title is display only. */

export type Subrole = 'secretary' | 'doctor';

export const SUBROLE_OPTIONS: { value: Subrole; label: string; hint: string }[] = [
  { value: 'secretary', label: 'Secretary', hint: 'Front desk: registration, appointments, patient directory.' },
  {
    value: 'doctor',
    label: 'Doctor / Specialist',
    hint: 'Clinical operator: screening, reports and result release. A trained nurse or health worker may hold it when you authorize them.',
  },
];

export const SUBROLE_LABELS: Record<Subrole, string> = { secretary: 'Secretary', doctor: 'Doctor / Specialist' };

export const PROFESSIONAL_TITLES: { value: string; label: string }[] = [
  { value: 'physician', label: 'Physician' },
  { value: 'ophthalmologist', label: 'Ophthalmologist' },
  { value: 'optometrist', label: 'Optometrist' },
  { value: 'nurse', label: 'Nurse' },
  { value: 'midwife', label: 'Midwife' },
  { value: 'barangay_health_worker', label: 'Barangay Health Worker' },
  { value: 'administrative_staff', label: 'Administrative staff' },
  { value: 'other', label: 'Other' },
];

export function titleLabel(title: string | null | undefined): string | null {
  return PROFESSIONAL_TITLES.find((t) => t.value === title)?.label ?? null;
}

export function subroleLabel(subrole: string | null | undefined): string | null {
  return subrole === 'secretary' || subrole === 'doctor' ? SUBROLE_LABELS[subrole] : null;
}

/** A Health Worker account whose clinic role a SuperAdmin has not assigned yet. */
export function isUnassignedHealthWorker(user: { role: string; subrole?: string | null } | null | undefined): boolean {
  return user?.role === 'healthworker' && subroleLabel(user.subrole) === null;
}

/** Minimum authorization note for a Doctor / Specialist assignment (server enforces it too). */
export const AUTHORIZATION_NOTE_MIN = 10;
