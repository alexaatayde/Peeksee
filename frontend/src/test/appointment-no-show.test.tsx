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
let correctAnswer: (body: Record<string, unknown>) => Response;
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
    if (url.startsWith('/api/appointments/slots')) {
      const day = new URL(url, 'http://x').searchParams.get('date')!;
      const slots = [8.5, 10, 11.5, 13, 14.5, 16].map((h) => {
        const start = new Date(`${day}T${String(Math.floor(h)).padStart(2, '0')}:${h % 1 ? '30' : '00'}:00+08:00`).toISOString();
        return { start, end: new Date(Date.parse(start) + HOUR).toISOString(), available: true, period: h < 12 ? 'morning' : 'afternoon' };
      });
      return Promise.resolve(json({ slots, timeZone: 'Asia/Manila' }));
    }
    if (init?.method === 'POST' && url.endsWith('/correct-no-show')) return Promise.resolve(correctAnswer(JSON.parse(String(init.body))));
    if (init?.method === 'PATCH') return Promise.resolve(patchAnswer(Number(url.split('/').pop()), JSON.parse(String(init.body))));
    const qs = new URL(url, 'http://x').searchParams;
    const status = qs.get('status');
    const shown = status ? rows.filter((r) => r.status === status) : rows;
    return Promise.resolve(json({ appointments: shown, total: shown.length, page: 1, pageSize: 8, date: null, clinicToday: '2026-12-14', timeZone: 'Asia/Manila' }));
  });
  correctAnswer = (body) => {
    rows = rows.map((r) => (r.id === 3 ? { ...r, status: 'confirmed', scheduledAt: String(body.scheduledAt), endsAt: new Date(Date.parse(String(body.scheduledAt)) + HOUR).toISOString() } : r));
    return json({ appointment: rows.find((r) => r.id === 3) });
  };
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

const posts = () =>
  fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown> }));

describe('P8: correcting an erroneous No-Show', () => {
  beforeEach(() => {
    rows = [...rows, row(3, 'Gone Gina', 'no_show', 30)];
  });
  const correctBtn = () => screen.queryByRole('button', { name: 'Correct No-Show for Gone Gina' });

  it('only Admin and SuperAdmin are offered it', async () => {
    for (const user of [{ subrole: 'secretary' as const }, { subrole: 'doctor' as const }]) {
      signIn(user);
      const { unmount } = renderPage();
      await screen.findByText('Missed Mara');
      expect(correctBtn()).toBeNull();
      unmount();
    }
    for (const role of ['admin', 'superadmin'] as const) {
      signIn({ role, subrole: null });
      const { unmount } = renderPage();
      await screen.findByText('Gone Gina');
      expect(correctBtn()).toBeEnabled();
      unmount();
    }
  });

  it('needs a new time and a written reason; sends both and reports the new time', async () => {
    signIn({ role: 'admin', subrole: null });
    const original = rows[2].scheduledAt;
    renderPage();
    await screen.findByText('Gone Gina');
    fireEvent.click(correctBtn()!);
    const dialog = await screen.findByRole('dialog', { name: 'Correct No-Show' });
    expect(dialog).toHaveTextContent(/recorded in error/);
    const submit = within(dialog).getByRole('button', { name: 'Correct to Confirmed' });
    fireEvent.change(within(dialog).getByLabelText('New appointment date'), { target: { value: '2030-01-21' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: '1:00 – 2:00 PM' }));
    expect(submit).toBeDisabled(); // no reason yet
    const reason = within(dialog).getByLabelText('3 · Reason for the correction (required)');
    expect(reason).toHaveAccessibleDescription(/not shown to the patient/);
    fireEvent.change(reason, { target: { value: 'ok' } });
    expect(submit).toBeDisabled(); // too short
    fireEvent.change(reason, { target: { value: '  Patient was seen; wrong row marked  ' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(await screen.findByText(/Gone Gina's No-Show was corrected: Confirmed for Monday, January 21, 2030 · 1:00 – 2:00 PM\./)).toBeInTheDocument();
    expect(posts()).toEqual([
      {
        url: '/api/appointments/3/correct-no-show',
        body: { reason: 'Patient was seen; wrong row marked', scheduledAt: '2030-01-21T05:00:00.000Z', expectedScheduledAt: original },
      },
    ]);
    expect(patches()).toEqual([]); // never the general status route
  });

  it('a refusal (already corrected by someone else) stays in the dialog and stops further tries', async () => {
    correctAnswer = () => json({ error: { code: 'NOT_NO_SHOW', message: 'This appointment is confirmed, not No-Show. It may already have been corrected.' } }, 409);
    signIn({ role: 'superadmin', subrole: null });
    renderPage();
    await screen.findByText('Gone Gina');
    fireEvent.click(correctBtn()!);
    const dialog = await screen.findByRole('dialog', { name: 'Correct No-Show' });
    fireEvent.change(within(dialog).getByLabelText('New appointment date'), { target: { value: '2030-01-21' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: '1:00 – 2:00 PM' }));
    fireEvent.change(within(dialog).getByLabelText('3 · Reason for the correction (required)'), { target: { value: 'Seen by the doctor' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Correct to Confirmed' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/already have been corrected/);
    expect(within(dialog).getByRole('button', { name: 'Correct to Confirmed' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Close and refresh' })).toBeInTheDocument();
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
