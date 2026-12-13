/**
 * Frontend mirror of the server's capability table (backend/src/lib/permissions.ts).
 * The server decides: this only hides links and buttons the server would
 * refuse. Both copies are pinned to backend/test/fixtures/capability-matrix.json
 * (test/capabilities.test.ts), so they can't drift apart silently.
 */
type Actor = 'superadmin' | 'admin' | 'secretary' | 'doctor';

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
  'appointments.markNoShow': FRONT_DESK,
  // P8: only Admin / SuperAdmin may undo an erroneous No-Show.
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

interface Subject {
  role?: string | null;
  subrole?: string | null;
}

/** The actor an account acts as; null = no clinic permissions (patient, unassigned Health Worker). */
export function actorOf(user: Subject | null | undefined): Actor | null {
  if (!user) return null;
  if (user.role === 'superadmin' || user.role === 'admin') return user.role;
  if (user.role === 'healthworker' && (user.subrole === 'secretary' || user.subrole === 'doctor')) return user.subrole;
  return null;
}

export function can(user: Subject | null | undefined, capability: Capability): boolean {
  const actor = actorOf(user);
  return actor !== null && GRANTS[capability].includes(actor);
}

export function capabilitiesOf(user: Subject | null | undefined): Capability[] {
  return CAPABILITIES.filter((c) => can(user, c));
}
