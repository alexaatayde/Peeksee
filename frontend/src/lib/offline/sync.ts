import { create } from 'zustand';
import { ApiError, post } from '../api';
import {
  deleteOpaqueWrites,
  expiredForeignWrites,
  getWrite,
  pendingWrites,
  unreadableWrites,
  QUEUE_CHANGED_EVENT,
  removeWrite,
  statusOf,
  updateWrite,
  type PendingWrite,
  type WriteStatus,
} from './store';

/**
 * Sync engine (audit M3): pushes queued writes to POST /api/sync with their
 * idempotency keys.
 *  - Applied writes leave the queue.
 *  - A conflict or a refused write is KEPT on the device with its reason and
 *    is not sent again automatically; staff retry or discard it from the
 *    Offline changes page. Nothing is dropped silently.
 *  - A network failure or server error keeps the writes pending and retries
 *    with backoff.
 *  - 401/403 stops retrying (the session has ended); the writes stay queued.
 */

const RETRY_DELAYS_MS = [5_000, 15_000, 45_000, 120_000];

interface SyncResult {
  clientUuid: string;
  ok: boolean;
  conflict?: boolean;
  code?: string;
  error?: string;
  patientId?: string;
  serverVersion?: number;
  serverUpdatedAt?: string;
  replayed?: boolean;
}

export interface SyncOutcome {
  synced: string[]; // clientUuids applied on the server
  conflicts: { clientUuid: string; patientId: string }[];
  failed: string[];
}

/**
 * idle: nothing in flight. syncing: a pass is running. retrying: the last
 * pass could not reach PeekSee (network / server error), another is
 * scheduled. auth: the server refused the session.
 */
export type SyncPhase = 'idle' | 'syncing' | 'retrying' | 'auth';

export interface SyncState {
  phase: SyncPhase;
  pending: number;
  conflicts: number;
  failed: number;
  /** This account's queued changes that can't be opened any more (old key, audit M3.1). */
  unreadable: number;
  /** Epoch ms of the last pass that applied at least one write. */
  lastSyncedAt: number | null;
  lastSyncedCount: number;
  /** Epoch ms of the scheduled retry (phase 'retrying'). */
  nextRetryAt: number | null;
}

const INITIAL: SyncState = {
  phase: 'idle',
  pending: 0,
  conflicts: 0,
  failed: 0,
  unreadable: 0,
  lastSyncedAt: null,
  lastSyncedCount: 0,
  nextRetryAt: null,
};

export const useSyncState = create<SyncState>(() => ({ ...INITIAL }));

let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryCount = 0;
let syncing = false;
const listeners = new Set<(outcome: SyncOutcome | null) => void>();

export function onSyncOutcome(listener: (outcome: SyncOutcome | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(outcome: SyncOutcome | null): void {
  listeners.forEach((l) => l(outcome));
}

/** Re-reads the queue counts into the status store. */
export async function refreshCounts(): Promise<PendingWrite[]> {
  const writes = await pendingWrites();
  const unreadable = (await unreadableWrites()).length;
  const count = (s: WriteStatus) => writes.filter((w) => statusOf(w) === s).length;
  useSyncState.setState({ pending: count('pending'), conflicts: count('conflict'), failed: count('failed'), unreadable });
  return writes;
}

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  useSyncState.setState({ nextRetryAt: null });
}

function scheduleRetry(): void {
  if (retryTimer) return;
  const delay = RETRY_DELAYS_MS[Math.min(retryCount, RETRY_DELAYS_MS.length - 1)];
  retryCount = Math.min(retryCount + 1, RETRY_DELAYS_MS.length);
  useSyncState.setState({ phase: 'retrying', nextRetryAt: Date.now() + delay });
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncNow();
  }, delay);
}

/** One sync pass; returns true when nothing is left pending or needing attention. */
export async function syncNow(): Promise<boolean> {
  if (syncing) return false;
  const all = await refreshCounts();
  if (!navigator.onLine) return false;
  const writes = all.filter((w) => statusOf(w) === 'pending');
  if (writes.length === 0) {
    retryCount = 0;
    clearRetry();
    if (useSyncState.getState().phase !== 'auth') useSyncState.setState({ phase: 'idle' });
    emit(null);
    return all.length === 0;
  }

  syncing = true;
  let retryLater = false;
  clearRetry();
  useSyncState.setState({ phase: 'syncing' });
  try {
    let res: { results: SyncResult[] };
    try {
      res = await post<{ results: SyncResult[] }>('/api/sync', {
        writes: writes.map((w) => ({
          clientUuid: w.clientUuid,
          op: w.op,
          data: w.data,
          updatedAt: w.updatedAt,
          ...(w.baseVersion !== undefined ? { baseVersion: w.baseVersion } : {}),
          ...(w.baseUpdatedAt ? { baseUpdatedAt: w.baseUpdatedAt } : {}),
        })),
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // Session ended or not allowed: retrying won't help. Writes stay queued.
        useSyncState.setState({ phase: 'auth' });
      } else if (err instanceof ApiError && err.status === 400) {
        // The batch itself was refused: mark the writes so they stop blocking the queue.
        for (const w of writes) {
          await updateWrite({ ...w, status: 'failed', problem: { code: 'INVALID', message: err.message, at: Date.now() } });
        }
        useSyncState.setState({ phase: 'idle' });
      } else {
        // Network failure, timeout or server error: keep pending, retry later
        // (scheduled once this pass has released the lock, so "Retry now" works at once).
        retryLater = true;
      }
      await refreshCounts();
      return false;
    }

    const outcome: SyncOutcome = { synced: [], conflicts: [], failed: [] };
    const byUuid = new Map(writes.map((w) => [w.clientUuid, w]));
    for (const result of res.results) {
      const write = byUuid.get(result.clientUuid);
      if (!write) continue;
      if (result.ok) {
        await removeWrite(result.clientUuid);
        outcome.synced.push(result.clientUuid);
      } else if (result.conflict || result.code === 'CONFLICT' || result.code === 'VERSION_UNKNOWN') {
        // Never dropped: kept with the server's version so staff can review it.
        await updateWrite({
          ...write,
          status: 'conflict',
          problem: {
            code: result.code ?? 'CONFLICT',
            message: result.error ?? 'This record was changed on PeekSee after the offline edit',
            serverVersion: result.serverVersion,
            serverUpdatedAt: result.serverUpdatedAt,
            at: Date.now(),
          },
        });
        outcome.conflicts.push({ clientUuid: result.clientUuid, patientId: result.patientId ?? '' });
      } else {
        // Refused (validation, duplicate, record gone): not retried automatically.
        await updateWrite({
          ...write,
          status: 'failed',
          problem: { code: result.code ?? 'ERROR', message: result.error ?? 'PeekSee could not apply this change', at: Date.now() },
        });
        outcome.failed.push(result.clientUuid);
      }
    }
    retryCount = 0;
    useSyncState.setState({
      phase: 'idle',
      ...(outcome.synced.length > 0 ? { lastSyncedAt: Date.now(), lastSyncedCount: outcome.synced.length } : {}),
    });
    const left = await refreshCounts();
    emit(outcome);
    return left.length === 0;
  } finally {
    syncing = false;
    if (retryLater) scheduleRetry();
  }
}

/**
 * Sends a kept write again.
 *  - failed: unchanged. Safe because the server applies each client UUID once.
 *  - conflict with `applyOverVersion`: staff reviewed the current record and
 *    chose their offline values; the write is re-based on the record version
 *    they saw (patients.version), so it is refused again if the record
 *    changed since, even within the same second.
 */
export async function retryWrite(clientUuid: string, opts: { applyOverVersion?: number } = {}): Promise<void> {
  const write = await getWrite(clientUuid);
  if (!write) return;
  if (statusOf(write) === 'conflict' && opts.applyOverVersion === undefined) {
    throw new Error('Review the conflict before applying this change');
  }
  const next: PendingWrite = { ...write, status: 'pending', problem: undefined };
  if (statusOf(write) === 'conflict') {
    // The exact version the reviewer saw on screen.
    next.baseVersion = opts.applyOverVersion;
    delete next.baseUpdatedAt;
  }
  await updateWrite(next);
  if (useSyncState.getState().phase === 'auth') useSyncState.setState({ phase: 'idle' });
  await syncNow();
}

/**
 * Discards a kept write after staff confirmed it. The server records the
 * discard in the audit log first; if that fails (offline, session ended)
 * the write is kept and the error is thrown.
 */
export async function discardWrite(clientUuid: string): Promise<void> {
  const write = await getWrite(clientUuid);
  if (!write) return;
  const patientId = write.op === 'patient_update' && typeof write.data.id === 'string' ? write.data.id : undefined;
  await post('/api/sync/discard', {
    clientUuid: write.clientUuid,
    op: write.op,
    ...(patientId ? { patientId } : {}),
    reason: statusOf(write),
  });
  await removeWrite(clientUuid);
  await refreshCounts();
}

/** A staff shell mounted (fresh sign-in or reload): clear a stale 'auth' stop and try again. */
export function resumeSync(): void {
  if (useSyncState.getState().phase === 'auth') useSyncState.setState({ phase: 'idle' });
  void syncNow();
  void purgeExpiredForeignWrites().catch(() => {});
}

async function auditPurge(reason: 'retention' | 'unrecoverable', entries: { clientUuid: string; ownerId: number | null }[]): Promise<void> {
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    // The server records the purge first; only then is the device copy removed.
    await post('/api/sync/purge', { reason, entries: chunk });
    await deleteOpaqueWrites(chunk.map((e) => e.clientUuid));
  }
}

/**
 * Other accounts' queued changes past the retention period (e.g. an account
 * that was deactivated and can't sign in to recover them) are removed, with
 * an audit row naming their ids and owners. Nothing happens offline.
 */
export async function purgeExpiredForeignWrites(): Promise<number> {
  if (!navigator.onLine) return 0;
  const expired = await expiredForeignWrites();
  if (expired.length === 0) return 0;
  await auditPurge('retention', expired);
  return expired.length;
}

/**
 * This account's changes that no key can open any more (saved before a
 * password reset). Staff confirm on the Offline changes page; the server
 * records the purge before the device copy goes.
 */
export async function discardUnreadableWrites(): Promise<void> {
  const entries = await unreadableWrites();
  if (entries.length === 0) return;
  await auditPurge('unrecoverable', entries);
  await refreshCounts();
}

let started = false;

/** Boot the engine: sync when connectivity returns, retry with backoff. */
export function startSyncEngine(): void {
  if (started) return;
  started = true;
  window.addEventListener('online', () => {
    retryCount = 0;
    void syncNow();
  });
  window.addEventListener(QUEUE_CHANGED_EVENT, () => {
    void refreshCounts();
  });
  // Initial pass (no-op when nothing is queued).
  void syncNow();
}

/** Test hook: back to a fresh engine. */
export function resetSyncEngineForTests(): void {
  clearRetry();
  retryCount = 0;
  syncing = false;
  started = false;
  listeners.clear();
  useSyncState.setState({ ...INITIAL });
}
