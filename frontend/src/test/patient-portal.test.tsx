import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import { canCancel } from '../lib/patientApi';
import { clinicToday, DEFAULT_CLINIC_TIMEZONE } from '../lib/clinicTime';
import type { Appointment } from '../lib/patientTypes';
import type { AppointmentRow, AppointmentStatus } from '../lib/types';
import { useAuth, type AuthUser } from '../stores/auth';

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

const PATIENT_USER: AuthUser = {
  id: 9,
  email: 'tony@x.y',
  fullName: 'Tony Stark',
  phone: null,
  role: 'patient',
  status: 'active',
  facilityCode: null,
  lastLoginAt: null,
};

const ADMIN_USER: AuthUser = { ...PATIENT_USER, id: 1, fullName: 'Ada Admin', role: 'admin' };

function patientRow(code: string | null) {
  return {
    id: 42,
    patient_code: code,
    user_id: 9,
    full_name: 'Anthony Edward Stark',
    dob: '1970-05-29',
    gender: 'male',
    phone: '212-970-4133',
    email: null,
    address: 'Malibu',
    status: code ? 'active' : 'pending',
    verified_by: null,
    verified_at: null,
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
  };
}

const screening = (id: number, status: string) => ({
  id,
  screening_code: `P042_${id}`,
  patient_id: 42,
  operator_id: 3,
  laterality: 'unspecified',
  status,
  classification: status === 'released' ? 'referral' : null,
  confidence: 0.9,
  timings: '{}',
  started_at: '2026-08-02 02:30:00',
  completed_at: status === 'released' ? '2026-08-02 03:30:00' : null,
  created_at: '2026-08-02 02:30:00',
});

/** A CLINIC wall-clock time (Asia/Manila, UTC+8, no DST) `days` clinic days from today, as a UTC ISO
 *  instant — appointment times are clinic times whatever the browser's zone (audit B2). */
function at(days: number, h: number, m = 0): string {
  const today = clinicToday(DEFAULT_CLINIC_TIMEZONE);
  return new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() + days, h - 8, m)).toISOString();
}

function apptRow(id: number, status: AppointmentStatus, start: string): AppointmentRow {
  return {
    id,
    patientId: '42424242-0000-4000-8000-000000000042',
    patientCode: 'P042',
    patientName: 'Anthony Edward Stark',
    scheduledAt: start,
    endsAt: new Date(new Date(start).getTime() + 3600_000).toISOString(),
    status,
    notes: null,
    healthWorker: status === 'confirmed' ? { name: 'Jean Grey', role: 'Health worker' } : null,
    createdAt: '2026-01-01 00:00:00',
    updatedAt: '2026-01-01 00:00:00',
  };
}

function seedAppointments(): AppointmentRow[] {
  return [
    apptRow(1, 'confirmed', at(3, 10, 0)),
    apptRow(2, 'pending', at(6, 13, 0)),
    apptRow(3, 'cancelled', at(-2, 10, 0)),
    apptRow(4, 'declined', at(10, 10, 0)),
    apptRow(5, 'completed', at(-21, 10, 0)),
  ];
}

function stubApi({
  user = PATIENT_USER,
  code = 'P042' as string | null,
  book = (_body: { start: string; clientUuid?: string }) => json({ appointment: apptRow(99, 'pending', at(1, 10, 0)) }, 201),
} = {}) {
  const appointments = code ? seedAppointments() : [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.startsWith('/api/appointments/slots')) {
        return Promise.resolve(
          json({ slots: [{ start: at(1, 10, 0), end: at(1, 11, 0), period: 'morning', available: true }] }),
        );
      }
      const cancel = /^\/api\/appointments\/(\d+)\/cancel$/.exec(url);
      if (cancel && method === 'POST') {
        const row = appointments.find((a) => a.id === Number(cancel[1]))!;
        row.status = 'cancelled';
        return Promise.resolve(json({ appointment: row }));
      }
      if (url === '/api/appointments' && method === 'POST') return Promise.resolve(book(JSON.parse(String(init?.body))));
      if (url.startsWith('/api/appointments')) {
        return Promise.resolve(json({ appointments, total: appointments.length, page: 1, pageSize: 100 }));
      }
      if (url === '/api/auth/me') return Promise.resolve(json({ user, portal: user.role === 'patient' ? 'patient' : 'admin', patientId: 42 }));
      if (url === '/api/meta') return Promise.resolve(json({ modes: {} }));
      if (url === '/api/patients/me') return Promise.resolve(json({ patient: patientRow(code) }));
      if (url === '/api/patients/42/screenings') {
        return Promise.resolve(json({ screenings: [screening(2, 'released'), screening(1, 'analyzed'), screening(3, 'cancelled')] }));
      }
      if (url === '/api/screenings/2/reports') {
        return Promise.resolve(json({ reports: [{ id: 5, report_type: 'patient_sheet', reference: 'PSR-2-PI', version: 1, generated_at: '2026-08-02 03:30:00', title: 'PATIENT INFORMATION SHEET', fileName: 'S2_PatientInfo_v1.pdf' }] }));
      }
      if (url === '/api/dashboard/stats') return Promise.resolve(json({ recentScreenings: [], activeSessions: 0, monthly: {}, screeningDays: {}, ageDistribution: [], trends: { patients: { current: 0, previous: 0 }, sessions: { current: 0, previous: 0 }, completed: { current: 0, previous: 0 } } }));
      return Promise.resolve(json({}, 404));
    });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

describe('patient portal', () => {
  beforeEach(() => {
    // As on a real page load: the session probe (/api/auth/me) is in flight.
    useAuth.setState({ user: null, status: 'loading', sessionExpired: false, portal: null, patientId: null });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps operators out of the patient portal', async () => {
    stubApi({ user: ADMIN_USER });
    renderAt('/patient/reports');
    // Sent to the operator home instead.
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/dashboard'));
    expect(screen.queryByText('Screening Reports')).not.toBeInTheDocument();
  });

  it('lists reports newest first, with Pending Results rows that are not links', async () => {
    stubApi();
    renderAt('/patient/reports');
    expect(await screen.findByText('2 reports')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View details for report P042/ })).toHaveAttribute('href', '/patient/reports/2');
    expect(screen.getByText('Pending Results')).toBeInTheDocument();
    // Cancelled screenings are not listed; only one row has a View details action.
    expect(screen.getAllByText('View details')).toHaveLength(1);
  });

  it('security settings never show 2FA or login alerts as working (audit H5); password change stays real', async () => {
    const fetchMock = stubApi();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    renderAt('/patient/settings');
    const tfa = await screen.findByTestId('unavailable-tfa');
    const alerts = screen.getByTestId('unavailable-lia');
    for (const row of [tfa, alerts]) {
      expect(within(row).getByText('Not available')).toBeInTheDocument();
      expect(within(row).getByText(/Not available yet/)).toBeInTheDocument();
      expect(within(row).queryByRole('switch')).toBeNull();
      expect(within(row).queryByRole('checkbox')).toBeNull();
      expect(within(row).queryByRole('button')).toBeNull();
    }
    expect(within(tfa).getByText('Two-Factor Authentication')).toBeInTheDocument();
    expect(within(alerts).getByRole('link', { name: 'Devices' })).toHaveAttribute('href', '/patient/settings/devices');
    // No switch anywhere on the page claims a protection is on.
    expect(screen.queryAllByRole('switch')).toHaveLength(0);

    // The real setting still works: password change goes to the API.
    fireEvent.change(screen.getByLabelText('Old Password'), { target: { value: 'old-password-1' } });
    fireEvent.change(screen.getByLabelText('New Password'), { target: { value: 'new-password-12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Password' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/settings/password', expect.objectContaining({ method: 'PATCH' })),
    );
    // Nothing about security preferences is requested or stored in the browser.
    expect(fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => /security|2fa|two.?factor|alert/i.test(u))).toEqual([]);
    expect(setItem.mock.calls.filter(([k]) => /security|factor|alert/i.test(String(k)))).toEqual([]);
    setItem.mockRestore();
  });

  it('marks the current page in the nav and uses ink text on the primary action', async () => {
    stubApi();
    renderAt('/patient');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page');
    const cta = await screen.findByRole('link', { name: /Book an Appointment/ });
    expect(cta).toHaveAttribute('href', '/patient/appointments/book');
    expect(cta.className).toContain('text-pk-ink');
    expect(cta.className).not.toContain('text-white');
  });

  it('cancels a confirmed appointment after confirmation and offers Reschedule?', async () => {
    stubApi();
    renderAt('/patient/appointments');
    const row = await screen.findByRole('button', { name: /View details for .*Confirmed/ });
    fireEvent.click(row);
    const dialog = await screen.findByRole('dialog', { name: 'Appointment details' });
    expect(within(dialog).getByText('Please proceed to the Health Station upon your appointment.')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel Appointment' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Cancel appointment' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Yes' }));

    expect(await within(dialog).findByRole('link', { name: /Reschedule\?/ })).toHaveAttribute('href', '/patient/appointments/book');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Cancel Appointment' })).not.toBeInTheDocument();
  });

  it('shows declined appointments as Not Available with a reschedule action', async () => {
    stubApi();
    renderAt('/patient/appointments');
    fireEvent.click(await screen.findByRole('button', { name: /View details for .*Not Available/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Appointment details' });
    expect(within(dialog).getByText('No available examiner. Please book a new schedule.')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /Reschedule\?/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Cancel Appointment' })).not.toBeInTheDocument();
  });

  it('blocks booking while the Patient ID is being issued', async () => {
    stubApi({ code: null });
    renderAt('/patient');
    expect(await screen.findByText(/Your Patient ID is being issued/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Book an Appointment/ })).not.toBeInTheDocument();
    expect(await screen.findByText(/No reports yet\. Reports appear after your Patient ID is issued/)).toBeInTheDocument();
  });

  it('greys out Book Appointment on My Appointments while the Patient ID is pending', async () => {
    stubApi({ code: null });
    renderAt('/patient/appointments');
    const book = await screen.findByRole('button', { name: /Book Appointment/ });
    expect(book).toBeDisabled();
    expect(book.className).not.toContain('linear-gradient');
  });
});

describe('appointment booking (real API)', () => {
  beforeEach(() => {
    live.handlers = [];
    useAuth.setState({ user: null, status: 'loading', sessionExpired: false, portal: null, patientId: null });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function pickSlotAndBook() {
    renderAt('/patient/appointments/book');
    // Tomorrow (clinic calendar) is always selectable (today may be the last day of the month view).
    const today = clinicToday(DEFAULT_CLINIC_TIMEZONE);
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    if (tomorrow.getMonth() !== today.getMonth()) {
      fireEvent.click(await screen.findByRole('button', { name: 'Next month' }));
    }
    fireEvent.click(await screen.findByRole('button', { name: `${months[tomorrow.getMonth()]} ${tomorrow.getDate()}` }));
    const slotButton = await screen.findByRole('button', { pressed: false, name: /10:00/ });
    fireEvent.click(slotButton);
    fireEvent.click(screen.getByRole('button', { name: /Book Appointment/ }));
  }

  it('posts the booking to the API with an idempotency key and confirms only after it is saved', async () => {
    const fetchMock = stubApi();
    await pickSlotAndBook();
    expect(await screen.findByText(/Appointment requested/)).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([u, init]) => u === '/api/appointments' && init?.method === 'POST')!;
    const body = JSON.parse(String(call[1]!.body)) as { start: string; clientUuid: string };
    expect(body.start).toBe(at(1, 10, 0));
    expect(body.clientUuid).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('shows the server error and no success message when the slot was taken', async () => {
    stubApi({
      book: () => json({ error: { code: 'SLOT_TAKEN', message: 'That time was just taken. Please pick another time.' } }, 409),
    });
    await pickSlotAndBook();
    expect(await screen.findByText('That time was just taken. Please pick another time.')).toBeInTheDocument();
    expect(screen.queryByText(/Appointment requested/)).not.toBeInTheDocument();
  });

  it('refreshes My Appointments when staff change a status', async () => {
    const fetchMock = stubApi();
    renderAt('/patient/appointments');
    await screen.findByRole('button', { name: /View details for .*Pending/ });
    const before = fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/appointments?')).length;
    live.handlers.forEach((h) => h({ appointmentId: 2, status: 'confirmed', action: 'updated' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/api/appointments?')).length).toBeGreaterThan(before),
    );
  });

  it('allows cancelling Pending and Confirmed only', () => {
    const base = { id: '1', patientId: 'P042', patientName: 'T', type: 'x', start: '', end: '' };
    const statuses: AppointmentStatus[] = ['pending', 'confirmed', 'completed', 'declined', 'cancelled'];
    for (const status of statuses) {
      expect(canCancel({ ...base, status } as Appointment)).toBe(status === 'pending' || status === 'confirmed');
    }
  });
});
