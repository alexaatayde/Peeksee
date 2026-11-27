import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ForgotPassword } from '../pages/ForgotPassword';
import { ResetPassword } from '../pages/ResetPassword';

/** Audit H4: patient password recovery screens. */

const GENERIC = 'If this email belongs to a verified PeekSee patient account, a link to reset the password is on its way.';
const TOKEN = 'A'.repeat(43);

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

function stub(handler: (url: string, body: Record<string, unknown>) => Promise<Response>) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('Forgot password', () => {
  const renderAt = (url: string) =>
    render(
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/forgot-password/:role" element={<ForgotPassword />} />
          <Route path="/login/patient" element={<p>Patient sign-in</p>} />
        </Routes>
      </MemoryRouter>,
    );

  it('patients: validates the address, then shows the same generic confirmation', async () => {
    const fetchMock = stub(() => json({ ok: true, message: GENERIC }));
    renderAt('/forgot-password/patient');
    fireEvent.change(screen.getByLabelText(/Email address/), { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByText('Enter a valid email address')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Email address/), { target: { value: '  pt@example.com ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByRole('status')).toHaveTextContent(GENERIC);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/auth/patient/forgot-password');
    expect(JSON.parse(String(init?.body))).toEqual({ email: 'pt@example.com' });
    fireEvent.click(screen.getByRole('link', { name: 'Back to Patient sign-in' }));
    expect(await screen.findByText('Patient sign-in')).toBeInTheDocument();
  });

  it('shows the server message when rate limited', async () => {
    stub(() => json({ error: { code: 'RATE_LIMITED', message: 'Too many reset requests for this address. Try again later.' } }, 429));
    renderAt('/forgot-password/patient');
    fireEvent.change(screen.getByLabelText(/Email address/), { target: { value: 'pt@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByText(/Too many reset requests/)).toBeInTheDocument();
  });

  it('staff: no email form — the SuperAdmin issues a temporary password', () => {
    stub(() => json({}));
    renderAt('/forgot-password');
    expect(screen.getByText(/Staff passwords are reset by your SuperAdmin/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Email address/)).toBeNull();
    expect(screen.queryByText(/an Admin/)).toBeNull();
  });
});

describe('Reset password', () => {
  const renderReset = () =>
    render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>,
    );
  const openLink = (hash: string) => window.history.replaceState(null, '', `/reset-password${hash}`);

  beforeEach(() => openLink(`#token=${TOKEN}`));

  it('checks the link, removes the token from the address bar, and changes the password', async () => {
    const fetchMock = stub((url) =>
      url.endsWith('/check') ? json({ ok: true }) : json({ ok: true, message: 'Your password has been changed. Sign in with your new password.' }),
    );
    renderReset();
    expect(await screen.findByRole('heading', { name: 'Choose a new password' })).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(TOKEN);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ token: TOKEN });

    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: 'short' } });
    fireEvent.change(screen.getByLabelText(/Confirm new password/), { target: { value: 'different' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('Use at least 8 characters')).toBeInTheDocument();
    expect(screen.getByText('The passwords do not match')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: 'a-long-new-password' } });
    fireEvent.change(screen.getByLabelText(/Confirm new password/), { target: { value: 'a-long-new-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByRole('heading', { name: 'Password changed' })).toBeInTheDocument();
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ token: TOKEN, password: 'a-long-new-password' });
    expect(screen.getByRole('link', { name: 'Sign in with your new password' })).toHaveAttribute('href', '/login/patient');
  });

  it.each([
    ['TOKEN_EXPIRED', 'Reset link expired'],
    ['TOKEN_USED', 'Link already used'],
    ['INVALID_TOKEN', 'Link not valid'],
  ])('%s on open: explains and offers a new link, no form', async (code, title) => {
    stub(() => json({ error: { code, message: 'server says no' } }, 400));
    renderReset();
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.queryByLabelText(/^New password/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Request a new reset link' })).toHaveAttribute('href', '/forgot-password/patient');
  });

  it('a link without a token is invalid without asking the server', async () => {
    openLink('');
    const fetchMock = stub(() => json({}));
    renderReset();
    expect(await screen.findByRole('heading', { name: 'Link not valid' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the unit password rule from the server, and a link used meanwhile', async () => {
    let submit = 0;
    stub((url) => {
      if (url.endsWith('/check')) return json({ ok: true });
      submit += 1;
      return submit === 1
        ? json({ error: { code: 'VALIDATION', message: 'Password must be at least 12 characters' } }, 400)
        : json({ error: { code: 'TOKEN_USED', message: 'This password reset link has already been used.' } }, 400);
    });
    renderReset();
    await screen.findByRole('heading', { name: 'Choose a new password' });
    const fill = () => {
      fireEvent.change(screen.getByLabelText(/^New password/), { target: { value: 'ten-chars!' } });
      fireEvent.change(screen.getByLabelText(/Confirm new password/), { target: { value: 'ten-chars!' } });
      fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    };
    fill();
    expect(await screen.findByText('Password must be at least 12 characters')).toBeInTheDocument();
    fill();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Link already used' })).toBeInTheDocument());
  });
});
