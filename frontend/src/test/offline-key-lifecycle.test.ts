import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveLegacyKey, encryptJson } from '../lib/offline/crypto';
import {
  cachePatient,
  cachedPatient,
  FOREIGN_QUEUE_RETENTION_MS,
  getWrite,
  lockOfflineState,
  pendingWrites,
  queueWrite,
  removeWrite,
  rewrapOfflineKey,
  unlockOfflineState,
  unreadableWrites,
  wipeOfflineState,
  type PendingWrite,
} from '../lib/offline/store';
import { discardUnreadableWrites, purgeExpiredForeignWrites, resetSyncEngineForTests } from '../lib/offline/sync';
import { useAuth } from '../stores/auth';
import type { Patient } from '../lib/types';

/**
 * Audit M3.1: queued changes survive session expiry, revocation, reloads,
 * restarts and log out, encrypted, and only the same account can open them.
 * Nothing leaves the device unaudited.
 */

const PW = 'correct-horse-123';
const P = '7a7a7a7a-0000-4000-8000-000000000007';
const PATIENT = {
  id: P,
  patient_code: 'PK01-P0007',
  user_id: null,
  full_name: 'Cached Patient',
  dob: '1950-01-01',
  gender: 'female',
  phone: null,
  email: null,
  address: null,
  status: 'active',
  verified_by: null,
  verified_at: null,
  created_at: '',
  updated_at: '',
  version: 3,
} as Patient;

let n = 0;
function w(over: Partial<PendingWrite> = {}): PendingWrite {
  n += 1;
  return {
    clientUuid: `cccccccc-bbbb-cccc-dddd-${String(n).padStart(12, '0')}`,
    op: 'patient_update',
    data: { id: P, fullName: 'Secret Offline Name' },
    updatedAt: new Date().toISOString(),
    baseVersion: 3,
    createdAt: Date.now() + n,
    ...over,
  };
}

async function rawAll(store: string): Promise<Record<string, unknown>[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('peeksee-offline');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const rows = await new Promise<Record<string, unknown>[]>((resolve) => {
    const r = db.transaction(store).objectStore(store).getAll();
    r.onsuccess = () => resolve(r.result as Record<string, unknown>[]);
  });
  db.close();
  return rows;
}
async function rawPut(store: string, value: unknown): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('peeksee-offline');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
  });
  db.close();
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

beforeEach(async () => {
  resetSyncEngineForTests();
  await wipeOfflineState();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await wipeOfflineState();
  useAuth.setState({ user: null, status: 'signedOut', sessionExpired: false, portal: null, patientId: null });
});

describe('offline key lifecycle (M3.1)', () => {
  it('session expiry locks the store: queued changes stay (encrypted), the record cache goes; same account reopens them', async () => {
    await unlockOfflineState(1, PW);
    const queued = w();
    await queueWrite(queued);
    await cachePatient(PATIENT);

    await lockOfflineState(); // what a 401 / expiry / revocation does
    expect(await pendingWrites()).toEqual([]); // nothing readable without the key
    expect(await rawAll('pendingWrites')).toHaveLength(1); // ...but nothing deleted
    expect(await rawAll('recentPatients')).toHaveLength(0);
    expect(sessionStorage.getItem('peeksee-offline-key')).toBeNull();

    await unlockOfflineState(1, PW);
    expect((await pendingWrites()).map((x) => x.clientUuid)).toEqual([queued.clientUuid]);
  });

  it('a reload in the same tab keeps the queue open; a restart (new tab) needs the same account to sign in', async () => {
    await unlockOfflineState(1, PW);
    const queued = w();
    await queueWrite(queued);

    // Reload: module state gone, sessionStorage kept.
    vi.resetModules();
    const reloaded = await import('../lib/offline/store');
    expect((await reloaded.pendingWrites()).map((x) => x.clientUuid)).toEqual([queued.clientUuid]);

    // Restart: sessionStorage gone too.
    sessionStorage.clear();
    vi.resetModules();
    const restarted = await import('../lib/offline/store');
    expect(await restarted.pendingWrites()).toEqual([]);
    expect(await rawAll('pendingWrites')).toHaveLength(1); // not wiped on start-up any more
    await restarted.unlockOfflineState(1, PW);
    expect((await restarted.pendingWrites()).map((x) => x.clientUuid)).toEqual([queued.clientUuid]);
  });

  it('another account on the same device (even with the same password) can neither read nor touch them', async () => {
    await unlockOfflineState(1, PW);
    const queued = w();
    await queueWrite(queued);
    await cachePatient(PATIENT);
    await lockOfflineState();

    await unlockOfflineState(2, PW);
    expect(await pendingWrites()).toEqual([]);
    expect(await getWrite(queued.clientUuid)).toBeNull();
    expect(await unreadableWrites()).toEqual([]); // not "mine", so not even listed
    expect(await cachedPatient(P)).toBeNull();
    await removeWrite(queued.clientUuid); // no-op for a foreign record
    await expect(queueWrite({ ...queued, data: { id: P, fullName: 'Hijack' } })).rejects.toThrow(/another account/);
    expect(await rawAll('pendingWrites')).toHaveLength(1);

    await lockOfflineState();
    await unlockOfflineState(1, PW);
    expect((await getWrite(queued.clientUuid))?.data).toEqual(queued.data); // untouched
  });

  it('nothing is stored in plaintext: records, wrapped keys and the tab key hold no patient data or raw key', async () => {
    await unlockOfflineState(1, PW);
    await queueWrite(w());
    await cachePatient(PATIENT);
    const dump = JSON.stringify([await rawAll('pendingWrites'), await rawAll('recentPatients'), await rawAll('owners')]);
    expect(dump).not.toContain('Secret Offline Name');
    expect(dump).not.toContain('Cached Patient');
    expect(dump).not.toContain(PW);
    const owner = (await rawAll('owners'))[0];
    expect(Object.keys(owner).sort()).toEqual(['keyId', 'lastSeenAt', 'salt', 'userId', 'wrapped']);
  });

  it('a password changed in the app re-wraps the key, so the queue opens with the new password', async () => {
    await unlockOfflineState(1, PW);
    const queued = w();
    await queueWrite(queued);
    await rewrapOfflineKey('new-password-456');
    await lockOfflineState();
    await unlockOfflineState(1, 'new-password-456');
    expect((await pendingWrites()).map((x) => x.clientUuid)).toEqual([queued.clientUuid]);
  });

  it('a password reset elsewhere leaves changes nobody can open: listed, removed only after an audited purge', async () => {
    await unlockOfflineState(1, PW);
    const queued = w();
    await queueWrite(queued);
    await lockOfflineState();

    await unlockOfflineState(1, 'temporary-pass-789'); // the old key can't be unwrapped
    expect(await pendingWrites()).toEqual([]);
    expect(await unreadableWrites()).toEqual([{ clientUuid: queued.clientUuid, ownerId: 1 }]);

    // Server can't record it: kept.
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    await expect(discardUnreadableWrites()).rejects.toThrow();
    expect(await rawAll('pendingWrites')).toHaveLength(1);

    const f = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      void input;
      void init;
      return json({ ok: true });
    });
    vi.stubGlobal('fetch', f);
    await discardUnreadableWrites();
    expect(await rawAll('pendingWrites')).toHaveLength(0);
    expect(String(f.mock.calls[0][0])).toBe('/api/sync/purge');
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ reason: 'unrecoverable', entries: [{ clientUuid: queued.clientUuid, ownerId: 1 }] });
  });

  it('pre-M3.1 queued changes are migrated for the account whose password opens them, and only that one', async () => {
    const legacy = w({ baseVersion: undefined, baseUpdatedAt: '2026-11-16 08:00:00' });
    await rawPut('pendingWrites', { clientUuid: legacy.clientUuid, encrypted: await encryptJson(await deriveLegacyKey(PW), legacy) });

    await unlockOfflineState(2, 'someone-elses-password');
    expect(await pendingWrites()).toEqual([]);
    await lockOfflineState();

    await unlockOfflineState(1, PW);
    expect((await pendingWrites()).map((x) => x.clientUuid)).toEqual([legacy.clientUuid]);
    expect((await rawAll('pendingWrites'))[0]).toMatchObject({ owner: 1 });
  });

  it("other accounts' changes past the retention period are purged with an audit row; recent ones are kept", async () => {
    const old = w();
    const recent = w();
    await unlockOfflineState(1, PW);
    await queueWrite(old);
    await queueWrite(recent);
    await lockOfflineState();
    const rows = await rawAll('pendingWrites');
    await rawPut('pendingWrites', { ...rows.find((r) => r.clientUuid === old.clientUuid), savedAt: Date.now() - FOREIGN_QUEUE_RETENTION_MS - 1000 });

    await unlockOfflineState(2, 'other-password');
    const f = vi.fn(() => json({ ok: true }));
    vi.stubGlobal('fetch', f);
    expect(await purgeExpiredForeignWrites()).toBe(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/sync/purge');
    expect(JSON.parse(String(init.body))).toEqual({
      reason: 'retention',
      entries: [{ clientUuid: old.clientUuid, ownerId: 1 }],
    });
    expect((await rawAll('pendingWrites')).map((r) => r.clientUuid)).toEqual([recent.clientUuid]);

    // Offline: nothing is purged.
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    expect(await purgeExpiredForeignWrites()).toBe(0);
  });
});

describe('auth flows keep queued changes (M3.1)', () => {
  const staff = (id: number) => ({ id, email: `hw${id}@test.local`, fullName: `Worker ${id}`, role: 'healthworker' });
  function stubAuth(meStatus = 200, meUser = staff(1)) {
    const f = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/healthworker/login') {
        const { email } = JSON.parse(String(init?.body)) as { email: string };
        return json({ user: staff(Number(email.match(/\d+/)![0])), portal: 'healthworker' });
      }
      if (url === '/api/auth/logout') return json({ ok: true });
      if (url === '/api/auth/me') return meStatus === 200 ? json({ user: meUser, portal: 'healthworker' }) : json({ error: { code: 'UNAUTHORIZED', message: 'x' } }, meStatus);
      return json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    });
    vi.stubGlobal('fetch', f);
    return f;
  }
  const login = (id: number, pw = PW) => useAuth.getState().login(`hw${id}@test.local`, pw, 'healthworker');

  it('explicit log out keeps unsynced changes encrypted; account switching hides them; the same account gets them back', async () => {
    stubAuth();
    await login(1);
    const queued = w();
    await queueWrite(queued);

    await useAuth.getState().logout();
    expect(await pendingWrites()).toEqual([]);
    expect(await rawAll('pendingWrites')).toHaveLength(1);
    expect((await rawAll('owners')).map((o) => o.userId)).toEqual([1]); // key kept: something is queued

    await login(2);
    expect(await pendingWrites()).toEqual([]);
    await useAuth.getState().logout();
    // Worker 2 had nothing queued: their wrapped key is forgotten on log out.
    expect((await rawAll('owners')).map((o) => o.userId)).toEqual([1]);

    await login(1);
    expect((await pendingWrites()).map((x) => x.clientUuid)).toEqual([queued.clientUuid]);
  });

  it('an expired or revoked session (401 on start-up) locks instead of wiping', async () => {
    stubAuth();
    await login(1);
    const queued = w();
    await queueWrite(queued);
    useAuth.setState({ status: 'loading' }); // app restart: the boot probe runs
    stubAuth(401);
    await useAuth.getState().fetchMe();
    expect(useAuth.getState().status).toBe('signedOut');
    expect(await rawAll('pendingWrites')).toHaveLength(1);
    expect(sessionStorage.getItem('peeksee-offline-key')).toBeNull();

    stubAuth();
    await login(1);
    expect((await pendingWrites()).map((x) => x.clientUuid)).toEqual([queued.clientUuid]);
  });

  it('a 401 seen while signed out also only locks', async () => {
    stubAuth();
    await login(1);
    await queueWrite(w());
    useAuth.setState({ status: 'signedOut' });
    useAuth.getState().markExpired();
    await vi.waitFor(async () => expect(sessionStorage.getItem('peeksee-offline-key')).toBeNull());
    expect(await rawAll('pendingWrites')).toHaveLength(1);
  });

  it("a tab whose key belongs to another account (cookie switched in another tab) is locked on reload", async () => {
    stubAuth();
    await login(1);
    await queueWrite(w());
    useAuth.setState({ status: 'loading', user: null });
    stubAuth(200, staff(2)); // the shared cookie now belongs to worker 2
    await useAuth.getState().fetchMe();
    expect(useAuth.getState().user?.id).toBe(2);
    expect(await pendingWrites()).toEqual([]); // worker 2 sees nothing of worker 1's
    expect(await rawAll('pendingWrites')).toHaveLength(1);
  });

  it('patients signing in on the device never open a staff queue', async () => {
    stubAuth();
    await login(1);
    await queueWrite(w());
    vi.stubGlobal(
      'fetch',
      vi.fn(() => json({ user: { id: 9, email: 'p@test.local', fullName: 'Pat', role: 'patient' }, portal: 'patient' })),
    );
    await useAuth.getState().login('p@test.local', PW, 'patient');
    expect(await pendingWrites()).toEqual([]);
    expect(await rawAll('pendingWrites')).toHaveLength(1);
  });
});
