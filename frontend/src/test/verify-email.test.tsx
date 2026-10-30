import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Register } from '../pages/Register';
import { VerifyEmail } from '../pages/VerifyEmail';

/**
 * Patient email verification UI: the registration success state shows the
 * exact verification message + Resend, and the /verify-email landing submits
 * the one-time token without ever storing or displaying it.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('patient email verification UI', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the verification message and a Resend button after patient registration', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/patient/signup')) return Promise.resolve(
            json(
              {
                userId: 9,
                status: 'pending',
                portal: 'patient',
                email: { delivery: 'sent', message: 'Verification email sent. Please check your email to verify your PeekSee account.' },
              },
              201,
            ),
          );
        return Promise.resolve(json({}, 404));
      }),
    );
    render(
      <MemoryRouter initialEntries={['/register/patient']}>
        <Routes>
          <Route path="/register/:role" element={<Register />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('Register Patient');
    fireEvent.change(screen.getByLabelText(/Full Name/), { target: { value: 'Verify Me' } });
    fireEvent.change(screen.getByLabelText(/Date of Birth/), { target: { value: '1960-01-01' } });
    fireEvent.change(screen.getByLabelText(/Gender/), { target: { value: 'female' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'verify@test.local' } });
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: 'password-123' } });
    fireEvent.change(screen.getByLabelText(/Confirm Password/), { target: { value: 'password-123' } });
    await screen.getByRole('button', { name: 'Register Patient' }).click();

    expect(
      await screen.findByText('Verification email sent. Please check your email to verify your PeekSee account.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Resend Verification Email/i })).toBeInTheDocument();
  });

  it('verifies a token on the landing page and shows the result', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(json({ ok: true, message: 'Your email address is verified.' }))),
    );
    render(
      <MemoryRouter initialEntries={['/verify-email?token=abcdefghijklmnopqrstuvwxyz123456']}>
        <Routes>
          <Route path="/verify-email" element={<VerifyEmail />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Email verified')).toBeInTheDocument();
    expect(screen.getByText('Your email address is verified.')).toBeInTheDocument();
    // The token was submitted but never rendered back into the DOM.
    expect(screen.queryByText(/abcdefghijklmnopqrstuvwxyz123456/)).not.toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/patient/verify-email',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ token: 'abcdefghijklmnopqrstuvwxyz123456' }),
      }),
    );
  });

  it('shows the invalid state with a resend form when the token fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          json(
            { error: { code: 'INVALID_OR_EXPIRED', message: 'This verification link is invalid or has expired. Request a new one from the registration page.' } },
            400,
          ),
        ),
      ),
    );
    render(
      <MemoryRouter initialEntries={['/verify-email?token=stale-token-value-0000000000']}>
        <Routes>
          <Route path="/verify-email" element={<VerifyEmail />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Verification failed')).toBeInTheDocument();
    expect(screen.getByText(/invalid or has expired/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Email Address/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Resend Verification Email/i })).toBeInTheDocument();
  });
});
