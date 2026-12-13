import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import { canAccessRoute } from '../lib/access';
import { capabilitiesOf } from '../lib/capabilities';
import type { AppointmentRow } from '../lib/types';
import { useAuth, type AuthUser } from '../stores/auth';

/** P3: the frontend's capability checks (UI only; the server decides). */

// Vitest runs from frontend/ (jsdom: import.meta.url is not a file URL).
const matrix = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), '../backend/test/fixtures/capability-matrix.json'), 'utf8'),
) as Record<string, string[]>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ROWS: AppointmentRow[] = (['pending', 'confirmed'] as const).map((status, i) => ({
  id: i + 1,
  patientId: `00000000-0000-4000-8000-00000000000${i + 1}` as AppointmentRow['patientId'],
  patientCode: `PK01-P000${i + 1}`,
  patientName: `${status === 'pending' ? 'Pia' : 'Cora'} Synthetic`,
  scheduledAt: '2099-01-05T02:00:00.000Z',
  endsAt: '2099-01-05T03:00:00.000Z',
  status,
  notes: null,
  healthWorker: null,
  createdAt: '2026-12-01 00:00:00',
  updatedAt: '2026-12-01 00:00:00',
}));

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/appointments?')) return Promise.resolve(json({ appointments: ROWS, total: ROWS.length, page: 1, pageSize: 20, date: null, clinicToday: '2026-12-14', timeZone: 'Asia/Manila' }));
      if (url.startsWith('/api/auth/me')) return Promise.resolve(json({ user: useAuth.getState().user }));
      return Promise.resolve(json({}, 404));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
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

describe('capability mirror', () => {
  it('matches the approved matrix the backend is pinned to', () => {
    const subjects: Record<string, { role: string; subrole?: string | null }> = {
      superadmin: { role: 'superadmin' },
      admin: { role: 'admin' },
      secretary: { role: 'healthworker', subrole: 'secretary' },
      doctor: { role: 'healthworker', subrole: 'doctor' },
      unassignedHealthWorker: { role: 'healthworker', subrole: null },
      patient: { role: 'patient' },
    };
    for (const [name, subject] of Object.entries(subjects)) {
      expect([...capabilitiesOf(subject)].sort(), name).toEqual([...matrix[name]].sort());
    }
  });

  it('clinic routes by clinic role', () => {
    const sec = (p: string) => canAccessRoute('healthworker', p, 'secretary');
    const doc = (p: string) => canAccessRoute('healthworker', p, 'doctor');
    expect(['/dashboard', '/patients', '/patients/new', '/patients/abc', '/appointments', '/settings'].every(sec)).toBe(true);
    expect(['/reports', '/screenings/new', '/screenings/12', '/my-activity', '/activity-logs', '/users'].some(sec)).toBe(false);
    expect(['/dashboard', '/patients', '/patients/abc', '/appointments', '/reports', '/screenings/new', '/screenings/12', '/my-activity'].every(doc)).toBe(true);
    expect(doc('/patients/new')).toBe(false);
    expect(canAccessRoute('healthworker', '/patients', null)).toBe(false);
  });
});

describe('clinic shell by role', () => {
  const navLabels = () =>
    within(screen.getByRole('navigation', { name: 'Main Navigation' }))
      .getAllByRole('link')
      .map((a) => a.textContent?.trim());

  it('Secretary: front-desk pages only; a clinical URL sends them home', async () => {
    renderAs('/appointments', { subrole: 'secretary' });
    await screen.findByRole('navigation', { name: 'Main Navigation' });
    // P4: the Secretary portal's own sidebar, in order.
    expect(navLabels()).toEqual(['Dashboard', 'Register Patient', 'Book Appointment', 'Appointments', 'Patient Directory', 'Settings']);
  });

  it.each(['/reports', '/screenings/new', '/my-activity'])('Secretary opening %s directly lands on the dashboard', async (path) => {
    renderAs(path, { subrole: 'secretary' });
    expect(await screen.findByTestId('where')).toHaveTextContent('/dashboard');
  });

  it('Doctor: clinical pages, no patient registration', async () => {
    renderAs('/patients/new', { subrole: 'doctor' });
    expect(await screen.findByTestId('where')).toHaveTextContent('/dashboard');
    // P4: the Doctor / Specialist portal's own sidebar, in order.
    expect(navLabels()).toEqual([
      'Dashboard',
      'Confirmed Appointments',
      'Screening Sessions',
      'Patients',
      'Patient Reports',
      'My Activity',
      'Settings',
    ]);
  });
});

describe('Appointments page actions by role', () => {
  it('Secretary: book, register, confirm/decline, cancel, reschedule — no screening or completion', async () => {
    renderAs('/appointments', { subrole: 'secretary' });
    await screen.findByText('Pia Synthetic');
    expect(screen.getByRole('button', { name: 'Book Appointment' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Register New Patient/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm appointment for Pia Synthetic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline appointment for Pia Synthetic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel appointment for Cora Synthetic' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reschedule appointment for Cora Synthetic' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Mark Completed/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Start screening/ })).not.toBeInTheDocument();
  });

  it('Doctor: start the screening and complete the visit — no booking, confirming, cancelling or rescheduling', async () => {
    renderAs('/appointments', { subrole: 'doctor' });
    await screen.findByText('Cora Synthetic');
    expect(screen.getByRole('link', { name: "Start screening for Cora Synthetic's appointment" })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark Completed appointment for Cora Synthetic' })).toBeInTheDocument();
    for (const name of [/Book Appointment/, /Confirm appointment/, /Decline appointment/, /Cancel appointment/, /Reschedule appointment/]) {
      expect(screen.queryByRole('button', { name }), String(name)).not.toBeInTheDocument();
    }
    expect(screen.queryByRole('link', { name: /Register New Patient/ })).not.toBeInTheDocument();
  });
});
