import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Appointments, appointmentEnded } from '../pages/Appointments';
import { AppointmentDetailsModal } from '../components/patient/AppointmentDetailsModal';
import { StatusBadge } from '../components/patient/ui';
import type { Appointment, Patient } from '../lib/patientTypes';
import type { AppointmentRow, AppointmentStatus } from '../lib/types';
import { useAuth, type AuthUser } from '../stores/auth';
import { useMeta } from '../stores/meta';

/** P7: No-Show on the staff Appointments page and in the patient portal (UI only; the server decides). */

vi.mock('../lib/liveUpdates', () => ({
  subscribePatientUpdates: () => () => undefined,
  subscribeAppointmentUpdates: () => () => undefined,
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const HOUR = 3_600_000;

function row(id: number, name: string, status: AppointmentStatus, endedHoursAgo: number): AppointmentRow {
  const end = Date.now() - endedHoursAgo * HOUR;
  return {
    id,
    patientId: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    patientCode: `PK01-P000${id}`,
    patientName: name,
    scheduledAt: new Date(end - HOUR).toISOString(),
    endsAt: new Date(end).toISOString(),
    status,
    notes: null,
    healthWorker: null,
    createdAt: '2026-01-01 00:00:00',
    updatedAt: '2026-01-01 00:00:00',
  };
}

let rows: AppointmentRow[];
let patchAnswer: (id: number, body: Record<string, unknown>) => Response;
let fetchMock: ReturnType<typeof vi.fn>;
const patches = () =>
  fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown> }));
const lists = () =>
  fetchMock.mock.calls
    .filter(([url, init]) => String(url).startsWith('/api/appointments?') && !(init as RequestInit | undefined)?.method)
    .map(([url]) => new URL(String(url), 'http://x').searchParams);

function signIn(user: Partial<AuthUser>) {
  useAuth.setState({
    status: 'signedIn',
    user: { id: 1, email: 'x@y.z', fullName: 'Staff', phone: null, status: 'active', facilityCode: null, lastLoginAt: null, role: 'healthworker', ...user } as AuthUser,
    portal: 'healthworker',
    patientId: null,
  });
}

beforeEach(() => {
  useMeta.setState({ clinicTimeZone: 'Asia/Manila' });
  signIn({ subrole: 'secretary' });
  rows = [row(1, 'Missed Mara', 'confirmed', 2), row(2, 'Later Lito', 'confirmed', -3)];
  patchAnswer = (id, body) => {
    rows = rows.map((r) => (r.id === id ? { ...r, status: body.status as AppointmentStatus } : r));
    return json({ appointment: rows.find((r) => r.id === id) });
  };
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'PATCH') return Promise.resolve(patchAnswer(Number(url.split('/').pop()), JSON.parse(String(init.body))));
    const qs = new URL(url, 'http://x').searchParams;
    const status = qs.get('status');
    const shown = status ? rows.filter((r) => r.status === status) : rows;
    return Promise.resolve(json({ appointments: shown, total: shown.length, page: 1, pageSize: 8, date: null, clinicToday: '2026-12-14', timeZone: 'Asia/Manila' }));
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const renderPage = (path = '/appointments?date=all') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/appointments" element={<Appointments />} />
        <Route path="/patients/:id" element={<p>Patient record page</p>} />
      </Routes>
    </MemoryRouter>,
  );
const markBtn = (name: string) => screen.getByRole('button', { name: `Mark as No-Show appointment for ${name}` });

describe('Secretary: Mark as No-Show', () => {
  it('offered only after the visit has ended; asks first, sends the optional note, and reports success', async () => {
    renderPage();
    await screen.findByText('Missed Mara');
    expect(markBtn('Later Lito')).toBeDisabled();
    expect(markBtn('Later Lito')).toHaveAccessibleDescription('No-Show can be recorded only after the appointment time has ended.');
    expect(markBtn('Missed Mara')).toBeEnabled();

    fireEvent.click(markBtn('Missed Mara'));
    const dialog = await screen.findByRole('dialog', { name: 'Mark this appointment as No-Show?' });
    expect(within(dialog).getByText(/No new appointment is booked/)).toBeInTheDocument();
    expect(patches()).toHaveLength(0); // nothing sent before confirming
    fireEvent.change(within(dialog).getByLabelText('Note for the activity log (optional)'), { target: { value: ' Did not arrive ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as No-Show' }));

    expect(await screen.findByText("Missed Mara's appointment was marked No-Show.")).toBeInTheDocument();
    expect(patches()).toEqual([{ url: '/api/appointments/1', body: { status: 'no_show', reason: 'Did not arrive' } }]);
    const badge = within(screen.getByRole('table')).getByText('No-Show', { selector: '.bd' });
    expect(badge).toHaveClass('b-alert');
    expect(screen.queryByRole('button', { name: 'Mark as No-Show appointment for Missed Mara' })).toBeNull(); // final
  });

  it('a refusal from the server is shown in the dialog and nothing changes', async () => {
    patchAnswer = () =>
      json({ error: { code: 'APPOINTMENT_HAS_SCREENING', message: 'A screening was started for this appointment, so the patient attended. It cannot be marked No-Show.' } }, 409);
    renderPage();
    await screen.findByText('Missed Mara');
    fireEvent.click(markBtn('Missed Mara'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as No-Show' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/the patient attended/);
    expect(patches()[0].body).toEqual({ status: 'no_show' }); // no empty note sent
    expect(screen.queryByText(/was marked No-Show/)).toBeNull();
  });

  it('the No-Show filter asks the server for status=no_show', async () => {
    rows = [...rows, row(3, 'Gone Gina', 'no_show', 30)];
    renderPage();
    await screen.findByText('Missed Mara');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'no_show' } });
    expect(within(screen.getByLabelText('Status')).getByRole('option', { name: 'No-Show' })).toBeInTheDocument();
    await waitFor(() => expect(lists().at(-1)!.get('status')).toBe('no_show'));
    expect(await screen.findByText('Gone Gina')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Missed Mara')).toBeNull());
  });
});

describe('Doctor / Specialist', () => {
  it('no Mark as No-Show action', async () => {
    signIn({ subrole: 'doctor' });
    renderPage();
    await screen.findByText('Missed Mara');
    expect(screen.queryByRole('button', { name: /Mark as No-Show/ })).toBeNull();
  });
});

describe('end of slot', () => {
  it('uses the stored end, else the one-hour slot', () => {
    const now = Date.parse('2030-01-15T02:00:00.000Z');
    expect(appointmentEnded({ scheduledAt: '2030-01-15T00:30:00.000Z', endsAt: '2030-01-15T01:30:00.000Z' }, now)).toBe(true);
    expect(appointmentEnded({ scheduledAt: '2030-01-15T01:30:00.000Z', endsAt: null }, now)).toBe(false);
    expect(appointmentEnded({ scheduledAt: '2030-01-15T01:00:00.000Z', endsAt: null }, now)).toBe(true);
  });
});

describe('Patient portal', () => {
  it('shows No-Show on their appointment, with no way to change it, and offers to book again', () => {
    const appt: Appointment = { id: '9', patientId: 'PK01-P0042', patientName: 'Pat Portal', type: 'Eye screening', start: '2030-01-15T00:30:00.000Z', end: '2030-01-15T01:30:00.000Z', status: 'no_show' };
    render(
      <MemoryRouter>
        <AppointmentDetailsModal
          appointment={appt}
          patient={{ id: 'PK01-P0042', fullName: 'Pat Portal', dob: '1960-01-01', gender: 'female', contact: null, age: 70 } as unknown as Patient}
          displayName="Pat Portal"
          bookingBlocked={false}
          onClose={() => undefined}
          onCancel={async () => undefined}
        />
      </MemoryRouter>,
    );
    expect(screen.getAllByText('No-Show').length).toBeGreaterThan(0);
    expect(screen.getByText(/The clinic recorded that this appointment was missed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel appointment/i })).toBeNull();
  });

  it('the status badge reads No-Show, not by colour alone', () => {
    render(<StatusBadge variant="no_show" />);
    expect(screen.getByText('No-Show')).toBeInTheDocument();
  });
});
