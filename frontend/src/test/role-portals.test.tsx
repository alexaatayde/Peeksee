import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import { canAccessRoute } from '../lib/access';
import { activeNavItem, clinicNavFor } from '../lib/clinicNav';
import type { AppointmentRow, DashboardSummary } from '../lib/types';
import { useAuth, type AuthUser } from '../stores/auth';
import { useMeta } from '../stores/meta';

/** P4: the Secretary and Doctor / Specialist portals (UI only; the server decides). */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const appt = (id: number, name: string, status: AppointmentRow['status'], extra: Partial<AppointmentRow> = {}): AppointmentRow => ({
  id,
  patientId: `00000000-0000-4000-8000-00000000000${id}` as AppointmentRow['patientId'],
  patientCode: `PK01-P000${id}`,
  patientName: name,
  scheduledAt: '2099-01-05T02:00:00.000Z',
  endsAt: '2099-01-05T02:30:00.000Z',
  status,
  notes: null,
  healthWorker: null,
  createdAt: '2026-12-01 00:00:00',
  updatedAt: '2026-12-01 00:00:00',
  ...extra,
});

const FRONT_DESK: DashboardSummary = {
  clinicToday: '2099-01-05',
  timeZone: 'Asia/Manila',
  frontDesk: {
    counts: { today: 2, pendingRequests: 1, confirmedUpcoming: 1, registeredThisWeek: 3 },
    pendingRequests: [appt(1, 'Pia Synthetic', 'pending')],
    today: [appt(1, 'Pia Synthetic', 'pending'), appt(2, 'Cora Synthetic', 'confirmed')],
    upcomingConfirmed: [appt(2, 'Cora Synthetic', 'confirmed')],
    recentPatients: [{ id: '00000000-0000-4000-8000-000000000009', patientCode: 'PK01-P0009', patientName: 'Nina Newcomer', createdAt: '2099-01-04 01:00:00' }],
  },
};

const CLINICAL: DashboardSummary = {
  clinicToday: '2099-01-05',
  timeZone: 'Asia/Manila',
  clinical: {
    counts: { todayConfirmed: 2, awaitingScreening: 1, sessionsOpen: 1, awaitingReview: 4, finishedToday: 2 },
    todayConfirmed: [
      appt(2, 'Cora Synthetic', 'confirmed', { screening: null }),
      appt(3, 'Dino Synthetic', 'confirmed', { screening: { id: 77, status: 'in_progress' } }),
    ],
    openSessions: [
      { id: 77, status: 'in_progress', createdAt: '2099-01-05 01:00:00', startedAt: null, patientId: '00000000-0000-4000-8000-000000000003', patientCode: 'PK01-P0003', patientName: 'Dino Synthetic' },
    ],
  },
};

type Call = { url: string; method: string; body?: unknown };
let calls: Call[] = [];
let routes: Record<string, (call: Call) => Response> = {};

beforeEach(() => {
  calls = [];
  routes = {};
  useMeta.setState({ modes: undefined } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const call = { url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      for (const [prefix, handler] of Object.entries(routes)) {
        if (url.startsWith(prefix)) return Promise.resolve(handler(call));
      }
      if (url.startsWith('/api/auth/me')) return Promise.resolve(json({ user: useAuth.getState().user }));
      if (url.startsWith('/api/appointments?')) {
        return Promise.resolve(json({ appointments: [], total: 0, page: 1, pageSize: 8, date: null, clinicToday: '2099-01-05', timeZone: 'Asia/Manila' }));
      }
      return Promise.resolve(json({}, 404));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function Where() {
  const loc = useLocation();
  return <span data-testid="where">{`${loc.pathname}${loc.search}`}</span>;
}
function renderAs(path: string, user: Partial<AuthUser>) {
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: 'x@y.z', fullName: 'Test User', phone: null, status: 'active', facilityCode: null, lastLoginAt: null, role: 'healthworker', ...user } as AuthUser,
    portal: user.role === 'admin' ? 'admin' : 'healthworker',
    patientId: null,
  });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}
const SECRETARY = { subrole: 'secretary' } as const;
const DOCTOR = { subrole: 'doctor', professionalTitle: 'nurse' } as const;
const nav = () => screen.getByRole('navigation', { name: 'Main Navigation' });
const navLabels = () => within(nav()).getAllByRole('link').map((a) => a.textContent?.trim());
const where = () => screen.getByTestId('where').textContent;

describe('portal navigation', () => {
  it('the Secretary portal names itself and has no clinical entries', async () => {
    routes['/api/dashboard/summary'] = () => json(FRONT_DESK);
    renderAs('/dashboard', SECRETARY);
    await screen.findByRole('heading', { name: 'Pending Appointment Requests' });
    expect(within(nav()).getByText('Secretary portal')).toBeInTheDocument();
    expect(screen.getByText('Secretary', { selector: '.chip' })).toBeInTheDocument();
    const labels = navLabels();
    for (const clinical of ['Patient Reports', 'Screening Sessions', 'My Activity', 'Confirmed Appointments', 'Activity Logs']) {
      expect(labels, clinical).not.toContain(clinical);
    }
  });

  it('the Doctor / Specialist portal names itself, keeps the professional title separate, and has no registration or booking', async () => {
    routes['/api/dashboard/summary'] = () => json(CLINICAL);
    renderAs('/dashboard', DOCTOR);
    await screen.findByRole('heading', { name: "Today's Confirmed Patients" });
    expect(within(nav()).getByText('Doctor / Specialist portal')).toBeInTheDocument();
    const chip = screen.getByText('Doctor / Specialist', { selector: '.chip' });
    expect(chip).toHaveAttribute('title', 'Doctor / Specialist · Nurse');
    expect(navLabels()).not.toContain('Register Patient');
    expect(navLabels()).not.toContain('Book Appointment');
  });

  it('Admin keeps the combined clinic sidebar', async () => {
    routes['/api/dashboard/stats'] = () => json({ clinical: true, totalPatients: 1, ageDistribution: [], monthly: {}, trends: { patients: { current: 0, previous: 0 } } });
    renderAs('/dashboard', { role: 'admin' });
    await screen.findByRole('navigation', { name: 'Main Navigation' });
    expect(navLabels()).toEqual(['Dashboard', 'Patients', 'Patient Reports', 'Appointments', 'Activity Logs', 'Settings']);
    expect(within(nav()).getByText('Clinic')).toBeInTheDocument();
  });

  it('marks exactly one entry as the current page, the most specific one', () => {
    const items = clinicNavFor('healthworker', 'secretary');
    expect(activeNavItem(items, '/patients/new')).toBe('/patients/new');
    expect(activeNavItem(items, '/patients/00000000-0000-4000-8000-000000000001')).toBe('/patients');
    expect(activeNavItem(items, '/appointments/book')).toBe('/appointments/book');
    expect(activeNavItem(items, '/appointments')).toBe('/appointments');
    expect(activeNavItem(clinicNavFor('healthworker', 'doctor'), '/screenings/12')).toBe('/screenings');
  });

  it('the current page is announced in the sidebar', async () => {
    routes['/api/dashboard/summary'] = () => json(FRONT_DESK);
    renderAs('/patients/new', SECRETARY);
    await screen.findByRole('navigation', { name: 'Main Navigation' });
    const current = within(nav()).getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page');
    expect(current.map((a) => a.textContent?.trim())).toEqual(['Register Patient']);
  });

  it.each([
    ['secretary', '/screenings'],
    ['secretary', '/screenings/12'],
    ['secretary', '/reports'],
    ['secretary', '/my-activity'],
    ['doctor', '/appointments/book'],
    ['doctor', '/patients/new'],
  ] as const)('%s opening %s directly lands on the dashboard', async (subrole, path) => {
    routes['/api/dashboard/summary'] = () => json(subrole === 'secretary' ? FRONT_DESK : CLINICAL);
    renderAs(path, { subrole });
    await waitFor(() => expect(where()).toBe('/dashboard'));
  });

  it('route rules: booking is front desk, the session list is clinical, Admin keeps both', () => {
    expect(canAccessRoute('healthworker', '/appointments/book', 'secretary')).toBe(true);
    expect(canAccessRoute('healthworker', '/appointments/book', 'doctor')).toBe(false);
    expect(canAccessRoute('healthworker', '/screenings', 'doctor')).toBe(true);
    expect(canAccessRoute('healthworker', '/screenings', 'secretary')).toBe(false);
    expect(canAccessRoute('admin', '/appointments/book')).toBe(true);
    expect(canAccessRoute('admin', '/screenings')).toBe(true);
  });
});

describe('Secretary dashboard', () => {
  it('shows the request queue, today, upcoming and recent registrations; requests no clinical endpoint', async () => {
    routes['/api/dashboard/summary'] = () => json(FRONT_DESK);
    renderAs('/dashboard', SECRETARY);
    const queue = (await screen.findByRole('heading', { name: 'Pending Appointment Requests' })).closest('section')!;
    expect(within(queue).getByText('Pia Synthetic')).toBeInTheDocument();
    expect(within(queue).getByRole('button', { name: 'Confirm appointment for Pia Synthetic' })).toBeInTheDocument();
    expect(within(queue).getByRole('button', { name: 'Decline appointment for Pia Synthetic' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: "Today's appointments" })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Upcoming confirmed' })).toBeInTheDocument();
    expect(screen.getByText('Nina Newcomer')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Start screening/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/simulated mode/)).not.toBeInTheDocument();
    const clinicalCalls = calls.filter((c) => /\/api\/(screenings|dashboard\/stats|reports|camera|audit-logs\/mine)/.test(c.url));
    expect(clinicalCalls).toEqual([]);
  });

  it('Confirm sends the change and refreshes the queue', async () => {
    let confirmed = false;
    routes['/api/dashboard/summary'] = () =>
      json(confirmed ? { ...FRONT_DESK, frontDesk: { ...FRONT_DESK.frontDesk!, pendingRequests: [] } } : FRONT_DESK);
    routes['/api/appointments/1'] = () => {
      confirmed = true;
      return json({ appointment: appt(1, 'Pia Synthetic', 'confirmed') });
    };
    renderAs('/dashboard', SECRETARY);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appointment for Pia Synthetic' }));
    expect(await screen.findByText("Pia Synthetic's appointment is confirmed.")).toBeInTheDocument();
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ url: '/api/appointments/1', body: { status: 'confirmed' } });
    expect(await screen.findByText('No pending requests')).toBeInTheDocument();
  });

  it('Decline asks first, then sends the change', async () => {
    routes['/api/dashboard/summary'] = () => json(FRONT_DESK);
    routes['/api/appointments/1'] = () => json({ appointment: appt(1, 'Pia Synthetic', 'declined') });
    renderAs('/dashboard', SECRETARY);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline appointment for Pia Synthetic' }));
    const dialog = await screen.findByRole('dialog');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Decline appointment' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ body: { status: 'declined' } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it("shows the server's refusal (expired request) and keeps the queue", async () => {
    routes['/api/dashboard/summary'] = () => json(FRONT_DESK);
    routes['/api/appointments/1'] = () => json({ error: { code: 'APPOINTMENT_EXPIRED', message: 'This appointment time has already passed' } }, 409);
    renderAs('/dashboard', SECRETARY);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appointment for Pia Synthetic' }));
    expect(await screen.findByText('This appointment time has already passed')).toBeInTheDocument();
    expect(screen.getByText('Pia Synthetic', { selector: '.t1' })).toBeInTheDocument();
  });

  it('loading, empty and error states', async () => {
    let fail = true;
    routes['/api/dashboard/summary'] = () =>
      fail
        ? json({ error: { code: 'INTERNAL', message: 'Dashboard unavailable' } }, 500)
        : json({ ...FRONT_DESK, frontDesk: { counts: { today: 0, pendingRequests: 0, confirmedUpcoming: 0, registeredThisWeek: 0 }, pendingRequests: [], today: [], upcomingConfirmed: [], recentPatients: [] } });
    renderAs('/dashboard', SECRETARY);
    expect(screen.getByText('Loading requests…')).toBeInTheDocument();
    expect(await screen.findByText('Dashboard unavailable')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No pending requests')).toBeInTheDocument();
    expect(screen.getByText('No appointments today')).toBeInTheDocument();
    expect(screen.getByText('No patients registered yet')).toBeInTheDocument();
    expect(screen.queryByText('Dashboard unavailable')).not.toBeInTheDocument();
  });
});

describe('Doctor / Specialist dashboard', () => {
  it("leads with today's Confirmed patients and the way into the screening workflow", async () => {
    routes['/api/dashboard/summary'] = () => json(CLINICAL);
    renderAs('/dashboard', DOCTOR);
    const today = (await screen.findByRole('heading', { name: "Today's Confirmed Patients" })).closest('section')!;
    const start = within(today).getByRole('link', { name: 'Start screening for Cora Synthetic' });
    expect(start).toHaveAttribute('href', '/screenings/new?patientId=00000000-0000-4000-8000-000000000002&appointmentId=2');
    expect(within(today).getByRole('link', { name: 'Open screening for Dino Synthetic' })).toHaveAttribute('href', '/screenings/77');
    expect(within(today).queryByRole('link', { name: 'Start screening for Dino Synthetic' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Resume session for Dino Synthetic' })).toHaveAttribute('href', '/screenings/77');
    expect(screen.queryByRole('heading', { name: 'Pending Appointment Requests' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Confirm appointment|Decline appointment/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/accuracy|sensitivity|specificity/i)).not.toBeInTheDocument();
  });

  it('labels simulated AI mode and never calls it validated', async () => {
    routes['/api/dashboard/summary'] = () => json(CLINICAL);
    routes['/api/meta'] = () => json({ modes: { hardware: 'mock', inference: 'mock', printer: 'mock' } });
    renderAs('/dashboard', DOCTOR);
    await screen.findByRole('heading', { name: "Today's Confirmed Patients" });
    expect(await screen.findByText('simulated mode')).toBeInTheDocument();
    expect(screen.getByText(/are not validated findings/)).toBeInTheDocument();
  });

  it('empty state when nobody is confirmed for today', async () => {
    routes['/api/dashboard/summary'] = () =>
      json({ ...CLINICAL, clinical: { counts: { todayConfirmed: 0, awaitingScreening: 0, sessionsOpen: 0, awaitingReview: 0, finishedToday: 0 }, todayConfirmed: [], openSessions: [] } });
    renderAs('/dashboard', DOCTOR);
    expect(await screen.findByText('No confirmed patients today')).toBeInTheDocument();
    expect(screen.getByText('No sessions in progress')).toBeInTheDocument();
  });
});

describe('appointment pages by portal', () => {
  it('Book Appointment opens the booking dialog for the Secretary; closing returns to the list', async () => {
    renderAs('/appointments/book', SECRETARY);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Book appointment' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[0]);
    await waitFor(() => expect(where()).toBe('/appointments'));
  });

  it('the Secretary has a Pending requests filter', async () => {
    renderAs('/appointments', SECRETARY);
    fireEvent.click(await screen.findByRole('button', { name: 'Pending requests' }));
    await waitFor(() => expect(calls.some((c) => c.url.startsWith('/api/appointments?') && c.url.includes('status=pending') && !c.url.includes('date='))).toBe(true));
    expect(screen.getByLabelText('Status')).toBeInTheDocument();
  });

  it('the Doctor sees Confirmed Appointments without status choices', async () => {
    renderAs('/appointments', DOCTOR);
    expect(await screen.findByRole('heading', { level: 1, name: 'Confirmed Appointments' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pending requests' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Book Appointment' })).not.toBeInTheDocument();
  });

  it('Screening Sessions opens on sessions in progress', async () => {
    routes['/api/screenings?'] = () => json({ screenings: [], total: 0, page: 1, pageSize: 8, counts: { all: 3, released: 1, pending: 2, open: 0, review: 2 } });
    renderAs('/screenings', DOCTOR);
    expect(await screen.findByText('No sessions in progress')).toBeInTheDocument();
    expect(calls.some((c) => c.url.startsWith('/api/screenings?') && c.url.includes('status=open'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Awaiting review/ }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('status=review'))).toBe(true));
  });
});

describe('notifications', () => {
  it('the Secretary gets pending appointment requests and no screening sessions', async () => {
    routes['/api/dashboard/summary'] = () => json(FRONT_DESK);
    routes['/api/appointments?status=pending'] = () =>
      json({ appointments: [appt(1, 'Pia Synthetic', 'pending')], total: 1, page: 1, pageSize: 5, clinicToday: '2099-01-05', timeZone: 'Asia/Manila' });
    renderAs('/dashboard', SECRETARY);
    await waitFor(() => expect(calls.some((c) => c.url.startsWith('/api/appointments?status=pending&when=upcoming'))).toBe(true));
    expect(calls.some((c) => c.url.startsWith('/api/dashboard/stats'))).toBe(false);
  });

  it('the Doctor still gets sessions in progress and no request queue', async () => {
    routes['/api/dashboard/summary'] = () => json(CLINICAL);
    routes['/api/dashboard/stats'] = () => json({ clinical: true, totalPatients: 0, ageDistribution: [], monthly: {}, trends: { patients: { current: 0, previous: 0 } }, recentScreenings: [] });
    renderAs('/dashboard', DOCTOR);
    await waitFor(() => expect(calls.some((c) => c.url.startsWith('/api/dashboard/stats'))).toBe(true));
    expect(calls.some((c) => c.url.startsWith('/api/appointments?status=pending&when=upcoming'))).toBe(false);
  });
});
