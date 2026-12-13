import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { Appointments } from '../pages/Appointments';
import type { AppointmentRow, AppointmentStatus } from '../lib/types';
import type { Slot } from '../lib/patientTypes';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/**
 * Staff reschedule (audit M7b): Appointments → Reschedule (Pending/Confirmed
 * only) → new date + free slot (current one marked) → review → PATCH
 * /api/appointments/:id { scheduledAt, expectedScheduledAt }. Success only
 * after the server accepts; refusals keep the dialog open.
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

const TODAY = '2030-01-15';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Manila (UTC+8) instant for a clinic day + time. */
const manila = (day: string, h: number, m = 0) =>
  new Date(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`).toISOString();

function slotsFor(day: string): Slot[] {
  const times: [number, number, 'morning' | 'afternoon'][] = [
    [8, 30, 'morning'],
    [10, 0, 'morning'],
    [11, 30, 'morning'],
    [13, 0, 'afternoon'],
    [14, 30, 'afternoon'],
    [16, 0, 'afternoon'],
  ];
  return times.map(([h, m, period]) => {
    const start = manila(day, h, m);
    const held = rows.some((r) => r.scheduledAt === start && (r.status === 'pending' || r.status === 'confirmed'));
    return { start, end: new Date(new Date(start).getTime() + 3600_000).toISOString(), period, available: !held && !taken.includes(start) };
  });
}

function row(id: number, name: string, code: string, scheduledAt: string, status: AppointmentStatus): AppointmentRow {
  return {
    id,
    patientId: `00000000-0000-4000-8000-0000000000${String(id).padStart(2, '0')}`,
    patientCode: code,
    patientName: name,
    scheduledAt,
    endsAt: new Date(new Date(scheduledAt).getTime() + 3600_000).toISOString(),
    status,
    notes: null,
    healthWorker: null,
    createdAt: '',
    updatedAt: '',
  };
}

let rows: AppointmentRow[];
let taken: string[];
let patchImpl: (id: number, body: { scheduledAt: string; expectedScheduledAt: string }) => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;

const calls = (pred: (url: string, init?: RequestInit) => boolean) =>
  fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i as RequestInit | undefined));
const patches = () => calls((_u, i) => i?.method === 'PATCH');
const patchBodies = () => patches().map(([, i]) => JSON.parse(String((i as RequestInit).body)));
const listCalls = () => calls((u, i) => u.startsWith('/api/appointments?') && !i?.method).map(([u]) => new URL(String(u), 'http://x').searchParams);
const slotCalls = () => calls((u) => u.startsWith('/api/appointments/slots')).map(([u]) => new URL(String(u), 'http://x').searchParams.get('date'));

const clinicDay = (iso: string) => new Date(new Date(iso).getTime() + 8 * 3600_000).toISOString().slice(0, 10);

beforeEach(() => {
  live.handlers = [];
  useMeta.setState({ clinicTimeZone: 'Asia/Manila' });
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: 'hw@x', fullName: 'HW', phone: null, role: 'healthworker', subrole: 'secretary', status: 'active', facilityCode: null, lastLoginAt: null },
  });
  rows = [
    row(1, 'Ada Pending', 'PK01-P0001', manila(TODAY, 10), 'pending'),
    row(2, 'Ben Confirmed', 'PK01-P0002', manila(TODAY, 13), 'confirmed'),
    row(3, 'Cy Completed', 'PK01-P0003', manila(TODAY, 8, 30), 'completed'),
    row(4, 'Di Declined', 'PK01-P0004', manila(TODAY, 11, 30), 'declined'),
    row(5, 'Ed Cancelled', 'PK01-P0005', manila(TODAY, 16), 'cancelled'),
  ];
  taken = [];
  patchImpl = (id, body) => {
    const current = rows.find((r) => r.id === id)!;
    const moved = { ...current, scheduledAt: body.scheduledAt, endsAt: new Date(new Date(body.scheduledAt).getTime() + 3600_000).toISOString() };
    rows = rows.map((r) => (r.id === id ? moved : r));
    return Promise.resolve(json({ appointment: moved }));
  };
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const qs = new URL(url, 'http://x').searchParams;
    const m = url.match(/^\/api\/appointments\/(\d+)$/);
    if (m && init?.method === 'PATCH') return patchImpl(Number(m[1]), JSON.parse(String(init.body)));
    if (url.startsWith('/api/appointments/slots')) return Promise.resolve(json({ slots: slotsFor(qs.get('date')!), timeZone: 'Asia/Manila' }));
    if (url.startsWith('/api/appointments?')) {
      const date = qs.get('date');
      const day = date === 'today' ? TODAY : date;
      const status = qs.get('status');
      const visible = rows.filter((r) => (!day || clinicDay(r.scheduledAt) === day) && (!status || r.status === status));
      return Promise.resolve(json({ appointments: visible, total: visible.length, page: 1, pageSize: 8, date: day, clinicToday: TODAY, timeZone: 'Asia/Manila' }));
    }
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.search}</output>;
}

function renderPage(path = '/appointments') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/appointments"
          element={
            <>
              <Appointments />
              <Where />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

async function openFor(name: string, path?: string) {
  renderPage(path);
  fireEvent.click(await screen.findByRole('button', { name: `Reschedule appointment for ${name}` }));
  return screen.getByRole('dialog', { name: 'Reschedule appointment' });
}

const submitBtn = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: /^(Reschedule appointment|Rescheduling…)$/ });

describe('Reschedule appointment', () => {
  it('is offered for Pending and Confirmed only', async () => {
    renderPage();
    await screen.findByText('Ada Pending');
    expect(screen.getByRole('button', { name: 'Reschedule appointment for Ada Pending' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reschedule appointment for Ben Confirmed' })).toBeEnabled();
    for (const name of ['Cy Completed', 'Di Declined', 'Ed Cancelled']) {
      expect(screen.queryByRole('button', { name: `Reschedule appointment for ${name}` })).not.toBeInTheDocument();
    }
  });

  it('shows the current appointment, marks its slot, and needs a different slot', async () => {
    const dialog = await openFor('Ada Pending');
    expect(dialog).toHaveTextContent('Ada Pending');
    expect(dialog).toHaveTextContent('PK01-P0001');
    expect(dialog).toHaveTextContent('Tuesday, January 15, 2030 · 10:00 – 11:00 AM');
    expect(dialog).toHaveTextContent('Pending');
    // Opens on the appointment's own day (clinic time).
    expect(within(dialog).getByLabelText('New appointment date')).toHaveValue(TODAY);
    expect(within(dialog).getByLabelText('New appointment date')).toHaveAttribute('min', TODAY);
    await waitFor(() => expect(slotCalls()).toEqual([TODAY]));

    expect(await within(dialog).findByRole('button', { name: '10:00 – 11:00 AM, current time' })).toBeDisabled();
    // Another active booking's slot is unavailable; a free one is selectable.
    expect(within(dialog).getByRole('button', { name: '1:00 – 2:00 PM, unavailable' })).toBeDisabled();
    expect(submitBtn(dialog)).toBeDisabled();
    expect(dialog).toHaveTextContent('Select a new available time. It must differ from the current one.');

    fireEvent.click(within(dialog).getByRole('button', { name: '2:30 – 3:30 PM' }));
    expect(dialog).toHaveTextContent('From');
    expect(dialog).toHaveTextContent('To');
    expect(dialog).toHaveTextContent('Tuesday, January 15, 2030 · 2:30 – 3:30 PM');
    expect(dialog).toHaveTextContent('The appointment stays Pending.');
    expect(submitBtn(dialog)).toBeEnabled();
  });

  it('saves through PATCH, closes only after success, and keeps the filters', async () => {
    const dialog = await openFor('Ben Confirmed', '/appointments?status=confirmed&q=Ben');
    fireEvent.click(await within(dialog).findByRole('button', { name: '4:00 – 5:00 PM' }));
    const before = listCalls().length;
    fireEvent.click(submitBtn(dialog));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Reschedule appointment' })).not.toBeInTheDocument());

    expect(patches().map(([u]) => String(u))).toEqual(['/api/appointments/2']);
    expect(patchBodies()).toEqual([{ scheduledAt: manila(TODAY, 16), expectedScheduledAt: manila(TODAY, 13) }]);
    expect(screen.getByText('Appointment rescheduled.')).toBeInTheDocument();
    expect(screen.getByText(/moved from Tue, Jan 15, 2030, 1:00PM - 2:00PM to/)).toBeInTheDocument();
    expect(screen.getByText(/4:00 – 5:00 PM · Confirmed\./)).toBeInTheDocument();
    // Same day + filters still match: no "Show" button; list reloaded with the same filters.
    expect(screen.queryByRole('button', { name: /^Show / })).not.toBeInTheDocument();
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    const last = listCalls().at(-1)!;
    expect([last.get('date'), last.get('status'), last.get('q')]).toEqual(['today', 'confirmed', 'Ben']);
    expect(screen.getByTestId('where')).toHaveTextContent('?status=confirmed&q=Ben');
  });

  it('a move outside the current day offers a way to view its new date', async () => {
    const dialog = await openFor('Ada Pending');
    fireEvent.change(within(dialog).getByLabelText('New appointment date'), { target: { value: '2030-01-20' } });
    await waitFor(() => expect(slotCalls().at(-1)).toBe('2030-01-20'));
    fireEvent.click(await within(dialog).findByRole('button', { name: '10:00 – 11:00 AM' }));
    expect(dialog).toHaveTextContent('Sunday, January 20, 2030 · 10:00 – 11:00 AM');
    fireEvent.click(submitBtn(dialog));
    await screen.findByText('Appointment rescheduled.');
    // Left Today's list.
    await waitFor(() => expect(screen.queryByText('Ada Pending', { selector: '.t1' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Show Sunday, January 20, 2030' }));
    expect(screen.getByTestId('where')).toHaveTextContent('?day=2030-01-20');
    expect(await screen.findByText('Ada Pending', { selector: '.t1' })).toBeInTheDocument();
  });

  it('a taken slot keeps the dialog open, clears the choice and refreshes availability', async () => {
    patchImpl = () => {
      taken.push(manila(TODAY, 14, 30));
      return Promise.resolve(json({ error: { code: 'SLOT_TAKEN', message: 'That time was just taken. Please pick another time.' } }, 409));
    };
    const dialog = await openFor('Ada Pending');
    fireEvent.click(await within(dialog).findByRole('button', { name: '2:30 – 3:30 PM' }));
    const slotLoads = slotCalls().length;
    fireEvent.click(submitBtn(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That time was just taken.');
    await waitFor(() => expect(slotCalls().length).toBe(slotLoads + 1));
    expect(await within(dialog).findByRole('button', { name: '2:30 – 3:30 PM, unavailable' })).toBeDisabled();
    expect(submitBtn(dialog)).toBeDisabled();
    expect(screen.queryByText('Appointment rescheduled.')).not.toBeInTheDocument();
  });

  it('a past slot refreshes availability too', async () => {
    patchImpl = () =>
      Promise.resolve(json({ error: { code: 'SLOT_IN_PAST', message: 'That time has already passed. Please pick another time.' } }, 400));
    const dialog = await openFor('Ada Pending');
    fireEvent.click(await within(dialog).findByRole('button', { name: '8:30 – 9:30 AM' }));
    const slotLoads = slotCalls().length;
    fireEvent.click(submitBtn(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That time has already passed.');
    await waitFor(() => expect(slotCalls().length).toBe(slotLoads + 1));
    expect(screen.getByRole('dialog', { name: 'Reschedule appointment' })).toBeInTheDocument();
  });

  it('changed by someone else (or no longer reschedulable): stays open, blocks resubmit, Close refreshes the list', async () => {
    patchImpl = () =>
      Promise.resolve(
        json({ error: { code: 'APPOINTMENT_CHANGED', message: 'This appointment was changed by someone else. Review the current time and try again.' } }, 409),
      );
    const dialog = await openFor('Ada Pending');
    fireEvent.click(await within(dialog).findByRole('button', { name: '2:30 – 3:30 PM' }));
    fireEvent.click(submitBtn(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('changed by someone else');
    expect(submitBtn(dialog)).toBeDisabled();
    const before = listCalls().length;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close and refresh' }));
    expect(screen.queryByRole('dialog', { name: 'Reschedule appointment' })).not.toBeInTheDocument();
    await waitFor(() => expect(listCalls().length).toBe(before + 1));
    expect(screen.queryByText('Appointment rescheduled.')).not.toBeInTheDocument();
  });

  it('lost connection, expired session and missing permission each keep the dialog open with a clear message', async () => {
    const dialog = await openFor('Ada Pending');
    fireEvent.click(await within(dialog).findByRole('button', { name: '2:30 – 3:30 PM' }));

    patchImpl = () => Promise.reject(new TypeError('Failed to fetch'));
    fireEvent.click(submitBtn(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Unable to reach the server.');
    expect(submitBtn(dialog)).toBeEnabled(); // retry allowed

    patchImpl = () => Promise.resolve(json({ error: { code: 'UNAUTHENTICATED', message: 'Sign in' } }, 401));
    fireEvent.click(submitBtn(dialog));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Your session has expired.'));

    patchImpl = () => Promise.resolve(json({ error: { code: 'FORBIDDEN', message: 'Forbidden' } }, 403));
    fireEvent.click(submitBtn(dialog));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent("You don't have permission to reschedule appointments."));

    expect(screen.getByRole('dialog', { name: 'Reschedule appointment' })).toBeInTheDocument();
    expect(screen.queryByText('Appointment rescheduled.')).not.toBeInTheDocument();
  });

  it('a double click sends one request', async () => {
    let release!: () => void;
    const ok = patchImpl;
    patchImpl = (id, body) => new Promise((resolve) => (release = () => resolve(ok(id, body))));
    const dialog = await openFor('Ada Pending');
    fireEvent.click(await within(dialog).findByRole('button', { name: '2:30 – 3:30 PM' }));
    fireEvent.click(submitBtn(dialog));
    fireEvent.click(submitBtn(dialog));
    expect(submitBtn(dialog)).toHaveTextContent('Rescheduling…');
    expect(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)).toBeDisabled();
    await act(async () => release());
    await screen.findByText('Appointment rescheduled.');
    expect(patches()).toHaveLength(1);
  });

  it('a live update (e.g. the patient cancelled) refreshes the list behind the dialog', async () => {
    await openFor('Ada Pending');
    const before = listCalls().length;
    act(() => live.handlers.forEach((h) => h({ appointmentId: 1, action: 'cancelled' })));
    await waitFor(() => expect(listCalls().length).toBe(before + 1));
  });

  it('the booking dialog keeps its slot picker (shared component) unchanged', async () => {
    renderPage();
    await screen.findByText('Ada Pending');
    fireEvent.click(screen.getByRole('button', { name: 'Book Appointment' }));
    const dialog = screen.getByRole('dialog', { name: 'Book appointment' });
    expect(within(dialog).getByLabelText('Appointment date')).toHaveValue(TODAY);
    expect(await within(dialog).findByRole('button', { name: '10:00 – 11:00 AM, unavailable' })).toBeDisabled();
    expect(within(dialog).queryByText('Current')).not.toBeInTheDocument();
  });
});
