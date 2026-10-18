import { post } from '../api';
import { pendingWrites, removeWrite } from './store';

/**
 * Sync engine: pushes queued writes to POST /api/sync with their idempotency
 * keys, retries with exponential backoff, and surfaces conflicts. The server
 * never applies a write twice (client UUID) and reports LWW conflicts that
 * the UI shows as a flag.
 */

const RETRY_DELAYS_MS = [5_000, 15_000, 45_000, 120_000];
const MAX_RETRIES = RETRY_DELAYS_MS.length;

interface SyncResult {
  clientUuid: string;
  ok: boolean;
  conflict?: boolean;
  patientId?: number;
  replayed?: boolean;
}

export interface SyncOutcome {
  synced: string[]; // clientUuids applied on the server
  conflicts: { clientUuid: string; patientId: number }[];
  failed: string[];
}

let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryCount = 0;
let syncing = false;
let listeners = new Set<(outcome: SyncOutcome | null) => void>();

export function onSyncOutcome(listener: (outcome: SyncOutcome | null) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(outcome: SyncOutcome | null): void {
  listeners.forEach((l) => l(outcome));
}

/** One sync pass; returns true when the queue is fully drained. */
export async function syncNow(): Promise<boolean> {
  if (syncing) return false;
  if (!navigator.onLine) return false;
  const writes = await pendingWrites();
  if (writes.length === 0) {
    retryCount = 0;
    emit(null);
    return true;
  }

  syncing = true;
  try {
    const res = await post<{ results: SyncResult[] }>('/api/sync', {
      writes: writes.map((w) => ({ clientUuid: w.clientUuid, op: w.op, data: w.data, updatedAt: w.updatedAt })),
    });
    const outcome: SyncOutcome = { synced: [], conflicts: [], failed: [] };
    for (const result of res.results) {
      if (result.ok) {
        await removeWrite(result.clientUuid);
        outcome.synced.push(result.clientUuid);
      } else if (result.conflict && result.patientId) {
        // LWW conflict: drop the write (the server copy wins) and flag it.
        await removeWrite(result.clientUuid);
        outcome.conflicts.push({ clientUuid: result.clientUuid, patientId: result.patientId });
      } else {
        outcome.failed.push(result.clientUuid);
      }
    }
    retryCount = 0;
    emit(outcome);
    return outcome.failed.length === 0;
  } catch {
    scheduleRetry();
    return false;
  } finally {
    syncing = false;
  }
}

function scheduleRetry(): void {
  if (retryTimer) return;
  const delay = RETRY_DELAYS_MS[Math.min(retryCount, RETRY_DELAYS_MS.length - 1)];
  retryCount = Math.min(retryCount + 1, MAX_RETRIES);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncNow();
  }, delay);
}

/** Boot the engine: sync when connectivity returns, retry with backoff. */
export function startSyncEngine(): void {
  window.addEventListener('online', () => {
    void syncNow();
  });
  // Initial pass (no-op when nothing is queued).
  void syncNow();
}
