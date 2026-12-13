import type { Role } from '../stores/auth';
import { canAccessRoute } from './access';

/**
 * Clinic portal sidebars (P4). A Health Worker's clinic role picks one of two
 * portals; Admins and SuperAdmins keep the combined clinic sidebar. Every
 * entry is still filtered through canAccessRoute (the same rules as the route
 * guard), so a list here can never show a page the role may not open.
 */

export type NavIcon = 'dashboard' | 'register' | 'book' | 'appointments' | 'patients' | 'screenings' | 'reports' | 'activity' | 'settings' | 'users';

export interface ClinicNavItem {
  to: string;
  label: string;
  icon: NavIcon;
}

export type ClinicPortal = 'secretary' | 'doctor' | 'clinic';

const SECRETARY: ClinicNavItem[] = [
  { to: '/dashboard', label: 'Dashboard', icon: 'dashboard' },
  { to: '/patients/new', label: 'Register Patient', icon: 'register' },
  { to: '/appointments/book', label: 'Book Appointment', icon: 'book' },
  { to: '/appointments', label: 'Appointments', icon: 'appointments' },
  { to: '/patients', label: 'Patient Directory', icon: 'patients' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];

const DOCTOR: ClinicNavItem[] = [
  { to: '/dashboard', label: 'Dashboard', icon: 'dashboard' },
  { to: '/appointments', label: 'Confirmed Appointments', icon: 'appointments' },
  { to: '/screenings', label: 'Screening Sessions', icon: 'screenings' },
  { to: '/patients', label: 'Patients', icon: 'patients' },
  { to: '/reports', label: 'Patient Reports', icon: 'reports' },
  { to: '/my-activity', label: 'My Activity', icon: 'activity' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];

/** Admin / SuperAdmin on clinic pages (unchanged from before P4). */
const CLINIC: ClinicNavItem[] = [
  { to: '/dashboard', label: 'Dashboard', icon: 'dashboard' },
  { to: '/patients', label: 'Patients', icon: 'patients' },
  { to: '/reports', label: 'Patient Reports', icon: 'reports' },
  { to: '/appointments', label: 'Appointments', icon: 'appointments' },
  { to: '/activity-logs', label: 'Activity Logs', icon: 'activity' },
  { to: '/my-activity', label: 'My Activity', icon: 'activity' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
  // Users lives in the SuperAdmin portal now; the item stays for SuperAdmins.
  { to: '/admin/users', label: 'Users', icon: 'users' },
];

export function clinicPortalOf(role: Role | undefined, subrole: string | null | undefined): ClinicPortal {
  if (role === 'healthworker' && subrole === 'secretary') return 'secretary';
  if (role === 'healthworker' && subrole === 'doctor') return 'doctor';
  return 'clinic';
}

/** Sidebar group heading: names the portal the signed-in user is in. */
export const PORTAL_HEADING: Record<ClinicPortal, string> = {
  secretary: 'Secretary portal',
  doctor: 'Doctor / Specialist portal',
  clinic: 'Clinic',
};

/** The sidebar for this user: the portal's list, narrowed by the route rules. */
export function clinicNavFor(role: Role | undefined, subrole: string | null | undefined): ClinicNavItem[] {
  const portal = clinicPortalOf(role, subrole);
  const list = portal === 'secretary' ? SECRETARY : portal === 'doctor' ? DOCTOR : CLINIC;
  const clinicRole = role === 'healthworker' ? (subrole ?? null) : undefined;
  return list.filter((item) => canAccessRoute(role, item.to, clinicRole));
}

/** The entry to highlight: the most specific one the path is on or under
 *  (Register Patient on /patients/new, Patient Directory on a record). */
export function activeNavItem(items: ClinicNavItem[], pathname: string): string | null {
  let best: string | null = null;
  for (const { to } of items) {
    if ((pathname === to || pathname.startsWith(`${to}/`)) && (best === null || to.length > best.length)) best = to;
  }
  return best;
}

/** Page title in the breadcrumb, worded for the portal. */
export function clinicPageTitle(pathname: string, portal: ClinicPortal): string {
  const fixed: Record<string, string> = {
    '/dashboard': 'Dashboard',
    '/patients': portal === 'secretary' ? 'Patient Directory' : 'Patients',
    '/reports': 'Patient Reports',
    '/appointments': portal === 'doctor' ? 'Confirmed Appointments' : 'Appointments',
    '/appointments/book': 'Book Appointment',
    '/screenings': 'Screening Sessions',
    '/activity-logs': 'Activity Logs',
    '/my-activity': 'My Activity',
    '/settings': 'Settings',
    '/users': 'Users',
    '/patients/new': portal === 'secretary' ? 'Register Patient' : 'New Patient',
    '/offline-changes': 'Offline changes',
    '/screenings/new': 'New Screening',
  };
  if (fixed[pathname]) return fixed[pathname];
  if (pathname.startsWith('/patients/')) return 'Patient Record';
  if (pathname.startsWith('/screenings/')) return 'Screening Session';
  return 'Peeksee';
}
