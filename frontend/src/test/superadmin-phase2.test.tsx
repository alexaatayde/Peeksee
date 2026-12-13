import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import type { AdminFacility, AdminSession, AuditLogEntry, ManagedUser } from '../lib/types';
import { useAuth, type Role } from '../stores/auth';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const FACILITIES: AdminFacility[] = [
  { id: 1, code: 'RHU1', name: 'Rural Health Unit 1', type: 'rhu', address: 'Poblacion, Lipa', phone: '0917', status: 'active', users: 2, activeUsers: 2, patients: 12 },
  { id: 2, code: 'BHS1', name: 'Barangay Health Station', type: 'bhs', address: null, phone: null, status: 'inactive', users: 0, activeUsers: 0, patients: 0 },
];

const STAFF: ManagedUser[] = [
  { id: 2, email: 'jreyes@rhu1.local', fullName: 'Joy Reyes', phone: null, role: 'healthworker', status: 'active', facilityCode: 'RHU1', facilityName: 'Rural Health Unit 1', lastLoginAt: null },
];

const now = new Date();
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
const SESSIONS: AdminSession[] = [
  { id: 10, user: { id: 1, fullName: 'System Admin', role: 'superadmin' }, portal: 'admin', device: 'Chrome · Windows', ip: '192.168.1.20', signedInAt: minutesAgo(30), lastSeenAt: minutesAgo(0), current: true },
  { id: 11, user: { id: 2, fullName: 'Joy Reyes', role: 'healthworker' }, portal: 'healthworker', device: 'PeekSee kiosk · Raspberry Pi', ip: '192.168.1.50', signedInAt: minutesAgo(60), lastSeenAt: minutesAgo(2), current: false },
  { id: 12, user: { id: 9, fullName: 'Tony Stark', role: 'patient' }, portal: 'patient', device: 'Safari · iPhone', ip: '112.198.x.x', signedInAt: minutesAgo(90), lastSeenAt: minutesAgo(40), current: false },
];

const LOGS: AuditLogEntry[] = [
  { id: 5, action: 'user.password_reset', label: 'Password Reset', text: { action: 'Reset password', target: 'adelacruz' }, actor: 'System Admin', actorRole: 'superadmin', createdAt: '2026-11-01 08:47:00' },
  { id: 4, action: 'auth.login', label: 'Sign In', text: { action: 'Logged in', target: null }, actor: 'Joy Reyes', actorRole: 'healthworker', createdAt: '2026-11-01 08:00:00' },
];

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let sessions = SESSIONS;

function stubApi(overrides: Record<string, (call: Call) => Response> = {}) {
  calls = [];
  sessions = SESSIONS;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const call = { url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      for (const [key, handler] of Object.entries(overrides)) {
        const [method, prefix] = key.includes(' ') ? key.split(' ') : ['', key];
        if (url.startsWith(prefix) && (!method || method === call.method)) return Promise.resolve(handler(call));
      }
      if (url === '/api/facilities') return Promise.resolve(json({ facilities: FACILITIES }));
      if (url.startsWith('/api/users?')) return Promise.resolve(json({ users: STAFF, total: STAFF.length, page: 1, pageSize: 100 }));
      if (url === '/api/admin/sessions' && call.method === 'GET') return Promise.resolve(json({ sessions }));
      if (url.startsWith('/api/audit-logs?')) return Promise.resolve(json({ logs: LOGS, total: 120, page: 1, pageSize: 50 }));
      return Promise.resolve(json({}, 404));
    }),
  );
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderAt(path: string, role: Role = 'superadmin') {
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: `${role}@x.y`, fullName: 'System Admin', phone: null, role, status: 'active', facilityCode: null, lastLoginAt: null, subrole: role === 'healthworker' ? 'doctor' : null },
    portal: role === 'healthworker' ? 'healthworker' : 'admin',
    patientId: null,
  });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => stubApi());
afterEach(() => vi.unstubAllGlobals());

describe('access', () => {
  it.each([
    ['admin', '/admin/facilities'],
    ['admin', '/admin/sessions'],
    ['healthworker', '/admin/activity-logs'],
  ] as const)('%s opening %s is sent to /dashboard without calling SuperAdmin APIs', (role, path) => {
    renderAt(path, role);
    expect(screen.getByTestId('where')).toHaveTextContent('/dashboard');
    expect(calls.some((c) => c.url.startsWith('/api/admin/') || c.url === '/api/facilities')).toBe(false);
  });

  it('the sidebar marks Facilities, Sessions and Activity Logs active on their pages', async () => {
    renderAt('/admin/sessions');
    const nav = screen.getByRole('navigation', { name: 'SuperAdmin' });
    expect(within(nav).getByRole('link', { name: 'Sessions' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(nav).getByRole('link', { name: 'Facilities' }));
    expect(within(nav).getByRole('link', { name: 'Facilities' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(nav).getByRole('link', { name: 'Activity Logs' }));
    expect(await screen.findByRole('heading', { name: 'Activity Logs' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Activity Logs' })).toHaveAttribute('aria-current', 'page');
  });
});

describe('Facilities', () => {
  it('lists facilities with counts and status from the API', async () => {
    renderAt('/admin/facilities');
    expect(await screen.findByText('Rural Health Unit 1')).toBeInTheDocument();
    expect(screen.getByText('2 facilities')).toHaveClass('chip');
    expect(screen.getByText('Poblacion, Lipa')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toHaveClass('bd', 'b-off');
    expect(screen.getAllByText('Active')[0]).toHaveClass('b-on');
  });

  it('adds a facility (code upper-cased) and shows field errors from the server', async () => {
    stubApi({
      'POST /api/facilities': (call) =>
        (call.body as { name: string }).name
          ? json({ facility: { ...FACILITIES[0], id: 3, code: 'RHU3', name: 'Rural Health Unit 3' } }, 201)
          : json({ error: { code: 'VALIDATION', message: 'Invalid request', details: { fieldErrors: { name: ['Enter the facility name'] } } } }, 400),
    });
    renderAt('/admin/facilities');
    const form = screen.getByRole('region', { name: 'Add facility' });
    fireEvent.click(within(form).getByRole('button', { name: 'Save facility' }));
    expect(await within(form).findByText('Enter the facility name')).toBeInTheDocument();

    fireEvent.change(within(form).getByLabelText('Facility name'), { target: { value: 'Rural Health Unit 3' } });
    fireEvent.change(within(form).getByLabelText('Facility code'), { target: { value: 'rhu3' } });
    fireEvent.change(within(form).getByLabelText('Address'), { target: { value: 'San Jose' } });
    fireEvent.change(within(form).getByLabelText('Contact number'), { target: { value: '0917 000 0000' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save facility' }));
    expect(await within(form).findByText('Rural Health Unit 3 added.')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'POST').at(-1)!.body).toEqual({ name: 'Rural Health Unit 3', code: 'RHU3', address: 'San Jose', phone: '0917 000 0000' });
    expect(within(form).getByLabelText('Facility name')).toHaveValue('');
  });

  it('edits a facility: code locked once in use, assigned staff listed, deactivate via the toggle', async () => {
    stubApi({ 'PATCH /api/facilities/1': () => json({ facility: FACILITIES[0] }) });
    renderAt('/admin/facilities');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Rural Health Unit 1' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit Rural Health Unit 1' });
    expect(within(dialog).getByLabelText('Facility code')).toBeDisabled();
    expect(await within(dialog).findByText('Joy Reyes')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('facility=RHU1') && c.url.includes('scope=staff'))).toBe(true);
    expect(within(dialog).getByRole('link', { name: 'Users' })).toHaveAttribute('href', '/admin/users?facility=RHU1');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Active' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const body = calls.find((c) => c.method === 'PATCH')!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'Rural Health Unit 1', status: 'inactive', type: 'rhu' });
    expect(body).not.toHaveProperty('code');
  });

  it('shows the server refusal (e.g. active staff still assigned)', async () => {
    stubApi({ 'PATCH /api/facilities/1': () => json({ error: { code: 'CONFLICT', message: 'Move or deactivate its 2 active staff accounts first' } }, 409) });
    renderAt('/admin/facilities');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Rural Health Unit 1' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Active' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('2 active staff accounts');
  });
});

describe('Sessions', () => {
  it('lists sessions with portal, device, address and last seen; your own row has no End', async () => {
    renderAt('/admin/sessions');
    expect(await screen.findByText('PeekSee kiosk · Raspberry Pi')).toBeInTheDocument();
    expect(screen.getByText('3 active')).toHaveClass('chip');
    expect(screen.getByText('This session')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End session for System Admin' })).not.toBeInTheDocument();
    expect(screen.getByText('112.198.x.x')).toHaveClass('mono');
    expect(screen.getByText('2 min ago')).toBeInTheDocument();
    expect(screen.getByText('40 min ago')).toBeInTheDocument();
    expect(screen.getAllByText('Health Worker', { selector: '.bd' })).toHaveLength(1);
  });

  it('ends one session through the API and refreshes', async () => {
    stubApi({
      'DELETE /api/admin/sessions/11': () => {
        sessions = SESSIONS.filter((s) => s.id !== 11);
        return json({ ok: true });
      },
    });
    renderAt('/admin/sessions');
    fireEvent.click(await screen.findByRole('button', { name: 'End session for Joy Reyes' }));
    expect(await screen.findByText("Ended Joy Reyes's session. Logged to Activity Logs.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('PeekSee kiosk · Raspberry Pi')).not.toBeInTheDocument());
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/admin/sessions/11')).toBe(true);
  });

  it('"End all except mine" asks first, then calls revoke-others', async () => {
    stubApi({
      'POST /api/admin/sessions/revoke-others': () => {
        sessions = SESSIONS.filter((s) => s.current);
        return json({ ok: true, revoked: 2 });
      },
    });
    renderAt('/admin/sessions');
    await screen.findByText('Tony Stark');
    fireEvent.click(screen.getByRole('button', { name: 'End all except mine' }));
    const dialog = screen.getByRole('dialog', { name: 'End all other sessions?' });
    expect(within(dialog).getByText(/2 other sessions will be signed out/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('revoke-others'))).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'End all except mine' }));
    expect(await screen.findByText('Ended 2 sessions. Logged to Activity Logs.')).toBeInTheDocument();
    expect(calls.find((c) => c.url.endsWith('revoke-others'))!.body).toEqual({});
    await waitFor(() => expect(screen.getByText('1 active')).toBeInTheDocument());
  });
});

describe('Activity Logs', () => {
  it('shows entries with plain-language action and target', async () => {
    renderAt('/admin/activity-logs');
    expect(await screen.findByText('Reset password')).toBeInTheDocument();
    expect(screen.getByText('adelacruz')).toHaveClass('mono');
    expect(screen.getByText('120 entries')).toHaveClass('chip');
    expect(screen.getByRole('button', { name: /Show more \(118 left\)/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Export CSV' })).toHaveAttribute('href', '/api/audit-logs/export.csv');
  });

  it('sends the filters to the API and to the CSV export', async () => {
    renderAt('/admin/activity-logs');
    await screen.findByText('Reset password');
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'password_reset' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'SuperAdmin' }));
    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'System' } });

    await waitFor(() => {
      const last = calls.filter((c) => c.url.startsWith('/api/audit-logs?')).at(-1)!.url;
      expect(last).toContain('user=System');
    });
    const last = new URL(calls.filter((c) => c.url.startsWith('/api/audit-logs?')).at(-1)!.url, 'http://x');
    expect(Object.fromEntries(last.searchParams)).toMatchObject({
      action: 'password_reset', from: '2026-11-01', to: '2026-11-02', role: 'superadmin', user: 'System', page: '1',
    });
    expect(screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href')).toBe(
      '/api/audit-logs/export.csv?user=System&action=password_reset&from=2026-11-01&to=2026-11-02&role=superadmin',
    );
  });

  it('loads the next page on "Show more"', async () => {
    renderAt('/admin/activity-logs');
    fireEvent.click(await screen.findByRole('button', { name: /Show more/ }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('page=2'))).toBe(true));
  });

  it('flags an inverted date range', async () => {
    renderAt('/admin/activity-logs');
    await screen.findByText('Reset password');
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-05' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-11-01' } });
    expect(screen.getByRole('alert')).toHaveTextContent('“From” must be on or before “To”.');
  });
});

describe('Users ← Facilities', () => {
  it('?facility= filters the staff list; Edit can assign a facility (inactive ones hidden)', async () => {
    stubApi({ 'PATCH /api/users/2': () => json({ user: STAFF[0] }) });
    renderAt('/admin/users?facility=RHU1');
    expect(await screen.findByText('Joy Reyes')).toBeInTheDocument();
    expect(calls.some((c) => c.url.includes('scope=staff') && c.url.includes('facility=RHU1'))).toBe(true);
    expect(screen.getByText(/Showing accounts at RHU1/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Joy Reyes' }));
    const dialog = screen.getByRole('dialog', { name: 'Edit user' });
    const select = within(dialog).getByLabelText('Facility');
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2)); // None + RHU1 (BHS1 inactive)
    fireEvent.change(select, { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toMatchObject({ facilityCode: null });
  });
});
