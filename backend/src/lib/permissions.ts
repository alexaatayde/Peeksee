/**
 * Clinic permissions: the one table of who may do what. Route guards
 * (requireCapability), the socket server and the frontend's mirror
 * (frontend/src/lib/access.ts) all read it; test/fixtures/capability-matrix.json
 * pins it so a change is always deliberate.
 *
 * Deny by default: an unknown capability, an unknown role, or a Health Worker
 * with no subrole gets nothing. A professional title is display metadata and
 * is never consulted here.
 */

export const SUBROLES = ['secretary', 'doctor'] as const;
export type Subrole = (typeof SUBROLES)[number];

export const SUBROLE_LABELS: Record<Subrole, string> = {
  secretary: 'Secretary',
  doctor: 'Doctor / Specialist',
};

export const PROFESSIONAL_TITLES = [
  'physician',
  'ophthalmologist',
  'optometrist',
  'nurse',
  'midwife',
  'barangay_health_worker',
  'administrative_staff',
  'other',
] as const;
export type ProfessionalTitle = (typeof PROFESSIONAL_TITLES)[number];

/** Who a signed-in account acts as for permission purposes. */
export type Actor = 'superadmin' | 'admin' | 'secretary' | 'doctor';

export const CAPABILITIES = [
  'clinic.access',
  'appointments.review',
  'appointments.manage',
  'appointments.book',
  'appointments.viewConfirmed',
  'appointments.complete',
  'appointments.markNoShow',
  'appointments.correctNoShow',
  'patients.register',
  'patients.edit',
  'patients.invite',
  'patients.directory',
  'patients.clinical',
  'consent.record',
  'screening.operate',
  'screening.view',
  'reports.view',
  'reports.manage',
  'results.release',
  'dashboard.frontDesk',
  'dashboard.clinical',
  'activity.own',
  'activity.all',
  'users.manage',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

const FRONT_DESK: Actor[] = ['superadmin', 'admin', 'secretary'];
const CLINICAL: Actor[] = ['superadmin', 'admin', 'doctor'];
const ALL_STAFF: Actor[] = ['superadmin', 'admin', 'secretary', 'doctor'];

/** Admin and SuperAdmin keep every clinic capability they had before subroles
 *  (documented override); only users.manage stays SuperAdmin-only. */
export const GRANTS: Readonly<Record<Capability, readonly Actor[]>> = {
  'clinic.access': ALL_STAFF,
  'appointments.review': FRONT_DESK,
  'appointments.manage': FRONT_DESK,
  'appointments.book': FRONT_DESK,
  'appointments.viewConfirmed': ALL_STAFF,
  'appointments.complete': CLINICAL,
  // P7: front desk only (a Doctor sees Confirmed visits but does not manage attendance).
  'appointments.markNoShow': FRONT_DESK,
  // P8: undoing an erroneous No-Show is an administrative correction only.
  'appointments.correctNoShow': ['superadmin', 'admin'],
  'patients.register': FRONT_DESK,
  'patients.edit': FRONT_DESK,
  'patients.invite': FRONT_DESK,
  'patients.directory': ALL_STAFF,
  'patients.clinical': CLINICAL,
  'consent.record': ALL_STAFF,
  'screening.operate': CLINICAL,
  'screening.view': CLINICAL,
  'reports.view': CLINICAL,
  'reports.manage': CLINICAL,
  'results.release': CLINICAL,
  'dashboard.frontDesk': FRONT_DESK,
  'dashboard.clinical': CLINICAL,
  'activity.own': ['doctor'],
  'activity.all': ['superadmin', 'admin'],
  'users.manage': ['superadmin'],
};

export interface PermissionSubject {
  role: string;
  subrole?: string | null;
}

export function isSubrole(value: unknown): value is Subrole {
  return typeof value === 'string' && (SUBROLES as readonly string[]).includes(value);
}

/** The actor an account acts as; null = no clinic permissions at all. */
export function actorOf(user: PermissionSubject | null | undefined): Actor | null {
  if (!user) return null;
  if (user.role === 'superadmin' || user.role === 'admin') return user.role;
  if (user.role === 'healthworker') return isSubrole(user.subrole) ? user.subrole : null;
  return null;
}

/** A Health Worker account that still waits for a SuperAdmin to assign its subrole. */
export function isUnassignedHealthWorker(user: PermissionSubject | null | undefined): boolean {
  return user?.role === 'healthworker' && !isSubrole(user.subrole);
}

export function can(user: PermissionSubject | null | undefined, capability: Capability): boolean {
  const actor = actorOf(user);
  if (!actor) return false;
  const allowed = (GRANTS as Record<string, readonly Actor[] | undefined>)[capability];
  return allowed !== undefined && allowed.includes(actor);
}

export function capabilitiesOf(user: PermissionSubject | null | undefined): Capability[] {
  return CAPABILITIES.filter((c) => can(user, c));
}
