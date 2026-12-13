import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from '../components/AppShell';
import { canAccessRoute } from '../lib/access';
import { useAuth, type Role } from '../stores/auth';

function signIn(role: Role) {
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: `${role}@x`, fullName: 'Test User', phone: null, role, subrole: role === 'healthworker' ? 'doctor' : null, status: 'active', facilityCode: null, lastLoginAt: null },
  });
}

/** Mirrors App.tsx's ShellPage: AppShell around each operator page. */
function Shell({ page }: { page: string }) {
  const location = useLocation();
  return (
    <AppShell pathname={location.pathname}>
      <p>{page} page</p>
    </AppShell>
  );
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/dashboard" element={<Shell page="dashboard" />} />
        <Route path="/users" element={<Shell page="users" />} />
        <Route path="/activity-logs" element={<Shell page="activity-logs" />} />
        <Route path="/reports" element={<Shell page="reports" />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  // The header bell loads work queues; an empty answer is enough here.
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 404 }))));
});
afterEach(() => vi.unstubAllGlobals());

describe('canAccessRoute', () => {
  it('matches the backend role checks', () => {
    expect(canAccessRoute('superadmin', '/users')).toBe(true);
    expect(canAccessRoute('admin', '/users')).toBe(false);
    expect(canAccessRoute('healthworker', '/users')).toBe(false);
    expect(canAccessRoute('superadmin', '/activity-logs')).toBe(true);
    expect(canAccessRoute('admin', '/activity-logs')).toBe(true);
    expect(canAccessRoute('healthworker', '/activity-logs')).toBe(false);
    expect(canAccessRoute('healthworker', '/reports')).toBe(true);
    expect(canAccessRoute(undefined, '/users')).toBe(false);
  });
});

describe('sidebar by role', () => {
  const nav = () => screen.getByRole('navigation', { name: 'Main Navigation' });

  it.each([
    ['superadmin', true, true],
    ['admin', true, false],
    ['healthworker', false, false],
  ] as const)('%s: Activity Logs=%s, Users=%s', (role, logs, users) => {
    signIn(role);
    renderAt('/reports'); // open to every operator role
    expect(nav().textContent?.includes('Activity Logs')).toBe(logs);
    expect(nav().textContent?.includes('Users')).toBe(users);
    expect(nav().textContent).toContain('Patient Reports');
  });
});

describe('route guards', () => {
  it.each([
    ['admin', '/users'],
    ['healthworker', '/users'],
    ['healthworker', '/activity-logs'],
  ] as const)('%s opening %s is sent to the dashboard', (role, path) => {
    signIn(role);
    renderAt(path);
    expect(screen.getByText('dashboard page')).toBeInTheDocument();
    expect(screen.queryByText(`${path.slice(1)} page`)).not.toBeInTheDocument();
  });

  it.each([
    ['superadmin', '/users'],
    ['superadmin', '/activity-logs'],
    ['admin', '/activity-logs'],
    ['healthworker', '/reports'],
  ] as const)('%s can open %s', (role, path) => {
    signIn(role);
    renderAt(path);
    expect(screen.getByText(`${path.slice(1)} page`)).toBeInTheDocument();
  });
});
