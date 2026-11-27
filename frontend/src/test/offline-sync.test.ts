import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWrite, pendingWrites, queueWrite, unlockOfflineState, wipeOfflineState, type PendingWrite } from '../lib/offline/store';
import { discardWrite, resetSyncEngineForTests, retryWrite, syncNow, useSyncState } from '../lib/offline/sync';

/** Audit M3: the sync engine keeps conflicts and refusals, retries only
 *  network failures, never sends a write twice at once, and discards only
 *  after the server recorded it. */

const P = '7a7a7a7a-0000-4000-8000-000000000007';
const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

let n = 0;
function write(over: Partial<PendingWrite> = {}): PendingWrite {
  n += 1;
  return {
    clientUuid: `aaaaaaaa-bbbb-cccc-dddd-${String(n).padStart(12, '0')}`,
    op: 'patient_update',
    data: { id: P, fullName: 'Offline Name' },
    updatedAt: new Date().toISOString(),
    baseUpdatedAt: '2026-11-16 08:00:00',
    createdAt: Date.now() + n,
    ...over,
  };
}

type Handler = (body: { writes: Record<string, unknown>[] }) => Promise<Response>;
function stubSync(handler: Handler, discard: () => Promise<Response> = () => json({ ok: true })) {
  const f = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/sync') return handler(JSON.parse(String(init?.body)));
    if (url === '/api/sync/discard') return discard();
    return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
  });
  vi.stubGlobal('fetch', f);
  return f;
}
const syncBodies = (f: ReturnType<typeof stubSync>) =>
  f.mock.calls.filter(([u]) => String(u) === '/api/sync').map(([, i]) => JSON.parse(String(i?.body)) as { writes: Record<string, unknown>[] });

beforeEach(async () => {
  resetSyncEngineForTests();
  await unlockOfflineState(1, 'session-password-123');
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetSyncEngineForTests();
  await wipeOfflineState();
});

describe('offline sync engine (M3)', () => {
  it('applies queued writes, clears them and records the sync time', async () => {
    const w = write();
    await queueWrite(w);
    const f = stubSync((b) => json({ results: b.writes.map((x) => ({ clientUuid: x.clientUuid, ok: true, patientId: P })) }));
    expect(await syncNow()).toBe(true);
    expect(await pendingWrites()).toHaveLength(0);
    expect(useSyncState.getState()).toMatchObject({ phase: 'idle', pending: 0, lastSyncedCount: 1 });
    expect(useSyncState.getState().lastSyncedAt).not.toBeNull();
    // The base version travels with the edit (server-side conflict check).
    expect(syncBodies(f)[0].writes[0]).toMatchObject({ clientUuid: w.clientUuid, baseUpdatedAt: '2026-11-16 08:00:00' });
  });

  it('a network failure keeps the writes pending and schedules a retry', async () => {
    await queueWrite(write());
    stubSync(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(await syncNow()).toBe(false);
    expect(await pendingWrites()).toHaveLength(1);
    const s = useSyncState.getState();
    expect(s.phase).toBe('retrying');
    expect(s.pending).toBe(1);
    expect(s.nextRetryAt).toBeGreaterThan(Date.now());
  });

  it('a server error (500) is temporary too: kept and retried, not marked failed', async () => {
    await queueWrite(write());
    stubSync(() => json({ error: { code: 'INTERNAL', message: 'boom' } }, 500));
    await syncNow();
    expect((await pendingWrites())[0].status ?? 'pending').toBe('pending');
    expect(useSyncState.getState().phase).toBe('retrying');
  });

  it('keeps a conflicted edit with its reason and server version, and does not resend it automatically', async () => {
    const w = write();
    await queueWrite(w);
    const f = stubSync((b) =>
      json({
        results: b.writes.map((x) => ({
          clientUuid: x.clientUuid,
          ok: false,
          conflict: true,
          code: 'CONFLICT',
          error: 'changed',
          patientId: P,
          serverUpdatedAt: '2026-11-16T09:30:00Z',
        })),
      }),
    );
    expect(await syncNow()).toBe(false);
    const kept = await getWrite(w.clientUuid);
    expect(kept).toMatchObject({ status: 'conflict', problem: { code: 'CONFLICT', serverUpdatedAt: '2026-11-16T09:30:00Z' } });
    expect(kept?.data).toEqual(w.data); // offline values preserved
    expect(useSyncState.getState()).toMatchObject({ conflicts: 1, pending: 0, phase: 'idle' });

    await syncNow();
    expect(syncBodies(f)).toHaveLength(1); // not sent again
  });

  it('keeps a refused write as failed (no endless retry) while others in the batch sync', async () => {
    const bad = write({ op: 'patient_create', data: { fullName: 'Dup', dob: '1950-01-01', gender: 'male' } });
    const good = write();
    await queueWrite(bad);
    await queueWrite(good);
    const f = stubSync((b) =>
      json({
        results: b.writes.map((x) =>
          x.clientUuid === bad.clientUuid
            ? { clientUuid: x.clientUuid, ok: false, code: 'DUPLICATE_EMAIL', error: 'exists' }
            : { clientUuid: x.clientUuid, ok: true },
        ),
      }),
    );
    await syncNow();
    const left = await pendingWrites();
    expect(left.map((w) => w.clientUuid)).toEqual([bad.clientUuid]);
    expect(left[0]).toMatchObject({ status: 'failed', problem: { code: 'DUPLICATE_EMAIL' } });
    await syncNow();
    expect(syncBodies(f)).toHaveLength(1);
    expect(useSyncState.getState().failed).toBe(1);
  });

  it('retrying a refused write resends the same client UUID (server applies it once)', async () => {
    const w = write({ status: 'failed', problem: { code: 'NOT_FOUND', message: 'gone', at: 1 } });
    await queueWrite(w);
    const f = stubSync((b) => json({ results: b.writes.map((x) => ({ clientUuid: x.clientUuid, ok: true })) }));
    await retryWrite(w.clientUuid);
    expect(syncBodies(f)[0].writes.map((x) => x.clientUuid)).toEqual([w.clientUuid]);
    expect(await pendingWrites()).toHaveLength(0);
  });

  it('a conflict is only re-sent after review, re-based on the server version staff saw', async () => {
    const w = write({ status: 'conflict', problem: { code: 'CONFLICT', message: 'x', serverUpdatedAt: '2026-11-16T09:30:00Z', at: 1 } });
    await queueWrite(w);
    const f = stubSync((b) => json({ results: b.writes.map((x) => ({ clientUuid: x.clientUuid, ok: true })) }));
    await expect(retryWrite(w.clientUuid)).rejects.toThrow(/Review/);
    expect(syncBodies(f)).toHaveLength(0);

    await retryWrite(w.clientUuid, { applyOverVersion: 9 });
    expect(syncBodies(f)[0].writes[0]).toMatchObject({ clientUuid: w.clientUuid, baseVersion: 9 });
    expect(syncBodies(f)[0].writes[0]).not.toHaveProperty('baseUpdatedAt'); // re-based on a version, not a timestamp
    expect(await pendingWrites()).toHaveLength(0);
  });

  it('never runs two passes at once (no duplicate sends)', async () => {
    await queueWrite(write());
    let release: (r: Response) => void = () => {};
    const f = stubSync(() => new Promise<Response>((r) => (release = r)));
    const first = syncNow();
    await vi.waitFor(() => expect(syncBodies(f)).toHaveLength(1));
    expect(await syncNow()).toBe(false); // second call while the first is in flight
    const body = syncBodies(f)[0];
    release(new Response(JSON.stringify({ results: body.writes.map((x) => ({ clientUuid: x.clientUuid, ok: true })) }), { status: 200 }));
    await first;
    expect(syncBodies(f)).toHaveLength(1);
  });

  it('an ended session (401) stops retrying and keeps the writes', async () => {
    await queueWrite(write());
    stubSync(() => json({ error: { code: 'UNAUTHORIZED', message: 'Sign in' } }, 401));
    await syncNow();
    expect(await pendingWrites()).toHaveLength(1);
    expect(useSyncState.getState()).toMatchObject({ phase: 'auth', nextRetryAt: null, pending: 1 });
  });

  it('discards only after the server recorded it; a failed discard keeps the write', async () => {
    const w = write({ status: 'conflict', problem: { code: 'CONFLICT', message: 'x', at: 1 } });
    await queueWrite(w);
    const f = stubSync(
      () => json({ results: [] }),
      () => Promise.reject(new TypeError('Failed to fetch')),
    );
    await expect(discardWrite(w.clientUuid)).rejects.toThrow();
    expect(await getWrite(w.clientUuid)).not.toBeNull();

    stubSync(() => json({ results: [] }));
    await discardWrite(w.clientUuid);
    expect(await getWrite(w.clientUuid)).toBeNull();
    const call = (vi.mocked(fetch).mock.calls.find(([u]) => String(u) === '/api/sync/discard') ?? [])[1];
    expect(JSON.parse(String(call?.body))).toEqual({ clientUuid: w.clientUuid, op: 'patient_update', patientId: P, reason: 'conflict' });
    expect(f).toBeDefined();
  });

  it('conflict state survives a reload, still encrypted on disk', async () => {
    const w = write({ status: 'conflict', problem: { code: 'CONFLICT', message: 'x', at: 1 } });
    await queueWrite(w);
    vi.resetModules();
    const fresh = await import('../lib/offline/store');
    const after = await fresh.pendingWrites();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ clientUuid: w.clientUuid, status: 'conflict' });

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('peeksee-offline');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const raw = await new Promise<unknown>((resolve) => {
      const get = db.transaction('pendingWrites').objectStore('pendingWrites').get(w.clientUuid);
      get.onsuccess = () => resolve(get.result);
    });
    db.close();
    expect(JSON.stringify(raw)).not.toContain('Offline Name');
    expect(JSON.stringify(raw)).not.toContain('conflict');
  });
});
