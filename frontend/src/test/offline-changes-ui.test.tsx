import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SyncStatus } from '../components/SyncStatus';
import { UserMenu } from '../components/admin/AdminShell';
import { OfflineChanges } from '../pages/OfflineChanges';
import { getWrite, lockOfflineState, queueWrite, unlockOfflineState, wipeOfflineState, type PendingWrite } from '../lib/offline/store';
import { resetSyncEngineForTests } from '../lib/offline/sync';
import { useConnectivity } from '../stores/connectivity';
import { useAuth } from '../stores/auth';

/** Audit M3: sync banner states, the Offline changes review page, and the
 *  unsynced-changes warning on log out. */

const P = '7a7a7a7a-0000-4000-8000-000000000007';
const SERVER_PATIENT = {
  id: P,
  patient_code: 'PK01-P0007',
  user_id: null,
  full_name: 'Server Name',
  dob: '1950-01-01',
  gender: 'female',
  phone: '+63 900 999 9999',
  email: null,
  address: null,
  status: 'active',
  verified_by: null,
  verified_at: null,
  created_at: '2026-11-16 08:00:00',
  updated_at: '2026-11-16 09:30:00',
  version: 5,
};
const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

let n = 0;
function w(over: Partial<PendingWrite> = {}): PendingWrite {
  n += 1;
  return {
    clientUuid: `bbbbbbbb-bbbb-cccc-dddd-${String(n).padStart(12, '0')}`,
    op: 'patient_update',
    data: { id: P, fullName: 'Offline Name', dob: '1950-01-01', gender: 'female', phone: '+63 900 111 0000' },
    updatedAt: new Date().toISOString(),
    baseUpdatedAt: '2026-11-16 08:00:00',
    createdAt: Date.now() + n,
    ...over,
  };
}
const conflict = (over: Partial<PendingWrite> = {}) =>
  w({ status: 'conflict', problem: { code: 'CONFLICT', message: 'changed', serverUpdatedAt: '2026-11-16T09:30:00Z', at: 1 }, ...over });

interface Server {
  sync?: (body: { writes: Record<string, unknown>[] }) => Promise<Response>;
  discard?: () => Promise<Response>;
}
function stub(server: Server = {}) {
  const f = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/sync') {
      const body = JSON.parse(String(init?.body)) as { writes: Record<string, unknown>[] };
      return server.sync ? server.sync(body) : json({ results: body.writes.map((x) => ({ clientUuid: x.clientUuid, ok: true })) });
    }
    if (url === '/api/sync/discard') return server.discard ? server.discard() : json({ ok: true });
    if (url === '/api/sync/purge') return json({ ok: true });
    if (url === `/api/patients/${P}`) return json({ patient: SERVER_PATIENT, screenings: [] });
    if (url === '/api/auth/logout') return json({ ok: true });
    return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', f);
  return f;
}
const calls = (f: ReturnType<typeof stub>, url: string) => f.mock.calls.filter(([u]) => String(u) === url);
const setOnline = (online: boolean) => {
  Object.defineProperty(navigator, 'onLine', { value: online, configurable: true });
  useConnectivity.setState({ online });
};

const renderBanner = () =>
  render(
    <MemoryRouter>
      <SyncStatus />
    </MemoryRouter>,
  );
const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/offline-changes']}>
      <Routes>
        <Route path="/offline-changes" element={<div className="app"><OfflineChanges /></div>} />
        <Route path="/patients/:id" element={<p>Patient record page</p>} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(async () => {
  resetSyncEngineForTests();
  await unlockOfflineState(1, 'session-password-123');
  setOnline(true);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  resetSyncEngineForTests();
  await wipeOfflineState();
  setOnline(true);
});

describe('sync banner (clinic shell)', () => {
  it('shows nothing when everything is synced', async () => {
    const f = stub();
    const { container } = renderBanner();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(calls(f, '/api/sync')).toHaveLength(0);
  });

  it('a conflict raises a persistent alert with a Review link, without patient details', async () => {
    await queueWrite(conflict());
    stub();
    renderBanner();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('1 offline change needs attention');
    expect(alert).toHaveTextContent('changed on PeekSee');
    expect(alert).not.toHaveTextContent('Offline Name');
    expect(within(alert).getByRole('link', { name: 'Review changes' })).toHaveAttribute('href', '/offline-changes');
  });

  it('offline with waiting changes shows the count', async () => {
    setOnline(false);
    await queueWrite(w());
    stub();
    renderBanner();
    expect(await screen.findByText(/Offline: 1 change saved on this device/)).toBeInTheDocument();
  });

  it('a network failure says so (not a conflict) and offers Retry now', async () => {
    await queueWrite(w());
    let fail = true;
    const f = stub({
      sync: (b) => (fail ? Promise.reject(new TypeError('Failed to fetch')) : json({ results: b.writes.map((x) => ({ clientUuid: x.clientUuid, ok: true })) })),
    });
    renderBanner();
    expect(await screen.findByText(/Couldn.t reach PeekSee to sync 1 change/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
    expect(await screen.findByText(/All offline changes synced \(1 change\)/)).toBeInTheDocument();
    expect(calls(f, '/api/sync')).toHaveLength(2);
  });

  it('shows Syncing while a pass is running', async () => {
    await queueWrite(w());
    stub({ sync: () => new Promise<Response>(() => {}) });
    renderBanner();
    expect(await screen.findByText('Syncing 1 offline change…')).toBeInTheDocument();
  });

  it('an ended session asks to sign in again and keeps the changes', async () => {
    // Signed in when the 401 arrives (a sign-in at boot that fails wipes by policy).
    useAuth.setState({ user: { id: 1, email: 'hw@test.local', fullName: 'Hana Worker', role: 'healthworker' } as never, status: 'signedIn' });
    const queued = w();
    await queueWrite(queued);
    stub({ sync: () => json({ error: { code: 'UNAUTHORIZED', message: 'Sign in' } }, 401) });
    renderBanner();
    expect(await screen.findByText(/Your session has ended, so 1 offline change can.t sync/)).toBeInTheDocument();
    expect(await getWrite(queued.clientUuid)).not.toBeNull();
  });
});

describe('Offline changes page', () => {
  it('lists changes needing attention first, with plain reasons', async () => {
    await queueWrite(w({ data: { id: P, fullName: 'Waiting Person' } }));
    await queueWrite(conflict({ data: { id: P, fullName: 'Conflict Person' } }));
    await queueWrite(
      w({ op: 'patient_create', data: { fullName: 'Dup Person' }, status: 'failed', problem: { code: 'DUPLICATE_EMAIL', message: 'x', at: 1 } }),
    );
    stub({ sync: () => new Promise<Response>(() => {}) });
    setOnline(false); // keep the waiting one waiting
    renderPage();
    const list = await screen.findByRole('list', { name: 'Offline changes' });
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(3));
    const items = within(list).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Conflict Person');
    expect(items[0]).toHaveTextContent('Someone changed this record on PeekSee');
    expect(within(items[0]).getByText('Conflict')).toBeInTheDocument();
    expect(items[1]).toHaveTextContent('A patient with this email is already registered');
    expect(within(items[1]).getByText('Not synced')).toBeInTheDocument();
    expect(items[2]).toHaveTextContent('Waiting to sync.');
    expect(screen.getByText(/1 change waiting · 2 changes need attention/)).toBeInTheDocument();
  });

  it('reviews a conflict against the current record and applies it only after confirmation', async () => {
    const c = conflict();
    await queueWrite(c);
    const f = stub();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Review edit to a patient record/ }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Server Name');
    const nameRow = within(dialog).getByRole('row', { name: /Full name/ });
    expect(nameRow).toHaveTextContent('Offline Name');
    expect(nameRow).toHaveTextContent('Server Name');
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull(); // no blind retry for conflicts

    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply my changes…' }));
    expect(calls(f, '/api/sync')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, apply my changes' }));
    expect(await screen.findByText('The change was synced to PeekSee.')).toBeInTheDocument();
    const sent = JSON.parse(String(calls(f, '/api/sync')[0][1]?.body)) as { writes: Record<string, unknown>[] };
    // Re-based on the version shown in the review, not a timestamp.
    expect(sent.writes[0]).toMatchObject({ clientUuid: c.clientUuid, baseVersion: 5 });
    expect(sent.writes[0]).not.toHaveProperty('baseUpdatedAt');
    expect(await getWrite(c.clientUuid)).toBeNull();
  });

  it('reports when an applied conflict is refused again instead of claiming success', async () => {
    const c = conflict();
    await queueWrite(c);
    stub({
      sync: (b) =>
        json({ results: b.writes.map((x) => ({ clientUuid: x.clientUuid, ok: false, conflict: true, code: 'CONFLICT', serverVersion: 6 })) }),
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Review/ }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Server Name');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply my changes…' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, apply my changes' }));
    expect(await screen.findByText(/still could not be applied/)).toBeInTheDocument();
    expect(screen.queryByText('The change was synced to PeekSee.')).toBeNull();
    expect((await getWrite(c.clientUuid))?.problem?.serverVersion).toBe(6);
  });

  it('discards only after an explicit confirmation, and can back out', async () => {
    const c = conflict();
    await queueWrite(c);
    const f = stub();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Review/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard…' }));
    expect(within(dialog).getByText(/can.t be recovered/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep it' }));
    expect(calls(f, '/api/sync/discard')).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard…' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard change' }));
    expect(await screen.findByText('The offline change was discarded.')).toBeInTheDocument();
    expect(calls(f, '/api/sync/discard')).toHaveLength(1);
    expect(await getWrite(c.clientUuid)).toBeNull();
    expect(await screen.findByText('No offline changes.')).toBeInTheDocument();
  });

  it('a discard the server could not record keeps the change and says so', async () => {
    const c = conflict();
    await queueWrite(c);
    stub({ discard: () => Promise.reject(new TypeError('Failed to fetch')) });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Review/ }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard…' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard change' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Not discarded/);
    expect(screen.queryByText('The offline change was discarded.')).toBeNull();
    expect(await getWrite(c.clientUuid)).not.toBeNull();
  });

  it('retries a refused change with the same id and reports the result', async () => {
    const failed = w({ op: 'patient_create', data: { fullName: 'Retry Person', dob: '1950-01-01', gender: 'male' }, status: 'failed', problem: { code: 'INCOMPLETE', message: 'x', at: 1 } });
    await queueWrite(failed);
    const f = stub();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Review new patient registration/ }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('The change was synced to PeekSee.')).toBeInTheDocument();
    const sent = JSON.parse(String(calls(f, '/api/sync')[0][1]?.body)) as { writes: Record<string, unknown>[] };
    expect(sent.writes.map((x) => x.clientUuid)).toEqual([failed.clientUuid]);
  });

  it('explains an edit saved before record versions and still requires review to apply it', async () => {
    await queueWrite(w({ baseVersion: undefined, status: 'conflict', problem: { code: 'VERSION_UNKNOWN', message: 'x', serverVersion: 5, at: 1 } }));
    const f = stub();
    renderPage();
    expect(await screen.findByText(/saved before PeekSee tracked record versions/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Review/ }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Server Name');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply my changes…' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, apply my changes' }));
    expect(await screen.findByText('The change was synced to PeekSee.')).toBeInTheDocument();
    const sent = JSON.parse(String(calls(f, '/api/sync')[0][1]?.body)) as { writes: Record<string, unknown>[] };
    expect(sent.writes[0]).toMatchObject({ baseVersion: 5 });
  });

  it("changes that can't be opened (password reset) are flagged and removed only after confirmation and an audit", async () => {
    await queueWrite(w());
    await lockOfflineState();
    await unlockOfflineState(1, 'reset-password-999');
    const f = stub();
    renderBanner();
    expect(await screen.findByRole('alert')).toHaveTextContent(/saved before your password was reset/);
    renderPage();
    const notice = await screen.findByText(/1 offline change can.t be opened/);
    const box = notice.closest('[role="alert"]') as HTMLElement;
    fireEvent.click(within(box).getByRole('button', { name: 'Remove…' }));
    expect(calls(f, '/api/sync/purge')).toHaveLength(0);
    fireEvent.click(within(box).getByRole('button', { name: 'Yes, remove them' }));
    expect(await screen.findByText(/1 change that couldn.t be opened was removed/)).toBeInTheDocument();
    expect(JSON.parse(String(calls(f, '/api/sync/purge')[0][1]?.body))).toMatchObject({ reason: 'unrecoverable' });
  });

  it('says everything is synced when the queue is empty', async () => {
    stub();
    renderPage();
    expect(await screen.findByText('Everything on this device is synced with PeekSee.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeDisabled();
  });
});

describe('log out with unsynced changes', () => {
  beforeEach(() => {
    useAuth.setState({
      user: { id: 1, email: 'hw@test.local', fullName: 'Hana Worker', role: 'healthworker' } as never,
      status: 'signedIn',
    });
  });

  const renderMenu = () =>
    render(
      <MemoryRouter>
        <div className="app">
          <UserMenu profileTo="/settings" profileLabel="Account settings" />
        </div>
      </MemoryRouter>,
    );

  it('warns before logging out and lets the worker stay signed in', async () => {
    await queueWrite(conflict());
    const f = stub();
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: /Hana Worker/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unsynced offline changes' });
    expect(dialog).toHaveTextContent(/1 offline change on this device has not reached PeekSee/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stay signed in' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls(f, '/api/auth/logout')).toHaveLength(0);
    expect(useAuth.getState().status).toBe('signedIn');
  });

  it('logs out straight away when nothing is queued', async () => {
    const f = stub();
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: /Hana Worker/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    await waitFor(() => expect(calls(f, '/api/auth/logout')).toHaveLength(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
