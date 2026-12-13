import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import { canAccessRoute, homeRoute } from '../lib/access';
import type { ManagedUser, SystemOverview } from '../lib/types';
import { useAuth, type AuthUser, type Role } from '../stores/auth';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function userFor(role: Role, extra: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 1,
    email: `${role}@x.y`,
    fullName: 'System Admin',
    phone: null,
    role,
    subrole: role === 'healthworker' ? 'doctor' : null,
    status: 'active',
    facilityCode: null,
    lastLoginAt: null,
    ...extra,
  };
}

const OVERVIEW: SystemOverview = {
  unitName: 'Rural Health Unit 1',
  kpis: {
    activeUsers: 14,
    admins: 2,
    healthWorkers: 9,
    inactiveUsers: 3,
    screeningsToday: 6,
    eyesCapturedToday: 12,
    pendingReview: 3,
    activeSessions: 5,
    sessionPortals: 3,
  },
  health: {
    api: 'online',
    sidecar: { mode: 'mock', status: 'mock' },
    database: { encrypted: true },
    camera: { mode: 'raspberrypi', status: 'disconnected' },
    printer: { mode: 'cups', available: true, lastJob: null },
  },
  storage: { filesBytes: 1.2 * 1024 ** 3, databaseBytes: 48 * 1024 ** 2, diskTotalBytes: 64 * 1024 ** 3 },
  lastBackupAt: null,
  recentActivity: [
    { id: 7, actor: 'Joy Reyes', actorRole: 'healthworker', action: 'screening.released', summary: 'Released screening PK01-P0014', createdAt: '2026-10-31 04:41:00' },
  ],
};

const USERS: ManagedUser[] = [
  { id: 1, email: 'superadmin@peeksee.local', fullName: 'System Admin', phone: null, role: 'superadmin', status: 'active', facilityCode: null, facilityName: null, lastLoginAt: null },
  { id: 2, email: 'jreyes@rhu1.local', fullName: 'Joy Reyes', phone: null, role: 'healthworker', status: 'active', facilityCode: 'RHU1', facilityName: 'Rural Health Unit 1', lastLoginAt: null },
  { id: 3, email: 'lbautista@rhu1.local', fullName: 'Lea Bautista', phone: null, role: 'healthworker', status: 'disabled', facilityCode: 'RHU1', facilityName: 'Rural Health Unit 1', lastLoginAt: null },
];

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];

function stubApi(overrides: Record<string, (call: Call) => Response> = {}) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const call = { url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      for (const [prefix, handler] of Object.entries(overrides)) {
        if (url.startsWith(prefix)) return Promise.resolve(handler(call));
      }
      if (url.startsWith('/api/system/overview')) return Promise.resolve(json(OVERVIEW));
      if (url.startsWith('/api/users?')) return Promise.resolve(json({ users: USERS, total: USERS.length, page: 1, pageSize: 100 }));
      if (url.startsWith('/api/auth/me')) return Promise.resolve(json({ user: useAuth.getState().user }));
      return Promise.resolve(json({}, 404));
    }),
  );
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderAt(path: string, role: Role, extra: Partial<AuthUser> = {}) {
  useAuth.setState({ status: 'signedIn', user: userFor(role, extra), portal: role === 'healthworker' ? 'healthworker' : 'admin', patientId: null });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => stubApi());
afterEach(() => vi.unstubAllGlobals());

describe('access map', () => {
  it('/admin and everything under it is SuperAdmin-only', () => {
    expect(canAccessRoute('superadmin', '/admin')).toBe(true);
    expect(canAccessRoute('superadmin', '/admin/users')).toBe(true);
    for (const role of ['admin', 'healthworker', 'patient'] as const) {
      expect(canAccessRoute(role, '/admin')).toBe(false);
      expect(canAccessRoute(role, '/admin/users')).toBe(false);
    }
  });
});

describe('SuperAdmin shell', () => {
  it('shows the header and the grouped sidebar with the active item marked', async () => {
    renderAt('/admin', 'superadmin');
    const nav = screen.getByRole('navigation', { name: 'SuperAdmin' });
    for (const group of ['Overview', 'People', 'Audit', 'System']) expect(within(nav).getByText(group)).toBeInTheDocument();
    for (const item of ['Dashboard', 'Users', 'Facilities', 'Sessions', 'Activity Logs', 'AI Model', 'Device & Hardware', 'Consent Notice', 'Email / SMTP', 'Backup & Restore', 'Settings']) {
      expect(within(nav).getByRole('link', { name: item })).toBeInTheDocument();
    }
    const active = within(nav).getByRole('link', { name: 'Dashboard' });
    expect(active).toHaveClass('ni', 'on');
    expect(active).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Users' })).not.toHaveClass('on');

    expect(screen.getByText('SuperAdmin', { selector: '.chip' })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveAttribute('placeholder', 'Search users, facilities, logs');
    await screen.findByText('Released screening PK01-P0014');
  });

  it('user menu offers My profile and Log out', () => {
    renderAt('/admin', 'superadmin');
    fireEvent.click(screen.getByRole('button', { name: /System Admin/ }));
    expect(screen.getByRole('link', { name: 'My profile' })).toHaveAttribute('href', '/admin/profile');
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
  });

  it.each(['admin', 'healthworker'] as const)('%s opening /admin is sent to /dashboard and never sees the SuperAdmin nav', (role) => {
    renderAt('/admin/users', role);
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
    expect(screen.queryByRole('navigation', { name: 'SuperAdmin' })).not.toBeInTheDocument();
    expect(calls.some((c) => c.url.startsWith('/api/system') || c.url.startsWith('/api/users?scope'))).toBe(false);
  });

  it('old /users links redirect into the portal', () => {
    renderAt('/users?status=pending', 'superadmin');
    expect(screen.getByTestId('where')).toHaveTextContent('/admin/users');
  });
});

describe('Dashboard', () => {
  it('renders KPIs, health, storage and recent activity from /api/system/overview', async () => {
    renderAt('/admin', 'superadmin');
    expect(await screen.findByText('14')).toBeInTheDocument();
    expect(screen.getByText('2 Admins · 9 Health Workers · 3 inactive')).toBeInTheDocument();
    expect(screen.getByText('12 eyes captured')).toBeInTheDocument();
    expect(screen.getByText('Across 3 portals')).toBeInTheDocument();
    expect(screen.getByText('System status for PeekSee · Rural Health Unit 1')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Good (morning|afternoon|evening), System$/);

    const health = screen.getByRole('region', { name: 'System health' });
    expect(within(health).getByText('Mock mode')).toHaveClass('bd', 'b-warn');
    expect(within(health).getByText('Encrypted')).toHaveClass('b-on');
    expect(within(health).getByText('Not connected')).toHaveClass('b-off');
    expect(within(health).getByText('Not tested')).toHaveClass('b-neu');

    expect(screen.getByText('1.2 GB of 64 GB')).toBeInTheDocument();
    expect(screen.getByText('48 MB')).toBeInTheDocument();
    expect(screen.getByText('Last backup: Never')).toBeInTheDocument();
    expect(screen.getByText(/Running in/)).toHaveTextContent('Running in mock mode');

    const activity = screen.getByRole('region', { name: 'Recent activity' });
    expect(within(activity).getByText('Joy Reyes')).toBeInTheDocument();
    expect(within(activity).getByText('Health Worker')).toBeInTheDocument();
  });

  it('shows no mock warning when the sidecar runs a real model', async () => {
    stubApi({
      '/api/system/overview': () => json({ ...OVERVIEW, health: { ...OVERVIEW.health, sidecar: { mode: 'onnx', status: 'online' } } }),
    });
    renderAt('/admin', 'superadmin');
    await screen.findByText('14');
    expect(screen.queryByText(/Running in/)).not.toBeInTheDocument();
  });

  it('shows the server error (e.g. 403) instead of sample data', async () => {
    stubApi({ '/api/system/overview': () => json({ error: { code: 'FORBIDDEN', message: 'You do not have permission to perform this action' } }, 403) });
    renderAt('/admin', 'superadmin');
    expect(await screen.findByRole('alert')).toHaveTextContent('You do not have permission');
    expect(screen.queryByText('14')).not.toBeInTheDocument();
  });
});

describe('Users', () => {
  it('lists every account by default, and staff filtered by role', async () => {
    renderAt('/admin/users', 'superadmin');
    expect(await screen.findByText('Joy Reyes')).toBeInTheDocument();
    // (The notifications bell also asks for pending users; the table asks for page 1 of all accounts.)
    const tableCall = calls.find((c) => c.url.startsWith('/api/users?') && c.url.includes('pageSize=25'))!;
    expect(tableCall.url).toContain('page=1');
    expect(tableCall.url).not.toContain('scope=');
    expect(screen.getByText('All facilities')).toBeInTheDocument();
    expect(screen.getByText('Inactive', { selector: '.bd' })).toHaveClass('bd', 'b-off');

    // Role chips belong to the Staff view.
    expect(screen.queryByRole('group', { name: 'Filter by role' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Staff' }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('scope=staff'))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Health Worker' }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('scope=staff') && c.url.includes('role=healthworker'))).toBe(true));
    expect(screen.getByRole('button', { name: 'Health Worker' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('no reset or deactivate on your own row; reactivate on inactive rows', async () => {
    renderAt('/admin/users', 'superadmin');
    await screen.findByText('Joy Reyes');
    expect(screen.getByRole('button', { name: 'Reset password for System Admin' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deactivate System Admin' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reactivate Lea Bautista' })).toBeInTheDocument();
  });

  it('deactivates after confirmation', async () => {
    stubApi({ '/api/users/2': () => json({ user: { ...USERS[1], status: 'disabled' } }) });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Deactivate Joy Reyes?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/users/2' && c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.url === '/api/users/2')!.body).toEqual({ status: 'disabled' });
  });

  it('reset password: options, one-time temporary password, copy', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    stubApi({
      '/api/users/2/reset-password': () => json({ tempPassword: 'K7m-Q2x-9Rf', expiresAt: '2026-11-03T10:00:00.000Z' }),
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Reset password for Joy Reyes' }));

    const dialog = screen.getByRole('dialog', { name: 'Reset password' });
    expect(within(dialog).getByText('jreyes@rhu1.local · Health Worker')).toBeInTheDocument();
    const force = within(dialog).getByRole('button', { name: 'Require change on next login' });
    const signout = within(dialog).getByRole('button', { name: 'Sign out all sessions' });
    expect(force).toHaveAttribute('aria-pressed', 'true');
    expect(signout).toHaveClass('tg', 'on');
    fireEvent.click(signout);
    expect(signout).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate temporary password' }));
    expect(await within(dialog).findByTestId('temp-password')).toHaveTextContent('K7m-Q2x-9Rf');
    const call = calls.find((c) => c.url === '/api/users/2/reset-password')!;
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ forceChange: true, signOutAll: false });
    expect(within(dialog).getByText('Password reset. Logged to Activity Logs.')).toBeInTheDocument();
    expect(within(dialog).getByText('Expires in 24 hours or after first use.')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('K7m-Q2x-9Rf'));
    expect(within(dialog).getByRole('button', { name: 'Copied' })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('K7m-Q2x-9Rf')).not.toBeInTheDocument();
  });

  it('reset password shows the server message on failure', async () => {
    stubApi({ '/api/users/2/reset-password': () => json({ error: { code: 'FORBIDDEN', message: 'You do not have permission to perform this action' } }, 403) });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Reset password for Joy Reyes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate temporary password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You do not have permission');
    expect(screen.queryByTestId('temp-password')).not.toBeInTheDocument();
  });
});

describe('forced password change', () => {
  it.each([
    ['healthworker', '/dashboard'],
    ['superadmin', '/admin'],
  ] as const)('%s with a reset password is held on /change-password until it is changed', async (role, home) => {
    stubApi({ '/api/settings/password': () => json({ ok: true }) });
    renderAt(home, role, { mustChangePassword: true });
    expect(screen.getByTestId('where')).toHaveTextContent('/change-password');
    expect(screen.getByRole('heading', { name: 'Set a new password' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Temporary password'), { target: { value: 'K7m-Q2x-9Rf' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'brand-new-pw' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'brand-new-pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save new password' }));

    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(home));
    expect(calls.find((c) => c.url === '/api/settings/password')!.body).toEqual({ oldPassword: 'K7m-Q2x-9Rf', newPassword: 'brand-new-pw' });
    expect(useAuth.getState().user?.mustChangePassword).toBe(false);
  });

  it('checks the new password before sending it', () => {
    renderAt('/dashboard', 'admin', { mustChangePassword: true });
    fireEvent.change(screen.getByLabelText('Temporary password'), { target: { value: 'K7m-Q2x-9Rf' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'brand-new-pw' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'different-pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save new password' }));
    expect(screen.getByRole('alert')).toHaveTextContent("don't match");
    expect(calls.some((c) => c.url === '/api/settings/password')).toBe(false);
  });
});

describe('each role lands on its own portal', () => {
  /** Signs in through the real Admin Portal form (/login/admin) with the given account role. */
  async function signInThroughAdminPortal(role: 'superadmin' | 'admin') {
    useAuth.setState({ status: 'signedOut', user: null, portal: null, patientId: null });
    stubApi({
      '/api/auth/me': () => json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } }, 401),
      '/api/auth/admin/login': () => json({ user: userFor(role, { fullName: role === 'superadmin' ? 'System Admin' : 'Mark Cruz' }), portal: 'admin', patientId: null }),
    });
    render(
      <MemoryRouter initialEntries={['/login/admin']}>
        <App />
        <Where />
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByLabelText(/Email address/), { target: { value: `${role}@peeksee.local` } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
  }

  it('SuperAdmin signing in at the Admin Portal gets the redesigned portal at /admin', async () => {
    await signInThroughAdminPortal('superadmin');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/admin$/));
    expect(screen.getByRole('navigation', { name: 'SuperAdmin' })).toBeInTheDocument();
    expect(screen.getByText('SuperAdmin', { selector: '.chip' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main Navigation' })).not.toBeInTheDocument();
  });

  it('Admin signing in at the same page gets the clinic portal at /dashboard (old layout, by design)', async () => {
    await signInThroughAdminPortal('admin');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/dashboard$/));
    expect(screen.getByRole('navigation', { name: 'Main Navigation' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'SuperAdmin' })).not.toBeInTheDocument();
  });

  it('a SuperAdmin opening /dashboard (bookmark, old tab) is sent to /admin, never the old shell', () => {
    renderAt('/dashboard', 'superadmin');
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/admin$/);
    expect(screen.getByRole('navigation', { name: 'SuperAdmin' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main Navigation' })).not.toBeInTheDocument();
  });

  it('on a clinic page, the SuperAdmin breadcrumb leads back to /admin', () => {
    renderAt('/reports', 'superadmin');
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' }).querySelector('a')).toHaveAttribute('href', '/admin');
    expect(screen.getByRole('navigation', { name: 'Main Navigation' }).textContent).not.toContain('Dashboard');
  });

  it.each(['admin', 'healthworker'] as const)('%s keeps the clinic dashboard', (role) => {
    renderAt('/dashboard', role);
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/dashboard$/);
    expect(screen.getByRole('navigation', { name: 'Main Navigation' })).toBeInTheDocument();
  });

  it('home routes per role', () => {
    expect(homeRoute('superadmin')).toBe('/admin');
    expect(homeRoute('admin')).toBe('/dashboard');
    expect(homeRoute('healthworker')).toBe('/dashboard');
    expect(canAccessRoute('superadmin', '/dashboard')).toBe(false);
    expect(canAccessRoute('admin', '/admin')).toBe(false);
  });
});

// The handoff's 12 screens = these 11 sidebar items + the Reset Password modal (tested above).
describe('all 11 sidebar items open their implemented screens', () => {
  it.each([
    ['Dashboard', /^Good (morning|afternoon|evening)/],
    ['Users', /^User Management$/],
    ['Facilities', /^Facilities$/],
    ['Sessions', /^Active Sessions$/],
    ['Activity Logs', /^Activity Logs$/],
    ['AI Model', /^AI Model$/],
    ['Device & Hardware', /^Device & Hardware$/],
    ['Consent Notice', /^Consent Notice$/],
    ['Email / SMTP', /^Email \/ SMTP$/],
    ['Backup & Restore', /^Backup & Restore$/],
    ['Settings', /^System Settings$/],
  ] as const)('%s', async (item, heading) => {
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(within(screen.getByRole('navigation', { name: 'SuperAdmin' })).getByRole('link', { name: item }));
    expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeInTheDocument();
    expect(screen.queryByText(/coming in Phase/i)).not.toBeInTheDocument();
  });

  it('the user menu "My profile" opens the account page', async () => {
    renderAt('/admin', 'superadmin');
    fireEvent.click(screen.getByRole('button', { name: /System Admin/ }));
    fireEvent.click(screen.getByRole('link', { name: 'My profile' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/admin/profile');
  });
});

describe('Users: deactivate, reactivate, delete', () => {
  const listCalls = () => calls.filter((c) => c.url.startsWith('/api/users?') && c.url.includes('pageSize=25')).length;

  it('deactivate: busy state, then a success message and a refreshed list', async () => {
    let release!: () => void;
    stubApi({
      '/api/users/2': () => json({ user: { ...USERS[1], status: 'disabled' } }),
    });
    const fetchMock = vi.mocked(fetch);
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === '/api/users/2' && init?.method === 'PATCH') {
        calls.push({ url: '/api/users/2', method: 'PATCH', body: JSON.parse(String(init.body)) });
        return new Promise((resolve) => {
          release = () => resolve(json({ user: { ...USERS[1], status: 'disabled' } }));
        });
      }
      return original(input, init);
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Deactivate Joy Reyes?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    const busyButton = await within(dialog).findByRole('button', { name: 'Deactivating…' });
    expect(busyButton).toBeDisabled();
    fireEvent.click(busyButton);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);

    const before = listCalls();
    release();
    expect(await screen.findByRole('status')).toHaveTextContent('Joy Reyes was deactivated and signed out.');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });

  it('deactivate: a refusal keeps the dialog open with the message', async () => {
    stubApi({
      '/api/users/2': () => json({ error: { code: 'CONFLICT', message: "You can't deactivate the last active SuperAdmin" } }, 409),
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Deactivate Joy Reyes?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent("You can't deactivate the last active SuperAdmin");
    expect(within(dialog).getByRole('button', { name: 'Deactivate' })).toBeEnabled();
  });

  it('reactivate asks for confirmation first', async () => {
    stubApi({ '/api/users/3': () => json({ user: { ...USERS[2], status: 'active' } }) });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Reactivate Lea Bautista' }));
    const dialog = screen.getByRole('dialog', { name: 'Reactivate Lea Bautista?' });
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ status: 'active' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Lea Bautista was reactivated.');
  });

  it('no delete on your own row', async () => {
    renderAt('/admin/users', 'superadmin');
    await screen.findByText('Joy Reyes');
    expect(screen.getByRole('button', { name: 'Delete System Admin' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete Joy Reyes' })).toBeEnabled();
  });

  it('delete: checks first, shows what goes and what stays, needs DELETE typed and a final confirmation', async () => {
    stubApi({
      '/api/users/2/deletion-check': () => json({ deletable: true, reason: null, dependencies: [] }),
      '/api/users/2': () => json({ deleted: true, id: 2, role: 'healthworker', removed: { email_tokens: 1 } }),
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Joy Reyes permanently?' });
    // The account is identified.
    expect(dialog).toHaveTextContent('jreyes@rhu1.local');
    expect(dialog).toHaveTextContent('Health Worker');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Checking whether this account can be deleted');

    const typed = await within(dialog).findByLabelText('Type DELETE to confirm');
    expect(dialog).toHaveTextContent('Permanently removed:');
    expect(dialog).toHaveTextContent('The account, its name, email and password');
    expect(dialog).toHaveTextContent('Kept:');
    const next = within(dialog).getByRole('button', { name: 'Continue' });
    expect(next).toBeDisabled();
    fireEvent.change(typed, { target: { value: 'delete' } });
    expect(next).toBeDisabled();
    fireEvent.change(typed, { target: { value: 'DELETE' } });
    expect(next).toBeEnabled();
    fireEvent.click(next);
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

    // Final confirmation, then one request.
    expect(within(dialog).getByRole('alert')).toHaveTextContent("This can't be undone");
    const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Joy Reyes was permanently deleted from the database (also removed: 1 email tokens).',
    );
    const deletes = calls.filter((c) => c.method === 'DELETE' && c.url === '/api/users/2');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].body).toEqual({ confirm: 'DELETE' });
  });

  it('delete: Back from the final step sends nothing', async () => {
    stubApi({ '/api/users/2/deletion-check': () => json({ deletable: true, reason: null, dependencies: [] }) });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Joy Reyes permanently?' });
    fireEvent.change(await within(dialog).findByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }));
    expect(within(dialog).getByLabelText('Type DELETE to confirm')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('delete: records added since the check block it at the last step', async () => {
    stubApi({
      '/api/users/2/deletion-check': () => json({ deletable: true, reason: null, dependencies: [] }),
      '/api/users/2': () =>
        json({ error: { code: 'DELETE_BLOCKED', message: 'This account has activity history, which must be kept. Deactivate it instead.' } }, 409),
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Joy Reyes permanently?' });
    fireEvent.change(await within(dialog).findByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    expect(await within(dialog).findByText(/activity history, which must be kept/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Deactivate instead' })).toBeInTheDocument();
    expect(screen.queryByText(/permanently deleted/)).not.toBeInTheDocument();
  });

  it('delete: blocked accounts show why and offer deactivation instead', async () => {
    stubApi({
      '/api/users/2/deletion-check': () =>
        json({
          deletable: false,
          reason: 'This account has activity history, which must be kept. Deactivate it instead.',
          dependencies: [{ label: 'activity history', count: 4 }],
        }),
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Joy Reyes permanently?' });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('activity history, which must be kept');
    expect(dialog).toHaveTextContent('activity history (4)');
    expect(within(dialog).queryByLabelText('Type DELETE to confirm')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Delete permanently' })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deactivate instead' }));
    expect(screen.getByRole('dialog', { name: 'Deactivate Joy Reyes?' })).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('delete: a server fault never reads as success or shows raw details', async () => {
    stubApi({
      '/api/users/2/deletion-check': () => json({ deletable: true, reason: null, dependencies: [] }),
      '/api/users/2': () => json({ error: { code: 'INTERNAL', message: 'SQLITE_CONSTRAINT_FOREIGNKEY' } }, 500),
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Joy Reyes permanently?' });
    fireEvent.change(await within(dialog).findByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    expect(await within(dialog).findByText('Unable to delete the account. Nothing was deleted. Try again.')).toBeInTheDocument();
    expect(screen.queryByText(/SQLITE/)).not.toBeInTheDocument();
    expect(screen.queryByText(/permanently deleted/)).not.toBeInTheDocument();
  });
});

describe('Users: patient portal accounts', () => {
  const PATIENTS: ManagedUser[] = [
    { id: 20, email: 'ana@mail.test', fullName: 'Ana Cruz', phone: null, role: 'patient', status: 'active', facilityCode: null, lastLoginAt: null, createdAt: '2026-10-01 08:00:00', patientCode: 'PK01-P0007', emailVerified: true, rejected: false },
    { id: 21, email: 'ben@mail.test', fullName: 'Ben Ramos', phone: null, role: 'patient', status: 'pending', facilityCode: null, lastLoginAt: null, createdAt: '2026-10-02 08:00:00', patientCode: 'PK01-P0008', emailVerified: false, rejected: false },
    { id: 22, email: 'cara@mail.test', fullName: 'Cara Lim', phone: null, role: 'patient', status: 'disabled', facilityCode: null, lastLoginAt: null, createdAt: '2026-10-03 08:00:00', patientCode: 'PK01-P0009', emailVerified: false, rejected: false },
  ];
  const REJECTED: ManagedUser = { id: 30, email: 'req@rhu1.local', fullName: 'Rae Request', phone: null, role: 'healthworker', status: 'disabled', facilityCode: null, lastLoginAt: null, createdAt: '2026-10-04 08:00:00', rejected: true };
  const list = (users: ManagedUser[], total = users.length) => () => json({ users, total, page: 1, pageSize: 25 });

  it('Patients view: Patient ID, created date, verification badge, no staff-only actions', async () => {
    stubApi({ '/api/users?': list(PATIENTS) });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Patients' }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('scope=patients'))).toBe(true));
    expect(await screen.findByText('PK01-P0007')).toBeInTheDocument();
    expect(screen.getByText('Oct 1, 2026')).toBeInTheDocument();
    expect(screen.getByText('Unverified')).toHaveClass('b-warn');
    expect(screen.getByText(/Patients without a portal account aren't listed/)).toBeInTheDocument();
    // Account actions only: profile edits and password resets aren't done here.
    expect(screen.queryByRole('button', { name: 'Edit Ana Cruz' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset password for Ana Cruz' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve Ben Ramos' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deactivate Ana Cruz' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Deactivate Ben Ramos' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reactivate Cara Lim' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete Ana Cruz' })).toBeEnabled();
  });

  it('search box queries name, email or Patient ID', async () => {
    renderAt('/admin/users', 'superadmin');
    await screen.findByText('Joy Reyes');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search accounts' }), { target: { value: 'PK01-P0007' } });
    await waitFor(() => expect(calls.some((c) => c.url.includes('q=PK01-P0007'))).toBe(true));
  });

  it('pages through long lists', async () => {
    stubApi({ '/api/users?': list(PATIENTS, 60) });
    renderAt('/admin/users', 'superadmin');
    expect(await screen.findByText('Showing 1–25 of 60')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('page=2&'))).toBe(true));
    expect(await screen.findByText('Showing 26–50 of 60')).toBeInTheDocument();
  });

  it('deactivating a patient says the medical record is kept', async () => {
    stubApi({ '/api/users?': list(PATIENTS), '/api/users/20': () => json({ user: { ...PATIENTS[0], status: 'disabled' } }) });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate Ana Cruz' }));
    const dialog = screen.getByRole('dialog', { name: 'Deactivate Ana Cruz?' });
    expect(dialog).toHaveTextContent('patient record, screenings, reports, appointments and consents are kept');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Ana Cruz was deactivated and signed out.');
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ url: '/api/users/20', body: { status: 'disabled' } });
  });

  it('reactivating an unverified patient says verification is still needed', async () => {
    stubApi({ '/api/users?': list(PATIENTS), '/api/users/22': () => json({ user: { ...PATIENTS[2], status: 'pending' } }) });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Reactivate Cara Lim' }));
    const dialog = screen.getByRole('dialog', { name: 'Reactivate Cara Lim?' });
    expect(dialog).toHaveTextContent("hasn't verified their email yet");
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reactivate' }));
    expect(await screen.findByRole('status')).toHaveTextContent('They still need to verify their email');
  });

  it('a blocked patient deletion offers deactivation; an inactive one says so', async () => {
    stubApi({
      '/api/users?': list(PATIENTS),
      '/api/users/22/deletion-check': () =>
        json({ deletable: false, reason: 'This account has a linked patient profile and activity history, which must be kept. Deactivate it instead.', dependencies: [] }),
    });
    renderAt('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Cara Lim' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete Cara Lim permanently?' });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('a linked patient profile');
    expect(dialog).toHaveTextContent('already inactive');
    expect(within(dialog).queryByRole('button', { name: 'Deactivate instead' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Delete permanently' })).not.toBeInTheDocument();
  });

  it('a rejected request shows Rejected and offers Approve, not Reactivate', async () => {
    stubApi({ '/api/users?': list([REJECTED]), '/api/users/30/approve': () => json({ user: { ...REJECTED, status: 'active' } }) });
    renderAt('/admin/users', 'superadmin');
    expect(await screen.findByText('Rejected')).toHaveClass('b-off');
    expect(screen.queryByRole('button', { name: 'Reactivate Rae Request' })).not.toBeInTheDocument();
    // A Health Worker is approved together with its clinic role (dialog).
    fireEvent.click(screen.getByRole('button', { name: 'Approve Rae Request' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Choose a clinic role/);
    expect(calls.some((c) => c.url === '/api/users/30/approve')).toBe(false);
    fireEvent.click(within(dialog).getByLabelText(/^Secretary/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/users/30/approve' && c.method === 'POST')).toBe(true));
    const sent = calls.find((c) => c.url === '/api/users/30/approve')!;
    expect(sent.body).toMatchObject({ subrole: 'secretary' });
  });
});

describe('Notifications bell: access requests', () => {
  it('asks for pending staff only, and its link opens the staff view of pending requests', async () => {
    renderAt('/admin/users?status=pending&scope=staff', 'superadmin');
    await screen.findByText('Joy Reyes');
    // The bell: staff requests only (unverified patients aren't access requests).
    expect(calls.some((c) => c.url === '/api/users?status=pending&scope=staff')).toBe(true);
    expect(calls.some((c) => c.url === '/api/users?status=pending')).toBe(false);
    // The table: staff, pending.
    const table = calls.find((c) => c.url.includes('pageSize=25'))!;
    expect(table.url).toContain('scope=staff');
    expect(table.url).toContain('status=pending');
    expect(screen.getByRole('button', { name: 'Staff' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Showing pending access requests/)).toBeInTheDocument();
  });
});

describe('Users: status filter', () => {
  it('filters by status through the URL', async () => {
    renderAt('/admin/users', 'superadmin');
    await screen.findByText('Joy Reyes');
    const group = screen.getByRole('group', { name: 'Filter by status' });
    expect(within(group).getByRole('button', { name: 'Any status' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(group).getByRole('button', { name: 'Inactive' }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('pageSize=25') && c.url.includes('status=disabled'))).toBe(true));
    expect(within(group).getByRole('button', { name: 'Inactive' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(group).getByRole('button', { name: 'Any status' }));
    await waitFor(() => expect(within(group).getByRole('button', { name: 'Any status' })).toHaveAttribute('aria-pressed', 'true'));
  });
});
