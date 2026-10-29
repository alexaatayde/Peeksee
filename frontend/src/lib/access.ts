import type { Role } from '../stores/auth';

/**
 * Operator routes limited to some roles. Every other operator route is open
 * to all three operator roles. Keep this in step with the backend role
 * checks (routes/users.ts: superadmin; routes/audit-logs.ts: superadmin,
 * admin): the sidebar and the route guard in AppShell both read it.
 */
export const RESTRICTED_ROUTES: Record<string, readonly Role[]> = {
  '/users': ['superadmin'],
  '/activity-logs': ['superadmin', 'admin'],
};

/** True when `role` may open `pathname` (the route itself or anything under it). */
export function canAccessRoute(role: Role | undefined, pathname: string): boolean {
  for (const [route, roles] of Object.entries(RESTRICTED_ROUTES)) {
    if (pathname === route || pathname.startsWith(`${route}/`)) {
      return role !== undefined && roles.includes(role);
    }
  }
  return true;
}
