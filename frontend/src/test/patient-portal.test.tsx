import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '../App';
import { canCancel } from '../lib/patientApi';
import { mockCancelAppointment, mockListAppointments, resetPatientMocks } from '../lib/patientMocks';
import type { Patient } from '../lib/patientTypes';
import { useAuth, type AuthUser } from '../stores/auth';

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

function stubApi({ user = PATIENT_USER, code = 'P042' as string | null } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') return Promise.resolve(json({ user, portal: user.role === 'patient' ? 'patient' : 'admin', patientId: 42 }));
      if (url === '/api/meta') return Promise.resolve(json({ modes: {} }));
      if (url === '/api/patients/me') return Promise.resolve(json({ patient: patientRow(code) }));
      if (url === '/api/patients/42/screenings') {
        return Promise.resolve(json({ screenings: [screening(2, 'released'), screening(1, 'analyzed'), screening(3, 'cancelled')] }));
      }
      if (url === '/api/screenings/2/reports') {
        return Promise.resolve(json({ reports: [{ id: 5, screening_id: 2, report_type: 'provider_chart', pdf_path: '/data/x.pdf' }] }));
      }
      if (url === '/api/dashboard/stats') return Promise.resolve(json({ recentScreenings: [], activeSessions: 0 }));
      return Promise.resolve(json({}, 404));
    }),
  );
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
    resetPatientMocks();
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

describe('appointment cancel rule (mock API)', () => {
  const patient: Patient = {
    recordId: '42424242-0000-4000-8000-000000000042',
    id: 'P042',
    fullName: 'Tony Stark',
    dob: '1970-05-29',
    gender: 'male',
    age: 56,
    contact: null,
    address: null,
  };

  beforeEach(() => resetPatientMocks());

  it('allows Pending and Confirmed only', async () => {
    const list = await mockListAppointments(patient);
    for (const appt of list) {
      expect(canCancel(appt)).toBe(appt.status === 'pending' || appt.status === 'confirmed');
    }
    const completed = list.find((a) => a.status === 'completed')!;
    await expect(mockCancelAppointment(patient, completed.id)).rejects.toMatchObject({ status: 409 });
    const pending = list.find((a) => a.status === 'pending')!;
    await expect(mockCancelAppointment(patient, pending.id)).resolves.toMatchObject({ status: 'cancelled' });
  });
});
