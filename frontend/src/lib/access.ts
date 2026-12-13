import type { Role } from '../stores/auth';
import { can, type Capability } from './capabilities';

/**
 * Operator routes limited to some roles. Every other operator route is open
 * to all three operator roles. Keep this in step with the backend role
 * checks (routes/users.ts, routes/system.ts: superadmin; routes/audit-logs.ts:
 * superadmin, admin): the sidebar and the route guard in AppShell both read it.
 */
export const RESTRICTED_ROUTES: Record<string, readonly Role[]> = {
  '/admin': ['superadmin'],
  // The clinic dashboard is the home of Admins and Health Workers; a
  // SuperAdmin's home is the SuperAdmin portal (/admin).
  '/dashboard': ['admin', 'healthworker'],
  '/users': ['superadmin'],
  '/activity-logs': ['superadmin', 'admin'],
  // The worker's own audit entries (audit M6; server: GET /api/audit-logs/mine, Health Workers only).
  '/my-activity': ['healthworker'],
};

/** Where a signed-in operator lands (and is sent back to from a route they may not open). */
export function homeRoute(role: Role | undefined): string {
  return role === 'superadmin' ? '/admin' : '/dashboard';
}

/**
 * Clinic routes by capability (P3; server: lib/permissions.ts). Most specific
 * first. A Secretary gets no screening, report or own-activity pages; a
 * Doctor / Specialist gets no patient-registration or booking page.
 */
export const ROUTE_CAPABILITIES: [string, Capability][] = [
  ['/screenings/new', 'screening.operate'],
  ['/screenings', 'screening.view'],
  ['/reports', 'reports.view'],
  ['/patients/new', 'patients.register'],
  ['/patients', 'patients.directory'],
  ['/appointments/book', 'appointments.book'],
  ['/appointments', 'appointments.viewConfirmed'],
  ['/my-activity', 'activity.own'],
];

const under = (pathname: string, route: string) => pathname === route || pathname.startsWith(`${route}/`);

/** True when `role` may open `pathname` (the route itself or anything under it).
 *  With `subrole` (a Health Worker's clinic role; null = not assigned) the
 *  clinic routes are also checked by capability. Without it, only the role
 *  rules apply (role-only questions, e.g. "is this an Admin page?"). */
export function canAccessRoute(role: Role | undefined, pathname: string, subrole?: string | null): boolean {
  for (const [route, roles] of Object.entries(RESTRICTED_ROUTES)) {
    if (under(pathname, route)) {
      if (role === undefined || !roles.includes(role)) return false;
      break;
    }
  }
  if (role === 'healthworker' && subrole !== undefined) {
    const match = ROUTE_CAPABILITIES.find(([route]) => under(pathname, route));
    if (match) return can({ role, subrole }, match[1]);
  }
  return true;
}
