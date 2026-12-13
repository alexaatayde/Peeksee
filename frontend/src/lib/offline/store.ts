import { openDB, type IDBPDatabase } from 'idb';
import type { Patient } from '../types';
import {
  b64,
  clearPersistedSessionKey,
  decryptJson,
  deriveKek,
  deriveLegacyKey,
  encryptJson,
  generateDek,
  persistSessionKey,
  randomSalt,
  restoreSessionKey,
  unb64,
  unwrapDek,
  wrapDek,
  type SessionKey,
} from './crypto';

/**
 * Encrypted offline storage. IndexedDB holds ONLY (a) queued changes not yet
 * on PeekSee and (b) a small recent-record cache, all AES-GCM-encrypted with
 * the signed-in account's data key (see crypto.ts). Handling policy (audit
 * M3.1):
 *
 *  | Event                                   | Key            | Queued changes          | Record cache |
 *  |-----------------------------------------|----------------|-------------------------|--------------|
 *  | Sign-in (same account)                  | unlocked       | reopened, sync resumes  | kept         |
 *  | Sign-in (another account)               | its own key    | stay hidden, encrypted  | wiped        |
 *  | Session expiry / revocation / 401       | dropped        | kept, encrypted         | wiped        |
 *  | Reload in the same tab                  | restored       | kept                    | kept         |
 *  | Restart / new tab (no key)              | none           | kept, encrypted         | wiped        |
 *  | Explicit log out                        | dropped        | kept, encrypted (warned)| wiped        |
 *  | Discard (staff, audited on the server)  | –              | removed                 | –            |
 *  | Password reset elsewhere (key lost)     | new key        | unopenable → audited discard on review |
 *  | Another account's changes > 30 days old | –              | audited purge           | –            |
 *
 * Queued changes are never deleted on the device without a server audit
 * row, except by `wipeOfflineState` (tests / explicit full reset).
 */

const DB_NAME = 'peeksee-offline';
const DB_VERSION = 2;

/** Other accounts' queued changes older than this are purged (audited) when someone else signs in. */
export const FOREIGN_QUEUE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Sync state of a queued write (audit M3). Missing = 'pending' (writes
 * queued before M3). Only 'pending' writes are sent automatically; a
 * 'conflict' or 'failed' write stays on the device until staff retry it or
 * discard it from the Offline changes page.
 */
export type WriteStatus = 'pending' | 'conflict' | 'failed';

export interface WriteProblem {
  /** Server refusal code (CONFLICT, VERSION_UNKNOWN, INVALID, INCOMPLETE, DUPLICATE_EMAIL, NOT_FOUND, FORBIDDEN). */
  code: string;
  message: string;
  /** CONFLICT / VERSION_UNKNOWN: the record version now on the server. */
  serverVersion?: number;
  serverUpdatedAt?: string;
  /** Epoch ms when the server refused it. */
  at: number;
}

export interface PendingWrite {
  clientUuid: string;
  op: 'patient_create' | 'patient_update';
  data: Record<string, unknown>;
  updatedAt: string;
  createdAt: number;
  /** patient_update: patients.version of the record the worker edited (audit M3.1). */
  baseVersion?: number;
  /** M3-era base (one-second timestamp). Sent, but the server treats it as unverifiable. */
  baseUpdatedAt?: string;
  status?: WriteStatus;
  problem?: WriteProblem;
}

/** On-disk record: identifiers and ownership in plaintext, everything else encrypted. */
interface StoredRecord {
  encrypted: string;
  /** Staff user id that queued it (absent on pre-M3.1 records). */
  owner?: number;
  /** Which of the owner's data keys encrypted it. */
  keyId?: string;
  /** Epoch ms first saved / first seen (retention). */
  savedAt?: number;
}

/** One account's wrapped data key. */
interface OwnerRecord {
  userId: number;
  keyId: string;
  salt: string;
  wrapped: string;
  lastSeenAt: number;
}

/** Window event fired whenever the queue changes (sync status listens). */
export const QUEUE_CHANGED_EVENT = 'peeksee:offline-queue';

function queueChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(QUEUE_CHANGED_EVENT));
}

export function statusOf(write: PendingWrite): WriteStatus {
  return write.status ?? 'pending';
}

let dbPromise: Promise<IDBPDatabase> | null = null;
let session: SessionKey | null = null;

function db(): Promise<IDBPDatabase> {
  dbPromise ??= openDB(DB_NAME, DB_VERSION, {
    upgrade(database, oldVersion) {
      if (oldVersion < 1) {
        database.createObjectStore('pendingWrites', { keyPath: 'clientUuid' });
        database.createObjectStore('recentPatients', { keyPath: 'id' });
      }
      if (oldVersion < 2) database.createObjectStore('owners', { keyPath: 'userId' });
    },
  });
  return dbPromise;
}

export function hasSessionKey(): boolean {
  return session !== null;
}

/** The staff account whose queue this tab has open, if any. */
export function currentOwner(): number | null {
  return session?.ownerId ?? null;
}

async function getSession(): Promise<SessionKey | null> {
  if (session) return session;
  session = await restoreSessionKey();
  if (!session) {
    // No key in this tab (restart, new tab, signed out): the record cache is
    // unreadable and goes. Queued changes are KEPT, encrypted, for their owner.
    await clearRecentCache();
  }
  return session;
}

export async function getSessionKey(): Promise<CryptoKey | null> {
  return (await getSession())?.key ?? null;
}

/**
 * Sign-in: opens (or creates) this account's data key with its password.
 * Re-encrypts pre-M3.1 queued changes this password can open, and drops any
 * other account's record cache. Never touches other accounts' queues.
 */
export async function unlockOfflineState(userId: number, password: string): Promise<void> {
  const database = await db();
  const existing = (await database.get('owners', userId)) as OwnerRecord | undefined;
  let next: SessionKey | null = null;
  if (existing) {
    try {
      const key = await unwrapDek(await deriveKek(password, unb64(existing.salt)), existing.wrapped);
      next = { ownerId: userId, keyId: existing.keyId, key };
    } catch {
      // The password no longer opens the old key (reset by a SuperAdmin and
      // changed elsewhere). Those changes can't be read by anyone: they show
      // as "can't be opened" for an audited discard. Start a new key.
    }
  }
  if (!next) {
    const key = await generateDek();
    const salt = randomSalt();
    const keyId = crypto.randomUUID();
    const owner: OwnerRecord = { userId, keyId, salt: b64(salt), wrapped: await wrapDek(await deriveKek(password, salt), key), lastSeenAt: Date.now() };
    await database.put('owners', owner);
    next = { ownerId: userId, keyId, key };
  } else {
    await database.put('owners', { ...existing!, lastSeenAt: Date.now() });
  }
  session = next;
  await persistSessionKey(next);
  await migrateLegacyRecords(password, next);
  // Another account's record cache never survives a sign-in.
  const recents = (await database.getAll('recentPatients')) as (StoredRecord & { id: string })[];
  for (const r of recents) if (r.owner !== userId || r.keyId !== next.keyId) await database.delete('recentPatients', r.id);
  queueChanged();
}

/** Pre-M3.1 queued changes (fixed-salt key, no owner) that this password opens become this account's. */
async function migrateLegacyRecords(password: string, s: SessionKey): Promise<void> {
  const database = await db();
  const legacy = ((await database.getAll('pendingWrites')) as (StoredRecord & { clientUuid: string })[]).filter((r) => r.owner === undefined);
  if (legacy.length === 0) return;
  const legacyKey = await deriveLegacyKey(password);
  for (const r of legacy) {
    try {
      const write = await decryptJson<PendingWrite>(legacyKey, r.encrypted);
      await database.put('pendingWrites', await sealWrite(s, write, r.savedAt ?? write.createdAt));
    } catch {
      /* someone else's (or unreadable): left for its owner / retention */
    }
  }
}

/**
 * Ends this tab's access: session expiry, revocation, any 401, or log out.
 * The key leaves memory and sessionStorage and the record cache is wiped.
 * Queued changes stay encrypted on the device for the same account.
 * `forgetIfEmpty` (explicit log out): also removes the account's wrapped key
 * when it has nothing queued.
 */
export async function lockOfflineState(opts: { forgetIfEmpty?: boolean } = {}): Promise<void> {
  const owner = session?.ownerId ?? null;
  session = null;
  clearPersistedSessionKey();
  await clearRecentCache();
  if (opts.forgetIfEmpty && owner !== null) {
    try {
      const database = await db();
      const mine = ((await database.getAll('pendingWrites')) as StoredRecord[]).some((r) => r.owner === owner);
      if (!mine) await database.delete('owners', owner);
    } catch {
      /* storage unavailable */
    }
  }
  queueChanged();
}

/**
 * The tab's key must belong to the signed-in account (cookies are shared
 * across tabs, sessionStorage is not). A mismatch locks the store.
 */
export async function assertOwner(userId: number): Promise<void> {
  const s = await getSession();
  if (s && s.ownerId !== userId) await lockOfflineState();
}

/** After a password change in this app: re-wrap the same data key so the queue stays reachable. */
export async function rewrapOfflineKey(newPassword: string): Promise<void> {
  const s = await getSession();
  if (!s) return;
  const database = await db();
  const existing = (await database.get('owners', s.ownerId)) as OwnerRecord | undefined;
  if (!existing || existing.keyId !== s.keyId) return;
  const salt = randomSalt();
  await database.put('owners', { ...existing, salt: b64(salt), wrapped: await wrapDek(await deriveKek(newPassword, salt), s.key), lastSeenAt: Date.now() });
}

/** Full reset of the device's offline data (tests; not used on sign-out any more). */
export async function wipeOfflineState(): Promise<void> {
  session = null;
  clearPersistedSessionKey();
  try {
    const database = await db();
    await database.clear('pendingWrites');
    await database.clear('recentPatients');
    await database.clear('owners');
  } catch {
    /* storage unavailable */
  }
  queueChanged();
}

async function clearRecentCache(): Promise<void> {
  try {
    const database = await db();
    await database.clear('recentPatients');
  } catch {
    /* storage unavailable */
  }
}

async function sealWrite(s: SessionKey, write: PendingWrite, savedAt: number): Promise<StoredRecord & { clientUuid: string }> {
  return { clientUuid: write.clientUuid, owner: s.ownerId, keyId: s.keyId, savedAt, encrypted: await encryptJson(s.key, write) };
}

/** This account's records under its current key. */
async function ownRecords(s: SessionKey): Promise<(StoredRecord & { clientUuid: string })[]> {
  const database = await db();
  const all = (await database.getAll('pendingWrites')) as (StoredRecord & { clientUuid: string })[];
  return all.filter((r) => r.owner === s.ownerId && r.keyId === s.keyId);
}

/* ------------------------------------------------------ pending writes --- */

export async function queueWrite(write: PendingWrite): Promise<void> {
  const s = await getSession();
  if (!s) throw new Error('No offline session key');
  const database = await db();
  const prior = (await database.get('pendingWrites', write.clientUuid)) as StoredRecord | undefined;
  if (prior && (prior.owner !== s.ownerId || prior.keyId !== s.keyId)) throw new Error('This queued change belongs to another account');
  await database.put('pendingWrites', await sealWrite(s, write, prior?.savedAt ?? Date.now()));
  queueChanged();
}

/** Re-saves a queued write (new status / problem / version), still encrypted. */
export async function updateWrite(write: PendingWrite): Promise<void> {
  await queueWrite(write);
}

export async function getWrite(clientUuid: string): Promise<PendingWrite | null> {
  const s = await getSession();
  if (!s) return null;
  const database = await db();
  const r = (await database.get('pendingWrites', clientUuid)) as StoredRecord | undefined;
  if (!r || r.owner !== s.ownerId || r.keyId !== s.keyId) return null;
  try {
    return await decryptJson<PendingWrite>(s.key, r.encrypted);
  } catch {
    return null;
  }
}

/** The signed-in account's queued changes (never another account's). */
export async function pendingWrites(): Promise<PendingWrite[]> {
  const s = await getSession();
  if (!s) return [];
  const out: PendingWrite[] = [];
  for (const r of await ownRecords(s)) {
    try {
      out.push(await decryptJson<PendingWrite>(s.key, r.encrypted));
    } catch {
      /* tampered: listed by unreadableWrites */
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Removes a queued change of the signed-in account. Callers only do this
 * after the server applied it or recorded its discard.
 */
export async function removeWrite(clientUuid: string): Promise<void> {
  const s = await getSession();
  if (!s) return;
  const database = await db();
  const r = (await database.get('pendingWrites', clientUuid)) as StoredRecord | undefined;
  if (!r || r.owner !== s.ownerId) return;
  await database.delete('pendingWrites', clientUuid);
  queueChanged();
}

export interface OpaqueWrite {
  clientUuid: string;
  ownerId: number | null;
}

/** The signed-in account's queued changes that can't be opened (an older key, or damaged). */
export async function unreadableWrites(): Promise<OpaqueWrite[]> {
  const s = await getSession();
  if (!s) return [];
  const database = await db();
  const all = (await database.getAll('pendingWrites')) as (StoredRecord & { clientUuid: string })[];
  const out: OpaqueWrite[] = [];
  for (const r of all) {
    if (r.owner !== s.ownerId) continue;
    if (r.keyId !== s.keyId) {
      out.push({ clientUuid: r.clientUuid, ownerId: r.owner });
      continue;
    }
    try {
      await decryptJson(s.key, r.encrypted);
    } catch {
      out.push({ clientUuid: r.clientUuid, ownerId: r.owner });
    }
  }
  return out;
}

/** Other accounts' (or pre-M3.1 ownerless) queued changes past the retention period. Undated ones are dated now. */
export async function expiredForeignWrites(now = Date.now()): Promise<OpaqueWrite[]> {
  const s = await getSession();
  if (!s) return [];
  const database = await db();
  const all = (await database.getAll('pendingWrites')) as (StoredRecord & { clientUuid: string })[];
  const out: OpaqueWrite[] = [];
  for (const r of all) {
    if (r.owner === s.ownerId) continue;
    if (r.savedAt === undefined) {
      await database.put('pendingWrites', { ...r, savedAt: now });
      continue;
    }
    if (now - r.savedAt > FOREIGN_QUEUE_RETENTION_MS) out.push({ clientUuid: r.clientUuid, ownerId: r.owner ?? null });
  }
  return out;
}

/** Deletes opaque records after the server recorded their purge (sync.ts). */
export async function deleteOpaqueWrites(clientUuids: string[]): Promise<void> {
  const s = await getSession();
  if (!s) return;
  const database = await db();
  for (const id of clientUuids) {
    const r = (await database.get('pendingWrites', id)) as StoredRecord | undefined;
    // Never one of the signed-in account's readable changes.
    if (r && !(r.owner === s.ownerId && r.keyId === s.keyId)) await database.delete('pendingWrites', id);
  }
  queueChanged();
}

/** Pending updates for an existing patient (badge/conflict UI). */
export async function pendingWritesFor(patientId: string): Promise<PendingWrite[]> {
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
  const s = await getSession();
  if (!s) return;
  const database = await db();
  await database.put('recentPatients', { id: patient.id, owner: s.ownerId, keyId: s.keyId, encrypted: await encryptJson(s.key, patient) });
  // Keep the cache small (policy): evict the oldest beyond the limit.
  const all = (await database.getAllKeys('recentPatients')) as string[];
  if (all.length > RECENT_CACHE_LIMIT) {
    const excess = all.length - RECENT_CACHE_LIMIT;
    for (let i = 0; i < excess; i++) await database.delete('recentPatients', all[i]);
  }
}

async function readRecent(s: SessionKey, r: (StoredRecord & { id: string }) | undefined): Promise<Patient | null> {
  if (!r || r.owner !== s.ownerId || r.keyId !== s.keyId) return null;
  try {
    return await decryptJson<Patient>(s.key, r.encrypted);
  } catch {
    return null;
  }
}

export async function cachedPatient(id: string): Promise<Patient | null> {
  const s = await getSession();
  if (!s) return null;
  const database = await db();
  return readRecent(s, (await database.get('recentPatients', id)) as (StoredRecord & { id: string }) | undefined);
}

export async function allCachedPatients(): Promise<Patient[]> {
  const s = await getSession();
  if (!s) return [];
  const database = await db();
  const out: Patient[] = [];
  for (const r of (await database.getAll('recentPatients')) as (StoredRecord & { id: string })[]) {
    const p = await readRecent(s, r);
    if (p) out.push(p);
  }
  return out;
}
