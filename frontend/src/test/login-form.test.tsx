import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Login } from '../pages/Login';
import { useAuth } from '../stores/auth';

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/login/healthworker']}>
      <Routes>
        <Route path="/login/:role" element={<Login />} />
        <Route path="/dashboard" element={<div>DASHBOARD</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('login form', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    useAuth.setState({ user: null, status: 'signedOut', sessionExpired: false });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the portal label from the route', () => {
    renderLogin();
    expect(screen.getByText('Healthworker Portal')).toBeInTheDocument();
    expect(screen.getByText('Welcome Back')).toBeInTheDocument();
  });

  it('validates email and password before submitting', async () => {
    renderLogin();
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
    expect(await screen.findByText('Enter a valid email address')).toBeInTheDocument();
    expect(screen.getByText('Password is required')).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('submits valid credentials and navigates to the dashboard', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ user: { id: 3, email: 'hw@peeksee.local', fullName: 'Jean Grey', role: 'healthworker' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    renderLogin();
    fireEvent.change(screen.getByLabelText(/Email address/), { target: { value: 'hw@peeksee.local' } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'secret-123' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
    expect(await screen.findByText('DASHBOARD')).toBeInTheDocument();
  });

  it('renders API errors and blocks double-submits while loading', async () => {
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve(
                new Response(JSON.stringify({ error: { code: 'PENDING_APPROVAL', message: 'Account is pending approval and cannot sign in yet' } }), {
                  status: 403,
                  headers: { 'Content-Type': 'application/json' },
                }),
              ),
            10,
          ),
        ),
    );
    renderLogin();
    fireEvent.change(screen.getByLabelText(/Email address/), { target: { value: 'pending@x.y' } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'secret-123' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('alert')).toHaveTextContent('Account is pending approval');
  });
});
