import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from '../components/AppShell';
import { MyActivity, type MyActivityRow } from '../pages/MyActivity';
import { canAccessRoute } from '../lib/access';
import { useAuth, type Role } from '../stores/auth';

/** Audit M6: the Health Worker's My Activity page and its access rules. */

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

const CATEGORIES = [
  { key: 'patients', label: 'Patients' },
  { key: 'screenings', label: 'Screenings' },
  { key: 'sync', label: 'Offline sync' },
];
const row = (id: number, over: Partial<MyActivityRow> = {}): MyActivityRow => ({
  id,
  action: 'screening.started',
  label: 'Diagnostic Eye Scan',
  text: { action: 'Started screening', target: 'PK01-P0007' },
  category: 'screenings',
  categoryLabel: 'Screenings',
  outcome: null,
  patient: { id: '7a7a7a7a-0000-4000-8000-000000000007', code: 'PK01-P0007' },
  createdAt: '2026-11-16 01:30:00',
  ...over,
});

function stub(handler: (params: URLSearchParams) => Promise<Response>) {
  const f = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/audit-logs/mine')) return handler(new URL(url, 'http://x').searchParams);
    return json({}, 404);
  });
  vi.stubGlobal('fetch', f);
  return f;
}
const mineCalls = (f: ReturnType<typeof stub>) =>
  f.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/audit-logs/mine')).map((u) => new URL(u, 'http://x').searchParams);

const page = (activities: MyActivityRow[], total = activities.length, p = 1) =>
  json({ activities, categories: CATEGORIES, total, page: p, pageSize: 15 });

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/my-activity']}>
      <Routes>
        <Route path="/my-activity" element={<div className="app"><MyActivity /></div>} />
        <Route path="/patients/:id" element={<p>Patient record</p>} />
      </Routes>
    </MemoryRouter>,
  );

afterEach(() => vi.unstubAllGlobals());

describe('My Activity page', () => {
  it('lists my activity with description, category, patient link and outcome', async () => {
    const f = stub(() =>
      page([
        row(2, { action: 'patient.sync_conflict', text: { action: 'Offline edit conflicted with a newer record', target: 'PK01-P0007' }, category: 'sync', categoryLabel: 'Offline sync', outcome: 'conflict' }),
        row(1, { action: 'auth.login', text: { action: 'Logged in', target: null }, category: 'sign_in', categoryLabel: 'Sign-in & settings', patient: null }),
      ]),
    );
    renderPage();
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Offline edit conflicted with a newer record');
    expect(rows[0]).toHaveTextContent('Offline sync');
    expect(within(rows[0]).getByText('Conflict')).toBeInTheDocument();
    expect(within(rows[0]).getByRole('link', { name: 'PK01-P0007' })).toHaveAttribute('href', '/patients/7a7a7a7a-0000-4000-8000-000000000007');
    expect(rows[1]).toHaveTextContent('Logged in');
    expect(within(rows[1]).queryByRole('link')).toBeNull();
    // The request carries no user/actor parameter: ownership is the server's.
    const params = mineCalls(f)[0];
    expect([...params.keys()].sort()).toEqual(['page', 'pageSize']);
    expect(params.get('page')).toBe('1');
  });

  it('shows a loading state, then the empty state', async () => {
    let release: ((r: Response) => void) | null = null;
    const f = stub(() => new Promise<Response>((r) => (release = r)));
    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Loading your activity…');
    await waitFor(() => expect(mineCalls(f)).toHaveLength(1));
    release!(new Response(JSON.stringify({ activities: [], categories: CATEGORIES, total: 0, page: 1, pageSize: 15 }), { status: 200 }));
    expect(await screen.findByText('No activity recorded yet.')).toBeInTheDocument();
  });

  it('shows an error with Retry, and recovers', async () => {
    let fail = true;
    stub(() => (fail ? json({ error: { code: 'INTERNAL', message: 'Server unavailable' } }, 500) : page([row(1)])));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Started screening')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sends the timeline, category and clinic-date filters, resetting to page 1', async () => {
    const f = stub(() => page([row(1)], 40));
    renderPage();
    await screen.findByText('Started screening');
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => expect(mineCalls(f).at(-1)?.get('page')).toBe('2'));

    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(mineCalls(f).at(-1)?.get('range')).toBe('today'));
    expect(mineCalls(f).at(-1)?.get('page')).toBe('1');

    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'sync' } });
    fireEvent.change(screen.getByLabelText('From date'), { target: { value: '2026-11-16' } });
    fireEvent.change(screen.getByLabelText('To date'), { target: { value: '2026-11-17' } });
    await waitFor(() => {
      const last = mineCalls(f).at(-1)!;
      expect([last.get('category'), last.get('from'), last.get('to'), last.get('range')]).toEqual(['sync', '2026-11-16', '2026-11-17', 'today']);
    });
    expect(screen.getByRole('option', { name: 'Offline sync' })).toBeInTheDocument();
  });

  it('says when nothing matches the filters, and clears them', async () => {
    const f = stub((p) => (p.get('category') ? page([]) : page([row(1)])));
    renderPage();
    await screen.findByText('Started screening');
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'patients' } });
    expect(await screen.findByText('No activity matches these filters.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('Started screening')).toBeInTheDocument();
    expect(mineCalls(f).at(-1)?.get('category')).toBeNull();
  });
});

describe('My Activity access', () => {
  function signIn(role: Role) {
    useAuth.setState({
      status: 'signedIn',
      user: { id: 1, email: `${role}@x`, fullName: 'Test User', phone: null, role, subrole: role === 'healthworker' ? 'doctor' : null, status: 'active', facilityCode: null, lastLoginAt: null },
    });
  }
  function Shell({ page: name }: { page: string }) {
    const location = useLocation();
    return (
      <AppShell pathname={location.pathname}>
        <p>{name} page</p>
      </AppShell>
    );
  }
  const renderAt = (path: string) =>
    render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/dashboard" element={<Shell page="dashboard" />} />
          <Route path="/my-activity" element={<Shell page="my-activity" />} />
          <Route path="/admin" element={<p>admin home</p>} />
        </Routes>
      </MemoryRouter>,
    );
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(() => json({}, 404))));

  it('only Health Workers get the route and the sidebar item', () => {
    expect(canAccessRoute('healthworker', '/my-activity')).toBe(true);
    expect(canAccessRoute('admin', '/my-activity')).toBe(false);
    expect(canAccessRoute('superadmin', '/my-activity')).toBe(false);

    signIn('healthworker');
    const { unmount } = renderAt('/my-activity');
    expect(screen.getByText('my-activity page')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main Navigation' })).toHaveTextContent('My Activity');
    expect(screen.getByRole('navigation', { name: 'Main Navigation' })).not.toHaveTextContent('Activity Logs');
    unmount();

    signIn('admin');
    renderAt('/my-activity');
    expect(screen.getByText('dashboard page')).toBeInTheDocument(); // sent home
    expect(screen.getByRole('navigation', { name: 'Main Navigation' })).not.toHaveTextContent('My Activity');
    expect(screen.getByRole('navigation', { name: 'Main Navigation' })).toHaveTextContent('Activity Logs');
  });
});
