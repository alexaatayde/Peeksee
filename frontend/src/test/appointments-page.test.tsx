import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Appointments } from '../pages/Appointments';
import { useAuth } from '../stores/auth';
import { canAccessRoute } from '../lib/access';
import type { AppointmentRow, AppointmentStatus } from '../lib/types';
import { useMeta } from '../stores/meta';

/**
 * Appointments UX cleanup: Today / date / status filters (server-side, with
 * Today resolved by the server in CLINIC_TIMEZONE), labelled actions per
 * status, confirmation before Decline/Cancel, no optimistic updates, and the
 * walk-in navigation (find vs register).
 */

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

/** The server's clinic day — deliberately not the test machine's date. */
const CLINIC_TODAY = '2030-01-15';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function row(id: number, name: string, status: AppointmentStatus): AppointmentRow {
  // 08:30–09:30 Manila (UTC+8) on the clinic day.
  return {
    id,
    patientId: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    patientCode: `PK01-P000${id}`,
    patientName: name,
    scheduledAt: '2030-01-15T00:30:00.000Z',
    endsAt: '2030-01-15T01:30:00.000Z',
    status,
    notes: null,
    healthWorker: null,
    createdAt: '2026-01-01 00:00:00',
    updatedAt: '2026-01-01 00:00:00',
  };
}

type Patch = (id: number, status: AppointmentStatus) => Promise<Response>;

let rows: AppointmentRow[];
let total: number | null;
let onPatch: Patch;
let fetchMock: ReturnType<typeof vi.fn>;

const listCalls = () =>
  fetchMock.mock.calls
    .filter(([url, init]) => String(url).startsWith('/api/appointments?') && !(init as RequestInit | undefined)?.method)
    .map(([url]) => new URL(String(url), 'http://x').searchParams);
const lastList = () => listCalls().at(-1)!;
const patchCalls = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');

const applyPatch: Patch = (id, status) => {
  rows = rows.map((r) => (r.id === id ? { ...r, status } : r));
  return Promise.resolve(json({ appointment: rows.find((r) => r.id === id) }));
};

beforeEach(() => {
  live.handlers = [];
    // Every action on this page (front desk + clinical): an Admin. Role-specific
    // views are covered in clinic-roles.test.tsx (P3).
    useAuth.setState({ status: 'signedIn', user: { id: 1, email: 'admin@x', fullName: 'Admin', role: 'admin', status: 'active' } as never });
  useMeta.setState({ clinicTimeZone: 'Asia/Manila' });
  rows = [row(1, 'Ada Pending', 'pending')];
  total = null;
  onPatch = applyPatch;
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PATCH') {
      const id = Number(url.split('/').pop());
      return onPatch(id, (JSON.parse(String(init.body)) as { status: AppointmentStatus }).status);
    }
    const qs = new URL(url, 'http://x').searchParams;
    const date = qs.get('date');
    return Promise.resolve(
      json({
        appointments: rows,
        total: total ?? rows.length,
        page: Number(qs.get('page')),
        pageSize: Number(qs.get('pageSize')),
        date: date === 'today' ? CLINIC_TODAY : date,
        clinicToday: CLINIC_TODAY,
        timeZone: 'Asia/Manila',
      }),
    );
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderPage(path = '/appointments') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/appointments" element={<Appointments />} />
        <Route path="/patients" element={<p>Patient list page</p>} />
        <Route path="/patients/new" element={<p>Register patient page</p>} />
        <Route path="/patients/:id" element={<p>Patient record page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const table = () => within(screen.getByRole('table'));

describe('Appointments filters', () => {
  it('opens on Today, asking the server for its clinic day (never the browser date)', async () => {
    renderPage();
    expect(await screen.findByText('Ada Pending')).toBeInTheDocument();
    expect(listCalls()[0].get('date')).toBe('today');
    // The label and date picker come from the server's clinicToday.
    expect(screen.getByRole('heading', { name: 'Today · Tuesday, January 15, 2030' })).toBeInTheDocument();
    expect(screen.getByLabelText('Date')).toHaveValue(CLINIC_TODAY);
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('before the server answers, Today is the CLINIC_TIMEZONE date, not the browser one', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 12:00 UTC on Jan 15 is already Jan 16 at UTC+14.
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));
    useMeta.setState({ clinicTimeZone: 'Pacific/Kiritimati' });
    fetchMock.mockImplementation(() => new Promise(() => undefined)); // never answers
    renderPage();
    expect(screen.getByLabelText('Date')).toHaveValue('2030-01-16');
    expect(screen.getByRole('heading', { name: 'Today · Wednesday, January 16, 2030' })).toBeInTheDocument();
  });

  it('filters by status on the server and goes back to page 1', async () => {
    renderPage('/appointments?page=2');
    await screen.findByText('Ada Pending');
    for (const [value, label] of [
      ['pending', 'Pending'],
      ['confirmed', 'Confirmed'],
      ['completed', 'Completed'],
      ['declined', 'Declined'],
      ['cancelled', 'Cancelled'],
    ]) {
      expect(within(screen.getByLabelText('Status')).getByRole('option', { name: label })).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Status'), { target: { value } });
      await waitFor(() => expect(lastList().get('status')).toBe(value));
      expect(lastList().get('date')).toBe('today');
      expect(lastList().get('page')).toBe('1');
    }
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: '' } });
    await waitFor(() => expect(lastList().has('status')).toBe(false));
  });

  it('picks another day, and All appointments drops the day filter', async () => {
    renderPage();
    await screen.findByText('Ada Pending');
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2030-01-20' } });
    await waitFor(() => expect(lastList().get('date')).toBe('2030-01-20'));
    expect(await screen.findByRole('heading', { name: 'Sunday, January 20, 2030' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: 'All appointments' }));
    await waitFor(() => expect(lastList().has('date')).toBe(false));
    expect(screen.getByRole('heading', { name: 'All appointments' })).toBeInTheDocument();
    expect(screen.getByLabelText('Date')).toHaveValue('');

    // Picking the clinic's today again is the Today view.
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: CLINIC_TODAY } });
    await waitFor(() => expect(lastList().get('date')).toBe('today'));
  });

  it('searches and pages on the server, keeping the filters', async () => {
    rows = Array.from({ length: 8 }, (_, i) => row(i + 1, `Patient ${i + 1}`, 'pending'));
    total = 20;
    renderPage('/appointments?status=pending');
    await screen.findByText('Patient 1');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(lastList().get('page')).toBe('2'));
    expect(lastList().get('status')).toBe('pending');

    fireEvent.change(screen.getByPlaceholderText('Search by patient name or Patient ID'), { target: { value: '  Ada  ' } });
    await waitFor(() => expect(lastList().get('q')).toBe('Ada'));
    expect(lastList().get('page')).toBe('1');
    expect(lastList().get('status')).toBe('pending');
    expect(lastList().get('date')).toBe('today');
  });

  it('Clear filters goes back to Today with no status or search', async () => {
    rows = [];
    renderPage('/appointments?day=all&status=declined&q=Ann');
    expect(await screen.findByText('No appointments match these filters')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Search by patient name or Patient ID')).toHaveValue('Ann');
    // Toolbar button and the empty-state shortcut both clear.
    expect(screen.getAllByRole('button', { name: 'Clear filters' })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
    await waitFor(() => expect(lastList().get('date')).toBe('today'));
    expect(lastList().has('status')).toBe(false);
    expect(lastList().has('q')).toBe(false);
    expect(screen.getByPlaceholderText('Search by patient name or Patient ID')).toHaveValue('');
    expect(screen.getByLabelText('Status')).toHaveValue('');
    expect(await screen.findByText('No appointments today')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('a live update reloads with the current filters', async () => {
    renderPage('/appointments?day=2030-01-20&status=pending');
    await screen.findByText('Ada Pending');
    const before = listCalls().length;
    rows = [...rows, row(2, 'Ben Newbooking', 'pending')];
    act(() => live.handlers.forEach((h) => h({ appointmentId: 2, status: 'pending', action: 'booked' })));
    expect(await screen.findByText('Ben Newbooking')).toBeInTheDocument();
    expect(listCalls().length).toBeGreaterThan(before);
    expect(lastList().get('date')).toBe('2030-01-20');
    expect(lastList().get('status')).toBe('pending');
  });

  it('shows a load error with Retry instead of an empty queue', async () => {
    fetchMock.mockImplementationOnce(() => Promise.resolve(json({ error: { code: 'X', message: 'Database unavailable' } }, 500)));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Database unavailable');
    expect(screen.queryByText('No appointments today')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Ada Pending')).toBeInTheDocument();
  });
});

describe('Appointment actions', () => {
  it('offers only the actions each status allows, as labelled buttons', async () => {
    rows = [
      row(1, 'Ada Pending', 'pending'),
      row(2, 'Bo Confirmed', 'confirmed'),
      row(3, 'Cy Completed', 'completed'),
      row(4, 'Di Declined', 'declined'),
      row(5, 'Ed Cancelled', 'cancelled'),
      row(6, 'Fe NoShow', 'no_show'),
    ];
    renderPage();
    await screen.findByText('Ada Pending');
    const actionsOf = (name: string) =>
      within(screen.getByText(name).closest('tr')!)
        .getAllByRole('button')
        .map((b) => b.textContent);
    expect(actionsOf('Ada Pending')).toEqual(['Confirm', 'Decline', 'Reschedule']);
    // P7: No-Show sits between them (disabled until the 2030 visit has ended).
    expect(actionsOf('Bo Confirmed')).toEqual(['Mark Completed', 'Mark as No-Show', 'Cancel', 'Reschedule']);
    expect(screen.getByRole('button', { name: 'Mark as No-Show appointment for Bo Confirmed' })).toBeDisabled();
    for (const done of ['Cy Completed', 'Di Declined', 'Ed Cancelled']) {
      expect(within(screen.getByText(done).closest('tr')!).queryAllByRole('button')).toHaveLength(0);
    }
    // P8: a No-Show offers only the Admin / SuperAdmin correction (this page is signed in as Admin).
    expect(actionsOf('Fe NoShow')).toEqual(['Correct No-Show']);
    expect(screen.getByRole('button', { name: 'Confirm appointment for Ada Pending' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark Completed appointment for Bo Confirmed' })).toBeInTheDocument();
    // Every row can still open the patient record.
    expect(screen.getByRole('link', { name: 'Open record for Cy Completed' })).toHaveAttribute(
      'href',
      `/patients/${rows[2].patientId}`,
    );
  });

  it('Confirm and Mark Completed apply straight away, after the server accepts', async () => {
    rows = [row(1, 'Ada Pending', 'pending'), row(2, 'Bo Confirmed', 'confirmed')];
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appointment for Ada Pending' }));
    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mark Completed appointment for Bo Confirmed' }));
    await waitFor(() => expect(patchCalls()).toHaveLength(2));
    expect(patchCalls().map(([url, init]) => [url, JSON.parse(String((init as RequestInit).body))])).toEqual([
      ['/api/appointments/1', { status: 'confirmed' }],
      ['/api/appointments/2', { status: 'completed' }],
    ]);
    await waitFor(() => expect(table().getByText('Completed')).toBeInTheDocument());
  });

  it('Decline asks first, names the patient and time, and Keep appointment changes nothing', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Decline appointment for Ada Pending' }));
    const dialog = screen.getByRole('dialog', { name: 'Decline this appointment?' });
    expect(dialog).toHaveTextContent('Ada Pending (PK01-P0001)');
    expect(dialog).toHaveTextContent('Tue, Jan 15, 2030, 8:30AM - 9:30AM'); // clinic time
    expect(patchCalls()).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep appointment' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(patchCalls()).toHaveLength(0);
    expect(table().getByText('Pending')).toBeInTheDocument();
  });

  it('Decline updates the row only after the server confirms', async () => {
    let release!: () => void;
    onPatch = (id, status) =>
      new Promise((resolve) => {
        release = () => resolve(applyPatch(id, status));
      });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Decline appointment for Ada Pending' }));
    fireEvent.click(screen.getByRole('button', { name: 'Decline appointment' }));
    await waitFor(() => expect(patchCalls()).toHaveLength(1));
    expect(JSON.parse(String((patchCalls()[0][1] as RequestInit).body))).toEqual({ status: 'declined' });
    // Waiting on the server: no optimistic change, buttons locked.
    expect(screen.getByRole('button', { name: 'Declining…' })).toBeDisabled();
    expect(table().getByText('Pending')).toBeInTheDocument();

    await act(async () => release());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(table().getByText('Declined')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Decline appointment for Ada Pending' })).not.toBeInTheDocument();
  });

  it('Cancel asks first and sends cancelled', async () => {
    rows = [row(2, 'Bo Confirmed', 'confirmed')];
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel appointment for Bo Confirmed' }));
    const dialog = screen.getByRole('dialog', { name: 'Cancel this appointment?' });
    expect(dialog).toHaveTextContent('Bo Confirmed (PK01-P0002)');
    expect(dialog).toHaveTextContent('Tue, Jan 15, 2030, 8:30AM - 9:30AM');
    expect(patchCalls()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel appointment' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(JSON.parse(String((patchCalls()[0][1] as RequestInit).body))).toEqual({ status: 'cancelled' });
    expect(table().getByText('Cancelled')).toBeInTheDocument();
  });

  it('a refused Decline keeps the dialog open with the server message and the row unchanged', async () => {
    onPatch = () =>
      Promise.resolve(json({ error: { code: 'CONFLICT', message: 'A confirmed appointment cannot be marked declined.' } }, 409));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Decline appointment for Ada Pending' }));
    const before = listCalls().length;
    fireEvent.click(screen.getByRole('button', { name: 'Decline appointment' }));
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A confirmed appointment cannot be marked declined.');
    expect(table().getByText('Pending')).toBeInTheDocument();
    // Reloads to show whatever the current state is.
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep appointment' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a refused Confirm shows the error on the page and leaves the status', async () => {
    onPatch = () => Promise.resolve(json({ error: { code: 'CONFLICT', message: 'A cancelled appointment cannot be marked confirmed.' } }, 409));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm appointment for Ada Pending' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A cancelled appointment cannot be marked confirmed.');
    expect(table().getByText('Pending')).toBeInTheDocument();
  });
});

describe('Walk-in navigation', () => {
  it('offers Find Existing Patient and Register New Patient instead of Add walk-in', async () => {
    renderPage();
    await screen.findByText('Ada Pending');
    expect(screen.queryByText(/add walk-in/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Find Existing Patient' })).toHaveAttribute('href', '/patients');
    expect(screen.getByRole('link', { name: 'Register New Patient' })).toHaveAttribute('href', '/patients/new');
    fireEvent.click(screen.getByRole('link', { name: 'Find Existing Patient' }));
    expect(await screen.findByText('Patient list page')).toBeInTheDocument();
  });

  it('Register New Patient opens registration', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('link', { name: 'Register New Patient' }));
    expect(await screen.findByText('Register patient page')).toBeInTheDocument();
  });
});

describe('Appointments access', () => {
  it('is open to every clinic operator role', () => {
    for (const role of ['admin', 'healthworker', 'superadmin'] as const) {
      expect(canAccessRoute(role, '/appointments')).toBe(true);
    }
  });
});
