import type { Role } from '../stores/auth';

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

/** True when `role` may open `pathname` (the route itself or anything under it). */
export function canAccessRoute(role: Role | undefined, pathname: string): boolean {
  for (const [route, roles] of Object.entries(RESTRICTED_ROUTES)) {
    if (pathname === route || pathname.startsWith(`${route}/`)) {
      return role !== undefined && roles.includes(role);
    }
  }
  return true;
}
