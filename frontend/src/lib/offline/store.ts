import { openDB, type IDBPDatabase } from 'idb';
import type { Patient } from '../types';
import { clearPersistedSessionKey, decryptJson, encryptJson, restoreSessionKey } from './crypto';

/**
 * Encrypted offline storage (policy): IndexedDB holds ONLY (a) pending
 * unsynced writes and (b) a small recent-record cache. Everything is
 * AES-GCM-encrypted with the per-session key; the stores are wiped on
 * logout/session expiry and when no key is available (e.g. after a hard
 * reload of a fresh tab — stale ciphertext is unreadable and removed).
 */

const DB_NAME = 'peeksee-offline';
const DB_VERSION = 1;

export interface PendingWrite {
  clientUuid: string;
  op: 'patient_create' | 'patient_update';
  data: Record<string, unknown>;
  updatedAt: string;
  createdAt: number;
}

interface StoredValue {
  encrypted: string;
}

let dbPromise: Promise<IDBPDatabase> | null = null;
let sessionKey: CryptoKey | null = null;

function db(): Promise<IDBPDatabase> {
  dbPromise ??= openDB(DB_NAME, DB_VERSION, {
    upgrade(database) {
      database.createObjectStore('pendingWrites', { keyPath: 'clientUuid' });
      database.createObjectStore('recentPatients', { keyPath: 'id' });
    },
  });
  return dbPromise;
}

export function hasSessionKey(): boolean {
  return sessionKey !== null;
}

export async function getSessionKey(): Promise<CryptoKey | null> {
  if (sessionKey) return sessionKey;
  sessionKey = await restoreSessionKey();
  if (!sessionKey) {
    // No key → whatever is on disk is unreadable stale data. Per the
    // privacy policy it must not linger: wipe it.
    await wipeStores();
  }
  return sessionKey;
}

export async function setSessionKeyFromPassword(password: string): Promise<void> {
  const { deriveSessionKey, persistSessionKey } = await import('./crypto');
  const key = await deriveSessionKey(password);
  await persistSessionKey(key);
  sessionKey = key;
}

/** Logout / session expiry: key + stores are gone. */
export async function wipeOfflineState(): Promise<void> {
  sessionKey = null;
  clearPersistedSessionKey();
  await wipeStores();
}

export async function wipeStores(): Promise<void> {
  try {
    const database = await db();
    await database.clear('pendingWrites');
    await database.clear('recentPatients');
  } catch {
    /* storage unavailable */
  }
}

async function putEncrypted(store: 'pendingWrites' | 'recentPatients', key: CryptoKey, value: unknown): Promise<void> {
  const database = await db();
  const encrypted = await encryptJson(key, value);
  const record = { encrypted } as StoredValue & Record<string, unknown>;
  // Preserve the store keyPath fields in plaintext (clientUuid / patient id
  // are identifiers, not patient data).
  if (store === 'pendingWrites') {
    (record as unknown as { clientUuid: string }).clientUuid = (value as PendingWrite).clientUuid;
  } else {
    (record as unknown as { id: number }).id = (value as { id: number }).id;
  }
  await database.put(store, record);
}

async function getEncrypted<T>(store: 'pendingWrites' | 'recentPatients', key: CryptoKey, id: unknown): Promise<T | null> {
  const database = await db();
  const record = (await database.get(store, id as IDBValidKey)) as (StoredValue & { id?: unknown }) | undefined;
  if (!record) return null;
  try {
    return await decryptJson<T>(key, record.encrypted);
  } catch {
    return null; // unreadable (wrong key) → treated as absent
  }
}

/* ------------------------------------------------------ pending writes --- */

export async function queueWrite(write: PendingWrite): Promise<void> {
  const key = await getSessionKey();
  if (!key) throw new Error('No offline session key');
  await putEncrypted('pendingWrites', key, write);
}

export async function pendingWrites(): Promise<PendingWrite[]> {
  const key = await getSessionKey();
  if (!key) return [];
  const database = await db();
  const records = (await database.getAll('pendingWrites')) as StoredValue[];
  const out: PendingWrite[] = [];
  for (const record of records) {
    try {
      out.push(await decryptJson<PendingWrite>(key, record.encrypted));
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export async function removeWrite(clientUuid: string): Promise<void> {
  const database = await db();
  await database.delete('pendingWrites', clientUuid);
}

/** Pending updates for an existing patient (badge/conflict UI). */
export async function pendingWritesFor(patientId: number): Promise<PendingWrite[]> {
  const writes = await pendingWrites();
  return writes.filter((w) => w.op === 'patient_update' && w.data.id === patientId);
}

/** Pending offline registrations (merged into the patient list as rows). */
export async function pendingCreateWrites(): Promise<PendingWrite[]> {
  const writes = await pendingWrites();
  return writes.filter((w) => w.op === 'patient_create');
}

/* --------------------------------------------------- recent-record cache --- */

const RECENT_CACHE_LIMIT = 25;

export async function cachePatient(patient: Patient): Promise<void> {
  const key = await getSessionKey();
  if (!key) return;
  await putEncrypted('recentPatients', key, patient);
  // Keep the cache small (policy): evict the oldest beyond the limit.
  const database = await db();
  const all = (await database.getAllKeys('recentPatients')) as number[];
  if (all.length > RECENT_CACHE_LIMIT) {
    const excess = all.length - RECENT_CACHE_LIMIT;
    for (let i = 0; i < excess; i++) await database.delete('recentPatients', all[i]);
  }
}

export async function cachedPatient(id: number): Promise<Patient | null> {
  const key = await getSessionKey();
  if (!key) return null;
  return getEncrypted<Patient>('recentPatients', key, id);
}

export async function allCachedPatients(): Promise<Patient[]> {
  const key = await getSessionKey();
  if (!key) return [];
  const database = await db();
  const records = (await database.getAll('recentPatients')) as StoredValue[];
  const out: Patient[] = [];
  for (const record of records) {
    try {
      out.push(await decryptJson<Patient>(key, record.encrypted));
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}
