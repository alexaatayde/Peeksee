import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { useAuth } from '../stores/auth';

function fetchSequence(meStatus: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') {
        return Promise.resolve(
          new Response(
            meStatus === 200
              ? JSON.stringify({ user: { id: 1, email: 'a@b.c', fullName: 'A User', role: 'healthworker', status: 'active', subrole: 'doctor' } })
              : JSON.stringify({ error: { code: 'UNAUTHORIZED' } }),
            { status: meStatus, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url === '/api/meta') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ modes: { hardware: 'mock', inference: 'mock', printer: 'mock' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } }));
    }),
  );
}

describe('route guards', () => {
  beforeEach(() => useAuth.setState({ user: null, status: 'loading', sessionExpired: false }));
  afterEach(() => vi.unstubAllGlobals());

  it('redirects anonymous visitors from /dashboard to /login', async () => {
    fetchSequence(401);
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Welcome Back')).toBeInTheDocument();
  });

  it('lets a signed-in user reach the shell', async () => {
    fetchSequence(200);
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <App />
      </MemoryRouter>,
    );
    // A Doctor / Specialist lands on their portal dashboard (P4).
    expect(await screen.findByRole('heading', { name: "Today's Confirmed Patients" })).toBeInTheDocument();
    // The camera preview lives only in the Screening Session.
    expect(screen.queryByText('Camera Preview')).toBeNull();
    expect(screen.getByText('Patient Reports')).toBeInTheDocument();
  });

  it('shows the session-expired notice after a 401 mid-session', async () => {
    fetchSequence(401);
    useAuth.setState({ user: null, status: 'loading', sessionExpired: true });
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => expect(useAuth.getState().status).toBe('signedOut'));
    expect(await screen.findByRole('alert')).toHaveTextContent('session has expired');
  });
});
