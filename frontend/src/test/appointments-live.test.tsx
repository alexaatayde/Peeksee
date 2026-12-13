import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Appointments } from '../pages/Appointments';
import { useAuth } from '../stores/auth';
import type { AppointmentRow } from '../lib/types';

const live = vi.hoisted(() => ({ handlers: [] as ((u: unknown) => void)[] }));
vi.mock('../lib/liveUpdates', () => ({
  subscribePatientUpdates: () => () => undefined,
  subscribeAppointmentUpdates: (h: (u: unknown) => void) => {
    live.handlers.push(h);
    return () => {
      live.handlers = live.handlers.filter((x) => x !== h);
    };
  },
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function row(id: number, name: string, status: AppointmentRow['status']): AppointmentRow {
  const start = new Date(Date.now() + 86400_000);
  start.setHours(10, 0, 0, 0);
  return {
    id,
    patientId: `00000000-0000-4000-8000-00000000000${id}`,
    patientCode: `PK01-P000${id}`,
    patientName: name,
    scheduledAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 3600_000).toISOString(),
    status,
    notes: null,
    healthWorker: null,
    createdAt: '2026-01-01 00:00:00',
    updatedAt: '2026-01-01 00:00:00',
  };
}

describe('staff Appointments page', () => {
  let rows: AppointmentRow[];
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Every action on this page (front desk + clinical): an Admin. Role-specific
    // views are covered in clinic-roles.test.tsx (P3).
    useAuth.setState({ status: 'signedIn', user: { id: 1, email: 'admin@x', fullName: 'Admin', role: 'admin', status: 'active' } as never });
    live.handlers = [];
    rows = [row(1, 'Ada Booker', 'pending')];
    fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        const id = Number(url.split('/').pop());
        const status = (JSON.parse(String(init.body)) as { status: AppointmentRow['status'] }).status;
        rows = rows.map((r) => (r.id === id ? { ...r, status } : r));
        return Promise.resolve(json({ appointment: rows.find((r) => r.id === id) }));
      }
      return Promise.resolve(json({ appointments: rows, total: rows.length, page: 1, pageSize: 8 }));
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const renderPage = () =>
    render(
      <MemoryRouter>
        <Appointments />
      </MemoryRouter>,
    );

  it('shows a new patient booking as soon as the live update arrives, without a reload', async () => {
    renderPage();
    expect(await screen.findByText('Ada Booker')).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('Pending')).toBeInTheDocument();

    rows = [...rows, row(2, 'Ben Newbooking', 'pending')];
    live.handlers.forEach((h) => h({ appointmentId: 2, status: 'pending', action: 'booked' }));
    expect(await screen.findByText('Ben Newbooking')).toBeInTheDocument();
  });

  it('confirms a pending booking through the API', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appointment for Ada Booker' }));
    await waitFor(() => expect(within(screen.getByRole('table')).getByText('Confirmed')).toBeInTheDocument());
    const patchCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')!;
    expect(patchCall[0]).toBe('/api/appointments/1');
    expect(JSON.parse(String((patchCall[1] as RequestInit).body))).toEqual({ status: 'confirmed' });
  });

  it('shows a load error instead of an empty schedule', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ error: { code: 'X', message: 'Database unavailable' } }, 500)));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Database unavailable');
  });
});
