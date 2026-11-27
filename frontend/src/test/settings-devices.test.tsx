import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SettingsDevices, deviceLabel } from '../pages/patient/SettingsDevices';
import { setSessionExpiredHandler } from '../lib/api';

/** Audit M2: patient Settings → Devices shows live sessions only, with
 *  device info, and signs out other devices (one or all). */

interface S {
  id: number;
  browser: string | null;
  os: string | null;
  signedInAt: string;
  lastActiveAt: string;
  expiresAt: string;
  current: boolean;
}
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const sess = (id: number, over: Partial<S> = {}): S => ({
  id,
  browser: 'Chrome',
  os: 'Windows',
  signedInAt: iso(-3 * 3600_000),
  lastActiveAt: iso(-5 * 60_000),
  expiresAt: iso(3600_000),
  current: false,
  ...over,
});

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

interface Server {
  sessions: S[];
  listStatus?: number;
  /** Override the per-device DELETE answer. */
  revokeOne?: (id: number) => Promise<Response>;
  revokeAll?: () => Promise<Response>;
}
function stub(server: Server) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/settings/sessions' && method === 'GET') {
      if (server.listStatus) return json({ error: { code: 'INTERNAL', message: 'Server unavailable' } }, server.listStatus);
      return json({ sessions: server.sessions });
    }
    const one = /^\/api\/settings\/sessions\/(\d+)$/.exec(url);
    if (one && method === 'DELETE') {
      const id = Number(one[1]);
      if (server.revokeOne) return server.revokeOne(id);
      server.sessions = server.sessions.filter((s) => s.id !== id);
      return json({ ok: true });
    }
    if (url === '/api/settings/sessions/revoke' && method === 'POST') {
      if (server.revokeAll) return server.revokeAll();
      server.sessions = server.sessions.filter((s) => s.current);
      return json({ ok: true });
    }
    return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const listCalls = (f: ReturnType<typeof stub>) =>
  f.mock.calls.filter(([u, i]) => String(u) === '/api/settings/sessions' && (i?.method ?? 'GET') === 'GET').length;

const renderPage = () =>
  render(
    <MemoryRouter>
      <SettingsDevices />
    </MemoryRouter>,
  );
const rows = () => within(screen.getByRole('list', { name: 'Signed-in devices' })).getAllByRole('listitem');

afterEach(() => {
  vi.unstubAllGlobals();
  setSessionExpiredHandler(() => {});
});

describe('Settings → Devices (patient portal, M2)', () => {
  it('shows a loading state, then each live session with device, activity and the current-device badge', async () => {
    stub({
      sessions: [
        sess(1, { current: true, browser: 'Safari', os: 'iPhone' }),
        sess(2, { browser: 'Firefox', os: 'Linux', lastActiveAt: iso(-2 * 3600_000) }),
      ],
    });
    renderPage();
    expect(screen.getByRole('status', { name: 'Loading your devices' })).toBeInTheDocument();
    await waitFor(() => expect(rows()).toHaveLength(2));

    const [here, other] = rows();
    expect(here).toHaveTextContent('Safari on iPhone');
    expect(here).toHaveTextContent('Active now');
    expect(within(here).getByText('This device')).toBeInTheDocument();
    expect(within(here).queryByRole('button')).toBeNull();

    expect(other).toHaveTextContent('Firefox on Linux');
    expect(other).toHaveTextContent('Last active 2 hours ago');
    expect(other).not.toHaveTextContent('Active now');
    expect(within(other).queryByText('This device')).toBeNull();
    expect(within(other).getByRole('button', { name: 'Sign out Firefox on Linux' })).toBeInTheDocument();
  });

  it('labels sessions with missing or partial device data neutrally', async () => {
    stub({
      sessions: [sess(1, { current: true, browser: null, os: null }), sess(2, { browser: null, os: 'Android' })],
    });
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows()[0]).toHaveTextContent('Unknown device');
    expect(rows()[1]).toHaveTextContent('Android');
    expect(deviceLabel({ browser: 'Edge', os: null })).toBe('Edge');
    expect(deviceLabel({ browser: null, os: null })).toBe('Unknown device');
  });

  it('says when no other device is signed in, and hides "Sign out all"', async () => {
    stub({ sessions: [sess(1, { current: true })] });
    renderPage();
    expect(await screen.findByText('No other devices are signed in.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sign out/ })).toBeNull();
  });

  it('shows a load error with Retry', async () => {
    const server: Server = { sessions: [sess(1, { current: true })], listStatus: 500 };
    stub(server);
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable');
    server.listStatus = undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
  });

  it('signs out one device after confirmation and re-reads the list', async () => {
    const server: Server = { sessions: [sess(1, { current: true }), sess(2, { browser: 'Safari', os: 'iPhone' })] };
    const f = stub(server);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));

    fireEvent.click(screen.getByRole('button', { name: 'Sign out Safari on iPhone' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Sign out device' });
    expect(dialog).toHaveTextContent('Sign out Safari on iPhone?');
    const before = listCalls(f);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByText('Safari on iPhone has been signed out.')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(listCalls(f)).toBeGreaterThan(before);
    expect(f.mock.calls.some(([u, i]) => String(u) === '/api/settings/sessions/2' && i?.method === 'DELETE')).toBe(true);
  });

  it('cancelling the confirmation signs nothing out', async () => {
    const f = stub({ sessions: [sess(1, { current: true }), sess(2)] });
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out Chrome on Windows' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(f.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(false);
  });

  it('a failed sign-out shows the error and no success', async () => {
    const server: Server = {
      sessions: [sess(1, { current: true }), sess(2)],
      revokeOne: () => json({ error: { code: 'INTERNAL', message: 'Could not sign out' } }, 500),
    };
    stub(server);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out Chrome on Windows' }));
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not sign out');
    expect(screen.queryByText(/has been signed out/)).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it('a device that already ended is reported as such and dropped from the list, not as a success', async () => {
    const server: Server = { sessions: [sess(1, { current: true }), sess(2)] };
    server.revokeOne = () => {
      server.sessions = server.sessions.filter((s) => s.id !== 2); // expired meanwhile
      return json({ error: { code: 'NOT_FOUND', message: 'Session not found' } }, 404);
    };
    stub(server);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out Chrome on Windows' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('That device was no longer signed in.')).toBeInTheDocument();
    expect(screen.queryByText(/has been signed out/)).toBeNull();
    await waitFor(() => expect(rows()).toHaveLength(1));
  });

  it('signs out all other devices at once (only offered with two or more)', async () => {
    const server: Server = { sessions: [sess(1, { current: true }), sess(2), sess(3, { browser: 'Safari', os: 'iPad' })] };
    const f = stub(server);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out all other devices' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Sign out all other devices' });
    expect(dialog).toHaveTextContent('2 other devices');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('All other devices have been signed out.')).toBeInTheDocument();
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(f.mock.calls.some(([u, i]) => String(u) === '/api/settings/sessions/revoke' && i?.method === 'POST')).toBe(true);
  });

  it('re-reads the list when the page regains focus', async () => {
    const server: Server = { sessions: [sess(1, { current: true }), sess(2)] };
    stub(server);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));
    server.sessions = [sess(1, { current: true })]; // ended elsewhere
    fireEvent.focus(window);
    await waitFor(() => expect(rows()).toHaveLength(1));
  });

  it('drops a session from the screen when it expires while the page is open', async () => {
    const server: Server = { sessions: [sess(1, { current: true }), sess(2, { expiresAt: iso(100) })] };
    const f = stub(server);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));
    const before = listCalls(f);
    server.sessions = [sess(1, { current: true })]; // the server no longer lists it once expired
    await waitFor(() => expect(rows()).toHaveLength(1), { timeout: 3000 });
    expect(listCalls(f)).toBeGreaterThan(before);
  });

  it('a background refresh that fails keeps the list instead of blanking it', async () => {
    const server: Server = { sessions: [sess(1, { current: true }), sess(2)] };
    stub(server);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(2));
    server.listStatus = 500;
    fireEvent.focus(window);
    await new Promise((r) => setTimeout(r, 50));
    expect(rows()).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('when this session itself has ended, the refresh hands off to the sign-out handler', async () => {
    const server: Server = { sessions: [sess(1, { current: true })] };
    stub(server);
    const expired = vi.fn();
    setSessionExpiredHandler(expired);
    renderPage();
    await waitFor(() => expect(rows()).toHaveLength(1));
    server.listStatus = 401;
    fireEvent.focus(window);
    await waitFor(() => expect(expired).toHaveBeenCalled());
  });
});
