import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { Appointments } from '../pages/Appointments';
import { ScreeningNew } from '../pages/ScreeningNew';
import { ScreeningResult } from '../pages/ScreeningResult';
import type { AppointmentRow, AppointmentStatus, ScreeningDetail } from '../lib/types';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/**
 * Appointment → screening integration (frontend): Start Screening on eligible
 * appointment rows, the New Screening page carrying the appointment (and its
 * explicit Pending confirmation), Open Screening once linked, and the return
 * path from the Screening Result to the Appointments list as it was left.
 */

vi.mock('../lib/liveUpdates', () => ({
  subscribePatientUpdates: () => () => undefined,
  subscribeAppointmentUpdates: () => () => undefined,
}));

const PATIENT_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ID = '00000000-0000-4000-8000-000000000002';
const CLINIC_TODAY = '2030-01-15';
const patientRow = { id: PATIENT_ID, patient_code: 'PK01-P0001', full_name: 'Ana Reyes', dob: '1950-01-01', gender: 'female' };
const GRANTED = { decision: 'granted', noticeVersion: 'v1', method: 'staff_assisted', at: '2030-01-01 00:00:00', uuid: 'c1' };
const EMPTY = { decision: null, noticeVersion: null, method: null, at: null, uuid: null };

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

function appt(id: number, status: AppointmentStatus, extra: Partial<AppointmentRow> = {}): AppointmentRow {
  return {
    id,
    patientId: PATIENT_ID,
    patientCode: 'PK01-P0001',
    patientName: `Patient ${id}`,
    // 08:30 Manila on the clinic day.
    scheduledAt: '2030-01-15T00:30:00.000Z',
    endsAt: '2030-01-15T01:30:00.000Z',
    status,
    notes: null,
    healthWorker: null,
    screening: null,
    createdAt: '2030-01-01 00:00:00',
    updatedAt: '2030-01-01 00:00:00',
    ...extra,
  };
}

type Handler = (url: string, init?: RequestInit) => Promise<Response> | undefined;
let fetchMock: ReturnType<typeof vi.fn>;
function stub(handler: Handler) {
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    return handler(url, init) ?? json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
}
const calls = (pred: (url: string, init?: RequestInit) => boolean) =>
  fetchMock.mock.calls.filter(([u, i]) => pred(String(u), i as RequestInit | undefined));

/** Shows where navigation landed, with the router state it carried. */
function Where({ label }: { label: string }) {
  const loc = useLocation();
  return (
    <p>
      {label} {loc.pathname}
      {loc.search} state={JSON.stringify(loc.state)}
    </p>
  );
}

beforeEach(() => {
  useMeta.setState({ clinicTimeZone: 'Asia/Manila', consentRequired: true });
  useAuth.setState({
    user: { id: 3, email: 'hw@x.y', fullName: 'HW', role: 'healthworker', subrole: 'doctor', status: 'active' } as never,
    status: 'signedIn',
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------ Appointments --- */

describe('Appointments → Start Screening', () => {
  function renderList(rows: AppointmentRow[], path = '/appointments?status=confirmed&q=ana') {
    stub((url) =>
      url.startsWith('/api/appointments?')
        ? json({ appointments: rows, total: rows.length, page: 1, pageSize: 8, date: CLINIC_TODAY, clinicToday: CLINIC_TODAY, timeZone: 'Asia/Manila' })
        : undefined,
    );
    render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/appointments" element={<Appointments />} />
          <Route path="/screenings/new" element={<Where label="New screening" />} />
          <Route path="/screenings/:id" element={<Where label="Screening" />} />
          <Route path="/patients/:id" element={<p>Patient record</p>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('offers Start Screening only on Confirmed rows without a screening', async () => {
    renderList([
      appt(1, 'confirmed'),
      appt(2, 'pending'),
      appt(3, 'completed'),
      appt(4, 'declined'),
      appt(5, 'cancelled'),
    ]);
    await screen.findByText('Patient 1');
    const starts = screen.getAllByRole('link', { name: /^Start screening for/ });
    expect(starts).toHaveLength(1);
    expect(starts[0]).toHaveAccessibleName("Start screening for Patient 1's appointment");
    // Pending keeps its explicit Confirm — the front desk's (P3), so not offered
    // to this Doctor / Specialist; and no shortcut around it either.
    const pendingRow = within(screen.getByText('Patient 2').closest('tr')!);
    expect(pendingRow.queryByRole('button', { name: /Confirm appointment/ })).not.toBeInTheDocument();
    expect(pendingRow.queryByRole('link', { name: /Start screening/ })).not.toBeInTheDocument();
  });

  it('opens New Screening with the patient and appointment, carrying the list context', async () => {
    renderList([appt(7, 'confirmed')]);
    fireEvent.click(await screen.findByRole('link', { name: /Start screening for Patient 7/ }));
    expect(
      await screen.findByText(
        `New screening /screenings/new?patientId=${PATIENT_ID}&appointmentId=7 state={"from":"/appointments?status=confirmed&q=ana"}`,
      ),
    ).toBeInTheDocument();
  });

  it('a linked row shows the screening state and Open Screening instead of Start', async () => {
    renderList([
      appt(8, 'confirmed', { screening: { id: 41, status: 'in_progress' } }),
      appt(9, 'completed', { screening: { id: 42, status: 'released' } }),
    ]);
    await screen.findByText('Patient 8');
    expect(screen.queryByRole('link', { name: /Start screening/ })).not.toBeInTheDocument();
    expect(screen.getByText('Screening in progress')).toBeInTheDocument();
    expect(screen.getByText('Results released')).toBeInTheDocument();
    // Completion stays a staff action next to the link.
    const row8 = within(screen.getByText('Patient 8').closest('tr')!);
    expect(row8.getByRole('button', { name: /Mark Completed/ })).toBeInTheDocument();
    fireEvent.click(row8.getByRole('link', { name: /Open screening for Patient 8/ }));
    expect(await screen.findByText(/^Screening \/screenings\/41 state=/)).toBeInTheDocument();
  });
});

/* ------------------------------------------------------------ New Screening --- */

describe('New Screening from an appointment', () => {
  function renderNew(path: string, state: unknown = { from: '/appointments?day=all&status=confirmed' }) {
    render(
      <MemoryRouter initialEntries={[{ pathname: '/screenings/new', search: path, state }]}>
        <Routes>
          <Route path="/screenings/new" element={<ScreeningNew />} />
          <Route path="/screenings/:id" element={<Where label="Session" />} />
          <Route path="/appointments" element={<Where label="Appointments" />} />
          <Route path="/patients/:id" element={<p>Patient record</p>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  function serve(appointment: AppointmentRow | null, onPost?: Handler, onPatch?: Handler) {
    let current = appointment;
    stub((url, init) => {
      if (url === `/api/patients/${PATIENT_ID}`) return json({ patient: patientRow, consents: { care: GRANTED, research: EMPTY } });
      if (current && url === `/api/appointments/${current.id}`) {
        if (init?.method === 'PATCH') {
          const res = onPatch?.(url, init);
          current = { ...current, status: 'confirmed' };
          return res ?? json({ appointment: current });
        }
        return json({ appointment: current });
      }
      if (url === '/api/screenings' && init?.method === 'POST') return onPost?.(url, init) ?? json({ screening: { id: 55 } }, 201);
      return undefined;
    });
  }

  it('shows which appointment it belongs to and creates the screening with the appointment id', async () => {
    serve(appt(7, 'confirmed'));
    renderNew(`?patientId=${PATIENT_ID}&appointmentId=7`);
    expect(await screen.findByText(/This screening belongs to Patient 7's appointment on/)).toBeInTheDocument();
    expect(screen.getByText(/Tue, Jan 15, 2030, 8:30 AM/)).toBeInTheDocument();

    const start = screen.getByRole('button', { name: /start session/i });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    fireEvent.click(start); // double click → still one request
    expect(await screen.findByText(/^Session \/screenings\/55 state={"from":"\/appointments\?day=all&status=confirmed"}/)).toBeInTheDocument();
    const posts = calls((u, i) => u === '/api/screenings' && i?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String((posts[0][1] as RequestInit).body))).toEqual({
      patientId: PATIENT_ID,
      laterality: 'od',
      appointmentId: 7,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('walk-in (no appointment) posts no appointmentId and shows no appointment panel', async () => {
    serve(null);
    renderNew(`?patientId=${PATIENT_ID}`, null);
    const start = await screen.findByRole('button', { name: /start session/i });
    expect(screen.queryByRole('heading', { name: 'Appointment' })).not.toBeInTheDocument();
    fireEvent.click(start);
    await screen.findByText(/^Session \/screenings\/55/);
    const body = JSON.parse(String((calls((u, i) => u === '/api/screenings' && i?.method === 'POST')[0][1] as RequestInit).body));
    expect(body).not.toHaveProperty('appointmentId');
  });

  it('Pending: start is blocked until the appointment is explicitly confirmed', async () => {
    // Confirm + screen on one screen: an Admin (front desk and clinical). A Doctor
    // never gets a Pending appointment from the server (P3).
    useAuth.setState({ user: { id: 3, email: 'admin@x.y', fullName: 'Admin', role: 'admin', status: 'active' } as never });
    serve(appt(7, 'pending'));
    renderNew(`?patientId=${PATIENT_ID}&appointmentId=7`);
    expect(await screen.findByText(/still Pending. Confirm it before starting its screening/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /start session/i })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm appointment' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /start session/i })).toBeEnabled());
    const patches = calls((_u, i) => i?.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(JSON.parse(String((patches[0][1] as RequestInit).body))).toEqual({ status: 'confirmed' });
    expect(calls((u, i) => u === '/api/screenings' && i?.method === 'POST')).toHaveLength(0);
  });

  it.each(['completed', 'declined', 'cancelled'] as const)('%s: start is blocked and a walk-in is offered instead', async (status) => {
    serve(appt(7, status));
    renderNew(`?patientId=${PATIENT_ID}&appointmentId=7`);
    expect(await screen.findByText(/can't take a new screening/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /start session/i })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Start a walk-in screening instead' })).toHaveAttribute(
      'href',
      `/screenings/new?patientId=${PATIENT_ID}`,
    );
  });

  it('refuses an appointment that belongs to another patient', async () => {
    serve(appt(7, 'confirmed', { patientId: OTHER_ID }));
    renderNew(`?patientId=${PATIENT_ID}&appointmentId=7`);
    expect(await screen.findByText(/belongs to a different patient/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /start session/i })).toBeDisabled();
  });

  it('a malformed appointment id is not sent', async () => {
    serve(null);
    renderNew(`?patientId=${PATIENT_ID}&appointmentId=abc`);
    expect(await screen.findByText('This appointment link is not valid.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /start session/i })).toBeDisabled();
  });

  it('already linked (another operator started it): shows Open screening instead of starting', async () => {
    serve(appt(7, 'confirmed'), () =>
      json({ error: { code: 'APPOINTMENT_HAS_SCREENING', message: 'A screening has already been started for this appointment.', details: { screeningId: 91 } } }, 409),
    );
    renderNew(`?patientId=${PATIENT_ID}&appointmentId=7`);
    const start = await screen.findByRole('button', { name: /start session/i });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    const open = await screen.findByRole('link', { name: 'Open Existing Screening' });
    expect(open).toHaveAttribute('href', '/screenings/91');
    expect(screen.getByRole('button', { name: /start session/i })).toBeDisabled();
  });

  it('Cancel and Back return to the Appointments list as it was left', async () => {
    serve(appt(7, 'confirmed'));
    renderNew(`?patientId=${PATIENT_ID}&appointmentId=7`);
    await screen.findByText(/This screening belongs to/);
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/appointments?day=all&status=confirmed');
    expect(screen.getByRole('link', { name: 'Back to appointments' })).toHaveAttribute('href', '/appointments?day=all&status=confirmed');
  });
});

/* --------------------------------------------------------- Screening Result --- */

describe('Screening Result → Back to appointments', () => {
  function detail(appointment: ScreeningDetail['appointment']): ScreeningDetail {
    return {
      screening: {
        id: 55, screening_code: 'S55', patient_id: PATIENT_ID, operator_id: 3, laterality: 'od', status: 'released',
        classification: null, confidence: null, timings: '{}', started_at: '2030-01-15 00:35:00', completed_at: null,
        created_at: '2030-01-15 00:35:00', appointment_id: appointment?.id ?? null,
      },
      images: [],
      aiResults: [],
      reports: [],
      patient: { id: PATIENT_ID, patient_code: 'PK01-P0001', full_name: 'Ana Reyes' },
      appointment,
    } as unknown as ScreeningDetail;
  }

  beforeEach(() =>
    stub((url) =>
      url.endsWith('/timings') ? json({ timings: {}, elapsedMs: 0, budgetMs: 150_000, totalMs: null }) : json({ reports: [] }),
    ),
  );

  const linked = { id: 7, scheduledAt: '2030-01-15T00:30:00.000Z', endsAt: '2030-01-15T01:30:00.000Z', status: 'confirmed' as const };

  it('returns to the list the operator came from', () => {
    render(
      <MemoryRouter initialEntries={[{ pathname: '/screenings/55', state: { from: '/appointments?status=confirmed&page=2' } }]}>
        <ScreeningResult detail={detail(linked)} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Back to appointments' })).toHaveAttribute('href', '/appointments?status=confirmed&page=2');
    expect(screen.getByText('1/15/2030, 8:30 AM')).toBeInTheDocument();
  });

  it('without list context (reload, opened from the record) it goes to the appointment’s clinic day', () => {
    render(
      <MemoryRouter initialEntries={['/screenings/55']}>
        <ScreeningResult detail={detail(linked)} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Back to appointments' })).toHaveAttribute('href', `/appointments?day=${CLINIC_TODAY}`);
  });

  it('ignores a non-appointments `from` in router state', () => {
    render(
      <MemoryRouter initialEntries={[{ pathname: '/screenings/55', state: { from: 'https://evil.example/appointments' } }]}>
        <ScreeningResult detail={detail(linked)} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Back to appointments' })).toHaveAttribute('href', `/appointments?day=${CLINIC_TODAY}`);
  });

  it('walk-in screenings offer only Back to patient', () => {
    render(
      <MemoryRouter>
        <ScreeningResult detail={detail(null)} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link', { name: 'Back to appointments' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to patient' })).toBeInTheDocument();
  });
});
