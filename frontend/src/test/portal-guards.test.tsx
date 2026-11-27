import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { App } from '../App';
import { Login } from '../pages/Login';
import { useAuth, type AuthUser } from '../stores/auth';

const PORTAL_MESSAGE =
  'This account is not authorized to access this portal. Please use the correct portal for your account type.';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const HW_USER: AuthUser = {
  id: 3,
  email: 'hw@x.y',
  fullName: 'HW',
  phone: null,
  role: 'healthworker',
  status: 'active',
  facilityCode: null,
  lastLoginAt: null,
};

const PATIENT_USER: AuthUser = {
  id: 9,
  email: 'pat@x.y',
  fullName: 'Portal Patient',
  phone: null,
  role: 'patient',
  status: 'active',
  facilityCode: null,
  lastLoginAt: null,
};

describe('portal access guards', () => {
  beforeEach(() => useAuth.setState({ user: null, status: 'signedOut', sessionExpired: false, portal: null, patientId: null }));
  afterEach(() => vi.unstubAllGlobals());

  it('a signed-in user opening another portal\'s sign-in URL sees the authorization message', async () => {
    useAuth.setState({ user: HW_USER, status: 'signedIn', portal: 'healthworker', patientId: null });
    render(
      <MemoryRouter initialEntries={['/login/patient']}>
        <Routes>
          <Route path="/login/:role" element={<Login />} />
          <Route path="/dashboard" element={<div>DASHBOARD</div>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(PORTAL_MESSAGE);
    expect(screen.getByRole('link', { name: 'Go to my portal' })).toBeVisible();
  });

  it('a signed-in user opening their own portal\'s sign-in URL is redirected to its home', async () => {
    useAuth.setState({ user: HW_USER, status: 'signedIn', portal: 'healthworker', patientId: null });
    render(
      <MemoryRouter initialEntries={['/login/healthworker']}>
        <Routes>
          <Route path="/login/:role" element={<Login />} />
          <Route path="/dashboard" element={<div>DASHBOARD</div>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('DASHBOARD')).toBeInTheDocument();
  });

  it('a patient-portal user is redirected away from operator routes to the patient portal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/auth/me') return Promise.resolve(json({ user: PATIENT_USER, portal: 'patient', patientId: 42 }));
        if (url === '/api/meta') return Promise.resolve(json({ modes: { hardware: 'mock', inference: 'mock', printer: 'mock' } }));
        if (url === '/api/patients/me') {
          return Promise.resolve(
            json({
              patient: {
                id: 42,
                patient_code: 'P042',
                user_id: 9,
                full_name: 'Portal Patient',
                dob: '1956-01-01',
                gender: 'female',
                phone: null,
                email: null,
                address: null,
                status: 'active',
                verified_by: null,
                verified_at: null,
                created_at: '',
                updated_at: '',
              },
            }),
          );
        }
        if (url.startsWith('/api/patients/42/screenings')) return Promise.resolve(json({ screenings: [] }));
        return Promise.resolve(json({}, 404));
      }),
    );
    for (const path of ['/dashboard', '/patients/7', '/screenings/3']) {
      const { unmount } = render(
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>,
      );
      // The patient lands on the patient dashboard, never an operator screen.
      expect(await screen.findByRole('heading', { level: 1, name: 'Hello, Portal!' })).toBeInTheDocument();
      unmount();
    }
  });
});
