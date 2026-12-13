import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { PatientAppointmentsCard } from '../components/hw/PatientAppointmentsCard';
import { PatientProfile } from '../pages/PatientProfile';
import { Appointments } from '../pages/Appointments';
import { ScreeningNew } from '../pages/ScreeningNew';
import { patientRecordReturn, patientRecordState, viewAppointmentPath } from '../lib/appointmentScreening';
import type { AppointmentRow, AppointmentStatus } from '../lib/types';
import { useAuth } from '../stores/auth';
import { useMeta } from '../stores/meta';

/**
 * Patient Record → Appointments card: this patient's upcoming and previous
 * appointments (server-filtered), appointment vs screening status, clinic-time
 * display, Start / Open Screening and View Appointment with the record kept
 * as the return path, and live refresh on appointment:update.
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
vi.mock('../lib/offline/store', () => ({
  cachePatient: vi.fn().mockResolvedValue(undefined),
  cachedPatient: vi.fn().mockResolvedValue(null),
  pendingWritesFor: vi.fn().mockResolvedValue([]),
  queueWrite: vi.fn().mockResolvedValue(undefined),
  statusOf: () => 'pending',
}));

const PATIENT_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ID = '00000000-0000-4000-8000-000000000002';
const CLINIC_TODAY = '2030-01-15';
const LIST_FROM = '/patients?q=ana&page=2';
const RECORD_STATE = { from: `/patients/${PATIENT_ID}`, patientFrom: LIST_FROM };

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

function appt(id: number, status: AppointmentStatus, scheduledAt: string, extra: Partial<AppointmentRow> = {}): AppointmentRow {
  return {
    id,
    patientId: PATIENT_ID,
    patientCode: 'PK01-P0001',
    patientName: 'Ana Reyes',
    scheduledAt,
    endsAt: new Date(new Date(scheduledAt).getTime() + 3600_000).toISOString(),
    status,
    notes: null,
    healthWorker: null,
    screening: null,
    createdAt: '2030-01-01 00:00:00',
    updatedAt: '2030-01-01 00:00:00',
    ...extra,
  };
}
// Clinic (Asia/Manila, UTC+8) wall-clock times.
const TODAY_0830 = '2030-01-15T00:30:00.000Z'; // Tue Jan 15, 8:30 AM
const JAN20_1000 = '2030-01-20T02:00:00.000Z'; // Sun Jan 20, 10:00 AM
const JAN03_1300 = '2030-01-03T05:00:00.000Z'; // Thu Jan 3, 1:00 PM

type Lists = { upcoming: AppointmentRow[]; past: AppointmentRow[] };
let lists: Lists;
let fetchMock: ReturnType<typeof vi.fn>;
let failAppointments = false;

function page(rows: AppointmentRow[], url: URL) {
  const size = Number(url.searchParams.get('pageSize') ?? 20);
  return json({ appointments: rows.slice(0, size), total: rows.length, page: 1, pageSize: size, clinicToday: CLINIC_TODAY, timeZone: 'Asia/Manila' });
}

function stub(extra?: (url: string, init?: RequestInit) => Promise<Response> | undefined) {
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const hit = extra?.(url, init);
    if (hit) return hit;
    if (url.startsWith('/api/appointments?')) {
      if (failAppointments) return json({ error: { code: 'INTERNAL', message: 'Server unavailable' } }, 500);
      const u = new URL(url, 'http://x');
      return page(u.searchParams.get('when') === 'past' ? lists.past : lists.upcoming, u);
    }
    return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
}
const appointmentCalls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/appointments?'));

function Where({ label }: { label: string }) {
  const loc = useLocation();
  return (
    <p>
      {label} {loc.pathname}
      {loc.search} state={JSON.stringify(loc.state)}
    </p>
  );
}

function renderCard(props: Partial<Parameters<typeof PatientAppointmentsCard>[0]> = {}) {
  render(
    <MemoryRouter initialEntries={[`/patients/${PATIENT_ID}`]}>
      <Routes>
        <Route
          path="/patients/:id"
          element={
            <div className="app">
              <PatientAppointmentsCard patientId={PATIENT_ID} listFrom={LIST_FROM} tz="Asia/Manila" canScreen {...props} />
            </div>
          }
        />
        <Route path="/screenings/new" element={<Where label="New screening" />} />
        <Route path="/screenings/:id" element={<Where label="Screening" />} />
        <Route path="/appointments" element={<Where label="Appointments" />} />
      </Routes>
    </MemoryRouter>,
  );
}

const rowOf = (id: number) => within(screen.getByTestId(`patient-appointment-${id}`));

beforeEach(() => {
  live.handlers = [];
  failAppointments = false;
  lists = { upcoming: [], past: [] };
  useMeta.setState({ clinicTimeZone: 'Asia/Manila', consentRequired: false });
  useAuth.setState({
    user: { id: 3, email: 'hw@x.y', fullName: 'HW', role: 'healthworker', subrole: 'doctor', status: 'active' } as never,
    status: 'signedIn',
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('Appointments card: lists', () => {
  it('asks the server for this patient only, upcoming and previous, and shows upcoming first', async () => {
    lists = {
      upcoming: [appt(1, 'confirmed', TODAY_0830), appt(2, 'pending', JAN20_1000)],
      past: [appt(3, 'completed', JAN03_1300)],
    };
    stub();
    renderCard();
    expect(await screen.findByTestId('patient-appointment-1')).toBeInTheDocument();
    const urls = appointmentCalls().map((u) => new URL(u, 'http://x').searchParams);
    expect(urls.map((p) => p.get('when')).sort()).toEqual(['past', 'upcoming']);
    expect(urls.every((p) => p.get('patientId') === PATIENT_ID && p.get('pageSize') === '5')).toBe(true);

    expect(screen.getByRole('button', { name: 'Upcoming (2)' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Previous (1)' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('patient-appointment-3')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Previous (1)' }));
    expect(screen.getByTestId('patient-appointment-3')).toBeInTheDocument();
    expect(screen.queryByTestId('patient-appointment-1')).not.toBeInTheDocument();
  });

  it('shows clinic-timezone dates and times (not the browser zone), with "Today" for the clinic day', async () => {
    lists = { upcoming: [appt(1, 'confirmed', TODAY_0830), appt(2, 'pending', JAN20_1000)], past: [] };
    stub();
    renderCard();
    await screen.findByTestId('patient-appointment-1');
    expect(rowOf(1).getByText('Today · 8:30 – 9:30 AM')).toBeInTheDocument();
    expect(rowOf(2).getByText('Sun, Jan 20, 2030 · 10:00 – 11:00 AM')).toBeInTheDocument();
  });

  it('keeps appointment status and screening status separate', async () => {
    lists = {
      upcoming: [
        appt(1, 'confirmed', TODAY_0830, { screening: { id: 41, status: 'in_progress' } }),
        appt(2, 'pending', JAN20_1000),
      ],
      past: [appt(3, 'completed', JAN03_1300, { screening: { id: 42, status: 'released' } }), appt(4, 'cancelled', JAN03_1300)],
    };
    stub();
    renderCard();
    await screen.findByTestId('patient-appointment-1');
    expect(rowOf(1).getByText('Confirmed')).toBeInTheDocument();
    expect(rowOf(1).getByText('Screening in progress')).toBeInTheDocument();
    expect(rowOf(2).getByText('Pending')).toBeInTheDocument();
    expect(rowOf(2).getByText('No screening linked')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Previous/ }));
    expect(rowOf(3).getByText('Completed')).toBeInTheDocument();
    expect(rowOf(3).getByText('Results released')).toBeInTheDocument();
    expect(rowOf(4).getByText('Cancelled')).toBeInTheDocument();
  });

  it('Show more asks the server for the next batch', async () => {
    lists = {
      upcoming: Array.from({ length: 7 }, (_, i) => appt(i + 1, 'pending', new Date(Date.UTC(2030, 0, 16 + i, 2)).toISOString())),
      past: [],
    };
    stub();
    renderCard();
    await screen.findByTestId('patient-appointment-5');
    expect(screen.queryByTestId('patient-appointment-6')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show more (2 more)' }));
    expect(await screen.findByTestId('patient-appointment-7')).toBeInTheDocument();
    expect(appointmentCalls().some((u) => u.includes('when=upcoming') && u.includes('pageSize=10'))).toBe(true);
    expect(screen.queryByRole('button', { name: /Show more/ })).not.toBeInTheDocument();
  });
});

describe('Appointments card: states', () => {
  it('loading, then empty', async () => {
    stub();
    renderCard();
    expect(screen.getByText('Loading appointments…')).toBeInTheDocument();
    expect(await screen.findByText('No upcoming appointments.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Appointments' })).toHaveAttribute('href', '/appointments');
  });

  it('opens on Previous when nothing is upcoming', async () => {
    lists = { upcoming: [], past: [appt(3, 'completed', JAN03_1300)] };
    stub();
    renderCard();
    expect(await screen.findByTestId('patient-appointment-3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous (1)' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('error with Retry', async () => {
    failAppointments = true;
    stub();
    renderCard();
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable');
    failAppointments = false;
    lists = { upcoming: [appt(1, 'confirmed', TODAY_0830)], past: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('patient-appointment-1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('Appointments card: actions and navigation', () => {
  it('Start Screening only for Confirmed appointments without a screening, and only for screening staff', async () => {
    lists = {
      upcoming: [
        appt(1, 'confirmed', TODAY_0830),
        appt(2, 'pending', JAN20_1000),
        appt(5, 'confirmed', JAN20_1000, { screening: { id: 41, status: 'captured' } }),
      ],
      past: [appt(3, 'completed', JAN03_1300), appt(4, 'declined', JAN03_1300)],
    };
    stub();
    renderCard();
    await screen.findByTestId('patient-appointment-1');
    expect(screen.getAllByRole('link', { name: /^Start screening/ })).toHaveLength(1);
    expect(rowOf(1).getByRole('link', { name: /^Start screening/ })).toBeInTheDocument();
    expect(rowOf(5).queryByRole('link', { name: /^Start screening/ })).not.toBeInTheDocument();
    expect(rowOf(5).getByRole('link', { name: /^Open screening/ })).toHaveAttribute('href', '/screenings/41');
    fireEvent.click(screen.getByRole('button', { name: /^Previous/ }));
    expect(screen.queryByRole('link', { name: /^Start screening/ })).not.toBeInTheDocument();
  });

  it('hides Start Screening when the viewer cannot screen', async () => {
    lists = { upcoming: [appt(1, 'confirmed', TODAY_0830)], past: [] };
    stub();
    renderCard({ canScreen: false });
    await screen.findByTestId('patient-appointment-1');
    expect(screen.queryByRole('link', { name: /^Start screening/ })).not.toBeInTheDocument();
    expect(rowOf(1).getByRole('link', { name: /^View appointment/ })).toBeInTheDocument();
  });

  it('Start Screening opens New Screening with the appointment, carrying the record as the return path', async () => {
    lists = { upcoming: [appt(7, 'confirmed', TODAY_0830)], past: [] };
    stub();
    renderCard();
    fireEvent.click(await screen.findByRole('link', { name: /^Start screening/ }));
    expect(
      await screen.findByText(
        `New screening /screenings/new?patientId=${PATIENT_ID}&appointmentId=7 state=${JSON.stringify(RECORD_STATE)}`,
      ),
    ).toBeInTheDocument();
  });

  it('Open Screening goes to the linked screening with the record as the return path', async () => {
    lists = { upcoming: [appt(7, 'confirmed', TODAY_0830, { screening: { id: 41, status: 'pending_review' } })], past: [] };
    stub();
    renderCard();
    fireEvent.click(await screen.findByRole('link', { name: /^Open screening/ }));
    expect(await screen.findByText(`Screening /screenings/41 state=${JSON.stringify(RECORD_STATE)}`)).toBeInTheDocument();
  });

  it('View Appointment opens the Appointments page on its clinic day, narrowed to the patient, row highlighted', async () => {
    lists = { upcoming: [], past: [appt(9, 'completed', '2030-01-02T17:30:00.000Z')] }; // Jan 3, 1:30 AM Manila (Jan 2 in UTC)
    stub();
    renderCard();
    fireEvent.click(await screen.findByRole('link', { name: /^View appointment/ }));
    expect(
      await screen.findByText(`Appointments /appointments?day=2030-01-03&q=PK01-P0001&appt=9 state=${JSON.stringify(RECORD_STATE)}`),
    ).toBeInTheDocument();
  });
});

describe('Appointments card: live updates', () => {
  it('re-fetches on this patient’s appointment changes only; screening changes also refresh the history', async () => {
    lists = { upcoming: [appt(1, 'pending', JAN20_1000)], past: [] };
    stub();
    const onScreeningChange = vi.fn();
    renderCard({ onScreeningChange });
    await screen.findByTestId('patient-appointment-1');
    expect(live.handlers).toHaveLength(1); // one subscription
    const before = appointmentCalls().length;

    act(() => live.handlers[0]({ appointmentId: 99, patientId: OTHER_ID, status: 'confirmed', action: 'updated' }));
    expect(appointmentCalls().length).toBe(before);

    // Confirmed elsewhere.
    lists = { upcoming: [appt(1, 'confirmed', JAN20_1000)], past: [] };
    act(() => live.handlers[0]({ appointmentId: 1, patientId: PATIENT_ID, status: 'confirmed', action: 'updated' }));
    expect(await rowOf(1).findByText('Confirmed')).toBeInTheDocument();
    expect(onScreeningChange).not.toHaveBeenCalled();

    // Its screening started elsewhere.
    lists = { upcoming: [appt(1, 'confirmed', JAN20_1000, { screening: { id: 41, status: 'in_progress' } })], past: [] };
    act(() => live.handlers[0]({ appointmentId: 1, patientId: PATIENT_ID, status: 'confirmed', action: 'screening' }));
    expect(await rowOf(1).findByText('Screening in progress')).toBeInTheDocument();
    expect(onScreeningChange).toHaveBeenCalledTimes(1);

    // Rescheduled to another day, then booked + cancelled: the lists follow the server.
    lists = { upcoming: [appt(1, 'confirmed', TODAY_0830), appt(2, 'pending', JAN20_1000)], past: [appt(8, 'cancelled', JAN03_1300)] };
    act(() => live.handlers[0]({ appointmentId: 2, patientId: PATIENT_ID, status: 'pending', action: 'booked' }));
    expect(await screen.findByRole('button', { name: 'Upcoming (2)' })).toBeInTheDocument();
    expect(rowOf(1).getByText('Today · 8:30 – 9:30 AM')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous (1)' })).toBeInTheDocument();

    // Reconnect: re-sync everything.
    act(() => live.handlers[0](null));
    await waitFor(() => expect(onScreeningChange).toHaveBeenCalledTimes(2));
  });
});

/* ------------------------------------------------------- Patient Record --- */

const patientRow = {
  id: PATIENT_ID,
  patient_code: 'PK01-P0001',
  full_name: 'Ana Reyes',
  dob: '1950-01-01',
  gender: 'female',
  status: 'active',
  phone: null,
  email: null,
  address: null,
};
const screeningRow = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  screening_code: `PK01-S000${id}`,
  patient_id: PATIENT_ID,
  laterality: 'od',
  status: 'in_progress',
  created_at: '2030-01-15 01:00:00',
  appointment_scheduled_at: null,
  ...extra,
});

describe('Patient Record integration', () => {
  function serveRecord(screenings: unknown[], refreshed?: unknown[]) {
    stub((url) => {
      if (url === `/api/patients/${PATIENT_ID}`) return json({ patient: patientRow, screenings, account: { linked: false } });
      if (url === `/api/patients/${PATIENT_ID}/screenings`) return json({ screenings: refreshed ?? screenings });
      return undefined;
    });
  }
  function renderRecord() {
    render(
      <MemoryRouter initialEntries={[{ pathname: `/patients/${PATIENT_ID}`, state: { from: LIST_FROM } }]}>
        <Routes>
          <Route path="/patients/:id" element={<PatientProfile />} />
          <Route path="/screenings/:id" element={<Where label="Screening" />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('staff see the Appointments card; walk-in screenings stay in Session History without an appointment', async () => {
    lists = { upcoming: [appt(1, 'confirmed', TODAY_0830)], past: [] };
    serveRecord([screeningRow(5, { status: 'released' })]);
    renderRecord();
    expect(await screen.findByRole('heading', { name: 'Appointments' })).toBeInTheDocument();
    expect(await screen.findByTestId('patient-appointment-1')).toBeInTheDocument();
    const history = within(screen.getByRole('region', { name: 'Session History' }));
    expect(history.getByText('PK01-S0005')).toBeInTheDocument();
    expect(history.queryByText(/Appointment/)).not.toBeInTheDocument();
  });

  it('patients never see the staff Appointments card', async () => {
    useAuth.setState({ user: { id: 9, email: 'p@x.y', fullName: 'Ana', role: 'patient', status: 'active' } as never, status: 'signedIn' });
    serveRecord([]);
    renderRecord();
    await screen.findByRole('heading', { name: 'Ana Reyes' });
    expect(screen.queryByRole('heading', { name: 'Appointments' })).not.toBeInTheDocument();
    expect(appointmentCalls()).toHaveLength(0);
  });

  it('an appointment-linked screening started elsewhere appears in Session History without a page reload', async () => {
    lists = { upcoming: [appt(1, 'confirmed', TODAY_0830)], past: [] };
    serveRecord([], [screeningRow(6, { appointment_scheduled_at: TODAY_0830 })]);
    renderRecord();
    await screen.findByTestId('patient-appointment-1');
    lists = { upcoming: [appt(1, 'confirmed', TODAY_0830, { screening: { id: 6, status: 'in_progress' } })], past: [] };
    act(() => live.handlers[0]({ appointmentId: 1, patientId: PATIENT_ID, status: 'confirmed', action: 'screening' }));
    const history = within(screen.getByRole('region', { name: 'Session History' }));
    expect(await history.findByText('PK01-S0006')).toBeInTheDocument();
    expect(history.getByText(/Appointment 1\/15\/2030, 8:30 AM/)).toBeInTheDocument();
    // Only the history was re-read; the record itself (an audited view) was not re-requested.
    expect(fetchMock.mock.calls.filter(([u]) => String(u) === `/api/patients/${PATIENT_ID}`)).toHaveLength(1);
  });

  it('Session History links carry the record as the return path', async () => {
    serveRecord([screeningRow(5)]);
    renderRecord();
    fireEvent.click(await screen.findByRole('link', { name: /PK01-S0005/ }));
    expect(await screen.findByText(`Screening /screenings/5 state=${JSON.stringify(RECORD_STATE)}`)).toBeInTheDocument();
  });
});

/* ---------------------------------------------------------- Return paths --- */

describe('return paths', () => {
  it('helpers: only a real patient record (optionally this one) counts; the list path is restored', () => {
    expect(patientRecordReturn(RECORD_STATE)).toEqual({ to: `/patients/${PATIENT_ID}`, state: { from: LIST_FROM } });
    expect(patientRecordReturn(RECORD_STATE, OTHER_ID)).toBeNull();
    expect(patientRecordReturn({ from: '/appointments?day=all' })).toBeNull();
    expect(patientRecordReturn({ from: 'https://evil.example/patients/x' })).toBeNull();
    expect(patientRecordReturn({ from: `/patients/${PATIENT_ID}`, patientFrom: '//evil' })).toEqual({
      to: `/patients/${PATIENT_ID}`,
      state: null,
    });
    expect(patientRecordState(PATIENT_ID, LIST_FROM)).toEqual(RECORD_STATE);
    expect(viewAppointmentPath({ id: 3, scheduledAt: TODAY_0830, patientCode: null }, 'Asia/Manila')).toBe(
      '/appointments?day=2030-01-15&appt=3',
    );
  });

  it('Appointments page: highlights the row and keeps "Back to patient record" after filter changes', async () => {
    const rows = [appt(7, 'confirmed', TODAY_0830), appt(8, 'pending', TODAY_0830, { id: 8, patientName: 'Other Person' })];
    stub((url) =>
      url.startsWith('/api/appointments?')
        ? json({ appointments: rows, total: 2, page: 1, pageSize: 8, date: CLINIC_TODAY, clinicToday: CLINIC_TODAY, timeZone: 'Asia/Manila' })
        : undefined,
    );
    render(
      <MemoryRouter initialEntries={[{ pathname: '/appointments', search: '?day=2030-01-15&q=PK01-P0001&appt=7', state: RECORD_STATE }]}>
        <Routes>
          <Route path="/appointments" element={<Appointments />} />
          <Route path="/patients/:id" element={<Where label="Record" />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Other Person');
    const highlighted = screen.getAllByRole('row').filter((r) => r.getAttribute('aria-current') === 'true');
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]).toHaveTextContent('Ana Reyes');

    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'confirmed' } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('status=confirmed'))).toBe(true));
    fireEvent.click(screen.getByRole('link', { name: '← Back to patient record' }));
    expect(await screen.findByText(`Record /patients/${PATIENT_ID} state=${JSON.stringify({ from: LIST_FROM })}`)).toBeInTheDocument();
  });

  it('Appointments page opened normally shows no record link or highlight', async () => {
    stub((url) =>
      url.startsWith('/api/appointments?')
        ? json({ appointments: [appt(7, 'confirmed', TODAY_0830)], total: 1, page: 1, pageSize: 8, clinicToday: CLINIC_TODAY })
        : undefined,
    );
    render(
      <MemoryRouter initialEntries={['/appointments']}>
        <Routes>
          <Route path="/appointments" element={<Appointments />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Ana Reyes');
    expect(screen.queryByRole('link', { name: /Back to patient record/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('row').some((r) => r.getAttribute('aria-current'))).toBe(false);
  });

  function renderNew(state: unknown, appointment: AppointmentRow | null, screenings: unknown[] = []) {
    stub((url) => {
      if (url === `/api/patients/${PATIENT_ID}`)
        return json({
          patient: patientRow,
          screenings,
          consents: { care: { decision: 'granted' }, research: { decision: null } },
        });
      if (appointment && url === `/api/appointments/${appointment.id}`) return json({ appointment });
      return undefined;
    });
    const search = appointment ? `?patientId=${PATIENT_ID}&appointmentId=${appointment.id}` : `?patientId=${PATIENT_ID}`;
    render(
      <MemoryRouter initialEntries={[{ pathname: '/screenings/new', search, state }]}>
        <Routes>
          <Route path="/screenings/new" element={<ScreeningNew />} />
          <Route path="/screenings/:id" element={<Where label="Screening" />} />
          <Route path="/patients/:id" element={<Where label="Record" />} />
          <Route path="/appointments" element={<Where label="Appointments" />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('New Screening from the record: "Back to patient record" returns there with the list path', async () => {
    renderNew(RECORD_STATE, appt(7, 'confirmed', TODAY_0830));
    fireEvent.click(await screen.findByRole('link', { name: 'Back to patient record' }));
    expect(await screen.findByText(`Record /patients/${PATIENT_ID} state=${JSON.stringify({ from: LIST_FROM })}`)).toBeInTheDocument();
  });

  it('New Screening from Appointments keeps "Back to appointments" (unchanged)', async () => {
    renderNew({ from: '/appointments?day=all' }, appt(7, 'confirmed', TODAY_0830));
    expect(await screen.findByRole('link', { name: 'Back to appointments' })).toHaveAttribute('href', '/appointments?day=all');
  });

  it('B3 preserved: an unfinished session for the patient still offers Open Existing Screening, keeping the record context', async () => {
    renderNew(RECORD_STATE, appt(7, 'confirmed', TODAY_0830), [screeningRow(33, { status: 'captured' })]);
    const open = await screen.findByRole('link', { name: 'Open Existing Screening' });
    expect(screen.getByRole('button', { name: /start session/i })).toBeDisabled();
    fireEvent.click(open);
    expect(await screen.findByText(`Screening /screenings/33 state=${JSON.stringify(RECORD_STATE)}`)).toBeInTheDocument();
  });
});
