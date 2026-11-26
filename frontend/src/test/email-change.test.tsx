import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { EmailChangeRow } from '../components/patient/EmailChangeRow';
import { PatientProvider } from '../components/patient/PatientContext';
import { ConfirmEmailChange } from '../pages/ConfirmEmailChange';
import { SettingsAccount } from '../pages/patient/SettingsAccount';
import { useAuth, type AuthUser } from '../stores/auth';

/** Audit M1: patient email change waits for confirmation from the new address. */

vi.mock('../lib/liveUpdates', () => ({
  subscribeAppointmentUpdates: () => () => undefined,
  subscribePatientUpdates: () => () => undefined,
}));

const USER: AuthUser = {
  id: 9,
  email: 'old@example.com',
  fullName: 'Rosa Diaz',
  phone: null,
  role: 'patient',
  status: 'active',
  facilityCode: null,
  lastLoginAt: null,
  pendingEmail: null,
};
const TOKEN = 'B'.repeat(43);

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

function stub(handler: (url: string, init?: RequestInit) => Promise<Response> | undefined) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init) ?? json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const calls = (f: ReturnType<typeof stub>, path: string, method: string) =>
  f.mock.calls.filter(([u, i]) => String(u) === path && (i?.method ?? 'GET') === method);

beforeEach(() => useAuth.setState({ user: { ...USER }, status: 'signedIn' }));
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('EmailChangeRow', () => {
  it('requests a change, then shows it as waiting while the current email stays the sign-in email', async () => {
    const fetchMock = stub((url, init) =>
      url === '/api/settings/email-change' && init?.method === 'POST'
        ? json({ pendingEmail: 'new@example.com', delivery: 'queued', user: { ...USER, pendingEmail: 'new@example.com' } }, 202)
        : undefined,
    );
    render(<EmailChangeRow />);
    expect(screen.getByText('old@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    fireEvent.change(screen.getByLabelText('New email address'), { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }));
    expect(await screen.findByText('Enter a valid email address')).toBeInTheDocument();
    expect(calls(fetchMock, '/api/settings/email-change', 'POST')).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('New email address'), { target: { value: ' new@example.com ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }));
    expect(await screen.findByText('new@example.com')).toBeInTheDocument();
    expect(JSON.parse(String(calls(fetchMock, '/api/settings/email-change', 'POST')[0][1]?.body))).toEqual({ email: 'new@example.com' });
    expect(screen.getByText(/keep signing in with old@example.com/)).toBeInTheDocument();
    expect(useAuth.getState().user?.email).toBe('old@example.com');
    expect(useAuth.getState().user?.pendingEmail).toBe('new@example.com');
  });

  it('resends and cancels a pending change', async () => {
    useAuth.setState({ user: { ...USER, pendingEmail: 'new@example.com' } });
    const fetchMock = stub((url, init) => {
      if (url === '/api/settings/email-change/resend') return json({ pendingEmail: 'new@example.com', delivery: 'sent' });
      if (url === '/api/settings/email-change' && init?.method === 'DELETE') return json({ user: { ...USER, pendingEmail: null } });
      return undefined;
    });
    render(<EmailChangeRow />);
    fireEvent.click(screen.getByRole('button', { name: 'Resend link' }));
    expect(await screen.findByText(/A new confirmation link is on its way/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel change' }));
    expect(await screen.findByText('Email change cancelled.')).toBeInTheDocument();
    expect(calls(fetchMock, '/api/settings/email-change', 'DELETE')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Change email' })).toBeInTheDocument();
  });

  it('shows the server reason when the address is taken or rate limited', async () => {
    stub(() => json({ error: { code: 'CONFLICT', message: 'An account with this email already exists' } }, 409));
    render(<EmailChangeRow />);
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    fireEvent.change(screen.getByLabelText('New email address'), { target: { value: 'taken@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }));
    expect(await screen.findByText('An account with this email already exists')).toBeInTheDocument();
    expect(useAuth.getState().user?.pendingEmail).toBeNull();
  });
});

describe('Profile save', () => {
  it('never sends an edited email: name and phone save with the current address', async () => {
    const fetchMock = stub((url, init) => {
      if (url === '/api/patients/me') return json({ patient: { id: 'p', patient_code: 'P1', full_name: 'Rosa', dob: '1980-01-01', gender: 'female', phone: null, address: null, verified_at: null } });
      if (url === '/api/settings/profile' && init?.method === 'PATCH') return json({ user: { ...USER, fullName: 'Rosa D.' } });
      return undefined;
    });
    render(
      <MemoryRouter>
        <PatientProvider>
          <SettingsAccount />
        </PatientProvider>
      </MemoryRouter>,
    );
    // No free-text email field in the profile form (the address changes only by confirmation).
    await screen.findByRole('button', { name: 'Change email' });
    expect(screen.queryByRole('textbox', { name: /^Email$/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Rosa D.' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/ }));
    await waitFor(() => expect(calls(fetchMock, '/api/settings/profile', 'PATCH')).toHaveLength(1));
    expect(JSON.parse(String(calls(fetchMock, '/api/settings/profile', 'PATCH')[0][1]?.body))).toMatchObject({
      fullName: 'Rosa D.',
      email: 'old@example.com',
    });
  });
});

describe('Confirm email change page', () => {
  const renderPage = () =>
    render(
      <MemoryRouter>
        <ConfirmEmailChange />
      </MemoryRouter>,
    );

  it('confirms once, removes the token from the address bar, and refreshes the signed-in account', async () => {
    window.history.replaceState(null, '', `/confirm-email#token=${TOKEN}`);
    const fetchMe = vi.fn().mockResolvedValue(undefined);
    useAuth.setState({ fetchMe });
    const fetchMock = stub((url) =>
      url === '/api/auth/patient/confirm-email-change' ? json({ ok: true, message: 'Your new email address is confirmed.' }) : undefined,
    );
    renderPage();
    expect(await screen.findByRole('heading', { name: 'New email confirmed' })).toBeInTheDocument();
    expect(window.location.href).not.toContain(TOKEN);
    expect(calls(fetchMock, '/api/auth/patient/confirm-email-change', 'POST')).toHaveLength(1);
    expect(JSON.parse(String(calls(fetchMock, '/api/auth/patient/confirm-email-change', 'POST')[0][1]?.body))).toEqual({ token: TOKEN });
    expect(fetchMe).toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Back to account settings' })).toHaveAttribute('href', '/patient/settings');
  });

  it.each([
    ['TOKEN_EXPIRED', 400, 'Link expired'],
    ['TOKEN_USED', 400, 'Link already used'],
    ['INVALID_TOKEN', 400, 'Link not valid'],
    ['CONFLICT', 409, 'Email already in use'],
  ])('%s → %s', async (code, status, title) => {
    window.history.replaceState(null, '', `/confirm-email#token=${TOKEN}`);
    stub(() => json({ error: { code, message: 'server reason' } }, status));
    renderPage();
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByText('server reason')).toBeInTheDocument();
  });

  it('a link without a token is not sent to the server', async () => {
    window.history.replaceState(null, '', '/confirm-email');
    useAuth.setState({ user: null, status: 'signedOut' });
    const fetchMock = stub(() => json({}));
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Go to Patient sign-in' })).toHaveAttribute('href', '/login/patient');
  });
});
