import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import type { ManagedUser } from '../lib/types';
import { useAuth, type AuthUser, type Role } from '../stores/auth';

/** P1: Health Worker clinic roles in the UI (fail-closed screen, header chip,
 *  SuperAdmin assignment). Synthetic users only. */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const NOTE = 'Authorized by the RHU head; screening training batch 2026-11.';

const LEGACY: ManagedUser = {
  id: 5, email: 'legacy@rhu1.local', fullName: 'Lee Legacy', phone: null, role: 'healthworker', status: 'active',
  facilityCode: null, facilityName: null, lastLoginAt: null, createdAt: '2026-10-01 08:00:00', subrole: null, professionalTitle: 'nurse',
};
const SECRETARY: ManagedUser = { ...LEGACY, id: 6, email: 'sec@rhu1.local', fullName: 'Sam Secretary', subrole: 'secretary', professionalTitle: null };
const PENDING: ManagedUser = { ...LEGACY, id: 7, email: 'req@rhu1.local', fullName: 'Rae Request', status: 'pending', professionalTitle: null };

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];

function stubApi(users: ManagedUser[], overrides: Record<string, (call: Call) => Response> = {}) {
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
      if (url.startsWith('/api/users?')) return Promise.resolve(json({ users, total: users.length, page: 1, pageSize: 25 }));
      if (url.startsWith('/api/auth/me')) return Promise.resolve(json({ user: useAuth.getState().user }));
      return Promise.resolve(json({}, 404));
    }),
  );
}

function renderAs(path: string, role: Role, extra: Partial<AuthUser> = {}) {
  const user: AuthUser = {
    id: 1, email: `${role}@x.y`, fullName: 'Test User', phone: null, role, status: 'active', facilityCode: null, lastLoginAt: null, ...extra,
  };
  useAuth.setState({ status: 'signedIn', user, portal: role === 'healthworker' ? 'healthworker' : 'admin', patientId: null });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

beforeEach(() => stubApi([]));
afterEach(() => vi.unstubAllGlobals());

describe('Health Worker without a clinic role', () => {
  it.each(['/dashboard', '/patients', '/screenings/new', '/reports', '/appointments', '/settings'])(
    '%s shows the role-not-assigned screen and calls no clinic API',
    async (path) => {
      renderAs(path, 'healthworker', { subrole: null });
      expect(await screen.findByRole('heading', { name: /clinic role hasn't been assigned/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
      expect(screen.queryByRole('navigation', { name: 'Main Navigation' })).not.toBeInTheDocument();
      expect(calls.filter((c) => !c.url.startsWith('/api/auth/') && !c.url.startsWith('/api/meta'))).toEqual([]);
    },
  );

  it('a professional title alone changes nothing', async () => {
    renderAs('/dashboard', 'healthworker', { subrole: null, professionalTitle: 'physician' });
    expect(await screen.findByRole('heading', { name: /clinic role hasn't been assigned/ })).toBeInTheDocument();
  });
});

describe('assigned Health Workers', () => {
  it.each([
    ['secretary', 'Secretary'],
    ['doctor', 'Doctor / Specialist'],
  ])('a %s gets the clinic shell with their clinic role in the header', async (subrole, label) => {
    const { container } = renderAs('/dashboard', 'healthworker', { subrole });
    expect(await screen.findByRole('navigation', { name: 'Main Navigation' })).toBeInTheDocument();
    expect(container.querySelector('.hdr .chip')).toHaveTextContent(label);
    expect(screen.queryByRole('heading', { name: /clinic role hasn't been assigned/ })).not.toBeInTheDocument();
  });
});

describe('Secretary dashboard (P4: front-desk summary only)', () => {
  it('renders from the front-desk summary without requesting screening data', async () => {
    stubApi([], {
      '/api/dashboard/summary': () =>
        json({
          clinicToday: '2026-12-13',
          timeZone: 'Asia/Manila',
          frontDesk: {
            counts: { today: 0, pendingRequests: 0, confirmedUpcoming: 0, registeredThisWeek: 42 },
            pendingRequests: [],
            today: [],
            upcomingConfirmed: [],
            recentPatients: [],
          },
        }),
    });
    renderAs('/dashboard', 'healthworker', { subrole: 'secretary' });
    expect(await screen.findByText('42')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main Navigation' })).toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong/i)).not.toBeInTheDocument();
    expect(calls.some((c) => c.url.startsWith('/api/dashboard/stats') || c.url.startsWith('/api/screenings'))).toBe(false);
  });
});

describe('SuperAdmin → Users: clinic roles', () => {
  it('shows each Health Worker role and lets the SuperAdmin find unassigned ones', async () => {
    stubApi([LEGACY, SECRETARY]);
    renderAs('/admin/users?scope=staff', 'superadmin');
    const legacyRow = (await screen.findByText('Lee Legacy')).closest('.row, [class*="tr"], div')!.parentElement!.parentElement!;
    expect(within(legacyRow).getByText('Role not assigned')).toHaveClass('b-warn');
    expect(within(legacyRow).getByText('Health Worker · Nurse')).toBeInTheDocument();
    expect(screen.getAllByText('Secretary').length).toBeGreaterThan(0);

    fireEvent.click(within(screen.getByRole('group', { name: 'Filter by role' })).getByRole('button', { name: 'Role not assigned' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes('role=healthworker') && c.url.includes('subrole=unassigned'))).toBe(true),
    );
  });

  it('assigning Doctor / Specialist needs an authorization note, then PUTs the role', async () => {
    stubApi([LEGACY], {
      '/api/users/5/clinic-role': () => json({ user: { ...LEGACY, subrole: 'doctor' }, changed: true, sessionsRevoked: 2 }),
    });
    renderAs('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Clinic role for Lee Legacy' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/signs them out of every device/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByLabelText(/^Doctor \/ Specialist/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save clinic role' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/authorization note/);
    expect(calls.some((c) => c.url === '/api/users/5/clinic-role')).toBe(false);

    fireEvent.change(within(dialog).getByLabelText(/Authorization note/), { target: { value: NOTE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save clinic role' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/users/5/clinic-role' && c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.url === '/api/users/5/clinic-role')!.body).toEqual({
      subrole: 'doctor',
      professionalTitle: 'nurse',
      authorizationNote: NOTE,
    });
    expect(await screen.findByText(/clinic role is now Doctor \/ Specialist\. They were signed out of 2 sessions\./)).toBeInTheDocument();
  });

  it('a Secretary assignment needs no note', async () => {
    stubApi([LEGACY], {
      '/api/users/5/clinic-role': () => json({ user: { ...LEGACY, subrole: 'secretary' }, changed: true, sessionsRevoked: 0 }),
    });
    renderAs('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Clinic role for Lee Legacy' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText(/^Secretary/));
    expect(within(dialog).queryByLabelText(/Authorization note/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save clinic role' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/users/5/clinic-role')).toBe(true));
    expect(calls.find((c) => c.url === '/api/users/5/clinic-role')!.body).toMatchObject({ subrole: 'secretary' });
  });

  it('approving a Health Worker request opens the clinic-role dialog (no role, no approval)', async () => {
    stubApi([PENDING], { '/api/users/7/approve': () => json({ user: { ...PENDING, status: 'active', subrole: 'secretary' } }) });
    renderAs('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve Rae Request' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText(/^Not assigned/)).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Choose a clinic role/);
    fireEvent.click(within(dialog).getByLabelText(/^Secretary/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/users/7/approve' && c.method === 'POST')).toBe(true));
    expect(await screen.findByText('Rae Request was approved as Secretary.')).toBeInTheDocument();
  });

  it('creating a Health Worker shows the clinic-role fields and checks the Doctor note', async () => {
    stubApi([], { '/api/users': (c) => (c.method === 'POST' ? json({ user: {} }, 201) : json({ users: [], total: 0 })) });
    renderAs('/admin/users', 'superadmin');
    fireEvent.click(await screen.findByRole('button', { name: 'Add user' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('Clinic role')).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Role'), { target: { value: 'healthworker' } });
    expect(within(dialog).getByText('Clinic role')).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Full name'), { target: { value: 'New Worker' } });
    fireEvent.change(within(dialog).getByLabelText('Email'), { target: { value: 'new@rhu1.local' } });
    fireEvent.change(within(dialog).getByLabelText('Initial password'), { target: { value: 'password-123' } });
    fireEvent.click(within(dialog).getByLabelText(/^Doctor \/ Specialist/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add user' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/authorization note/);
    expect(calls.some((c) => c.url === '/api/users' && c.method === 'POST')).toBe(false);

    fireEvent.change(within(dialog).getByLabelText(/Authorization note/), { target: { value: NOTE } });
    fireEvent.change(within(dialog).getByLabelText('Professional title'), { target: { value: 'nurse' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add user' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/users' && c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.url === '/api/users' && c.method === 'POST')!.body).toMatchObject({
      role: 'healthworker',
      subrole: 'doctor',
      professionalTitle: 'nurse',
      authorizationNote: NOTE,
    });
  });
});
