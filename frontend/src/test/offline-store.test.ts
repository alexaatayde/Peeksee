import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deriveSessionKey, encryptJson, decryptJson } from '../lib/offline/crypto';
import {
  cachePatient,
  cachedPatient,
  pendingCreateWrites,
  pendingWrites,
  pendingWritesFor,
  queueWrite,
  removeWrite,
  setSessionKeyFromPassword,
  wipeOfflineState,
} from '../lib/offline/store';
import type { Patient } from '../lib/types';

const P7 = '7a7a7a7a-0000-4000-8000-000000000007';

const PATIENT: Patient = {
  id: P7,
  patient_code: 'PK01-P0007',
  user_id: null,
  full_name: 'Cached Patient',
  dob: '1950-01-01',
  gender: 'female',
  phone: '+63 900 000 0000',
  email: null,
  address: null,
  status: 'active',
  verified_by: null,
  verified_at: null,
  created_at: '',
  updated_at: '',
};

describe('offline crypto', () => {
  it('encrypts and decrypts a roundtrip with AES-GCM', async () => {
    const key = await deriveSessionKey('test-password-123');
    const payload = { full_name: 'Secret Patient', dob: '1960-02-02' };
    const encrypted = await encryptJson(key, payload);
    // Ciphertext must not contain the plaintext.
    expect(encrypted).not.toContain('Secret Patient');
    expect(await decryptJson<typeof payload>(key, encrypted)).toEqual(payload);
  });
});

describe('offline store', () => {
  beforeEach(async () => {
    await setSessionKeyFromPassword('session-password-123');
  });
  afterEach(async () => {
    await wipeOfflineState();
  });

  it('queues pending writes and lists them by kind', async () => {
    await queueWrite({
      clientUuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeee0001',
      op: 'patient_create',
      data: { fullName: 'Offline One', dob: '1950-01-01', gender: 'male' },
      updatedAt: new Date().toISOString(),
      createdAt: Date.now(),
    });
    await queueWrite({
      clientUuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeee0002',
      op: 'patient_update',
      data: { id: P7, fullName: 'Updated Name' },
      updatedAt: new Date().toISOString(),
      createdAt: Date.now(),
    });
    expect((await pendingCreateWrites()).length).toBe(1);
    expect((await pendingWritesFor(P7)).length).toBe(1);
    const all = await pendingWrites();
    expect(all.length).toBe(2);
    await removeWrite('aaaaaaaa-bbbb-cccc-dddd-eeeeeeee0001');
    expect((await pendingWrites()).length).toBe(1);
  });

  it('stores patient records encrypted — plaintext never touches IndexedDB', async () => {
    await cachePatient(PATIENT);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('peeksee-offline');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const record = await new Promise<{ encrypted: string }>((resolve, reject) => {
      const tx = db.transaction('recentPatients', 'readonly');
      const get = tx.objectStore('recentPatients').get(P7);
      get.onsuccess = () => resolve(get.result as { encrypted: string });
      get.onerror = () => reject(get.error);
    });
    db.close();
    expect(JSON.stringify(record)).not.toContain('Cached Patient');
    // The API-level read decrypts it back.
    expect((await cachedPatient(P7))?.full_name).toBe('Cached Patient');
  });

  it('wipes everything on logout — no patient data remains', async () => {
    await queueWrite({
      clientUuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeee0003',
      op: 'patient_create',
      data: { fullName: 'Doomed', dob: '1950-01-01', gender: 'female' },
      updatedAt: new Date().toISOString(),
      createdAt: Date.now(),
    });
    await cachePatient(PATIENT);
    await wipeOfflineState();
    expect((await pendingWrites()).length).toBe(0);
    expect(await cachedPatient(P7)).toBeNull();
    // Raw IndexedDB check: stores exist but are empty.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('peeksee-offline');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const count = await new Promise<number>((resolve, reject) => {
      const tx = db.transaction('recentPatients', 'readonly');
      const req = tx.objectStore('recentPatients').count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    expect(count).toBe(0);
  });
});
