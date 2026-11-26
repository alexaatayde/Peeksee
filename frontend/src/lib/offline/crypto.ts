/**
 * Offline-store encryption (WebCrypto AES-GCM; audit M3.1 key lifecycle).
 *
 * Each staff account on a device has its own random data key (DEK). Queued
 * changes and the recent-record cache are encrypted with it. The DEK is kept
 * on the device only wrapped (AES-GCM) by a key derived from the account's
 * password with PBKDF2 and a random per-account salt (the KEK). So:
 *  - only someone who signs in as that account (knows the password) can
 *    open its queue, on this device, after a reload or a restart;
 *  - another account's password derives a different KEK and opens nothing;
 *  - nothing is ever stored in plaintext.
 * While signed in, the raw DEK is kept in sessionStorage (this tab only) so a
 * page reload doesn't need the password again; it is removed on sign-out and
 * session expiry, and dies with the tab.
 */

const PBKDF2_ITERATIONS = 100_000;
/** Pre-M3.1 key: same password → same key on every account (fixed salt). Only used to migrate old queues. */
const LEGACY_KEY_SALT = 'peeksee-offline-v1';
const SESSION_STORAGE_KEY = 'peeksee-offline-key';

export function b64(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function unb64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, extractable: boolean): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt'],
  );
}

/** The pre-M3.1 key (fixed salt). Read-only use: opening old queues once, to re-encrypt them. */
export async function deriveLegacyKey(password: string): Promise<CryptoKey> {
  return pbkdf2(password, new TextEncoder().encode(LEGACY_KEY_SALT), false);
}

/** Kept for the crypto round-trip test and old call sites. */
export const deriveSessionKey = deriveLegacyKey;

export function randomSalt(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
}

/** Key-encryption key from the password and the account's salt (never stored). */
export async function deriveKek(password: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return pbkdf2(password, salt, false);
}

/** A fresh random data key for one account's offline store. */
export async function generateDek(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/** DEK wrapped by the KEK (ciphertext JSON, safe to store). */
export async function wrapDek(kek: CryptoKey, dek: CryptoKey): Promise<string> {
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', dek)) as ArrayBuffer);
  return encryptBytes(kek, raw);
}

/** Throws when the KEK is wrong (different password or account). */
export async function unwrapDek(kek: CryptoKey, wrapped: string): Promise<CryptoKey> {
  const raw = await decryptBytes(kek, wrapped);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

export interface SessionKey {
  ownerId: number;
  keyId: string;
  key: CryptoKey;
}

/** Restores this tab's unlocked key after a reload (sessionStorage). */
export async function restoreSessionKey(): Promise<SessionKey | null> {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ownerId?: unknown; keyId?: unknown; key?: unknown };
    // Pre-M3.1 entries (a bare key, no owner) are not trusted: sign in again.
    if (typeof parsed.ownerId !== 'number' || typeof parsed.keyId !== 'string' || typeof parsed.key !== 'string') return null;
    const key = await crypto.subtle.importKey('raw', unb64(parsed.key), 'AES-GCM', true, ['encrypt', 'decrypt']);
    return { ownerId: parsed.ownerId, keyId: parsed.keyId, key };
  } catch {
    return null;
  }
}

export async function persistSessionKey(session: SessionKey): Promise<void> {
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', session.key)) as ArrayBuffer);
  sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ ownerId: session.ownerId, keyId: session.keyId, key: b64(raw) }));
}

export function clearPersistedSessionKey(): void {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

async function encryptBytes(key: CryptoKey, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return JSON.stringify({ iv: b64(iv), data: b64(new Uint8Array(ciphertext)) });
}

async function decryptBytes(key: CryptoKey, payload: string): Promise<Uint8Array<ArrayBuffer>> {
  const { iv, data } = JSON.parse(payload) as { iv: string; data: string };
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(data)));
}

export async function encryptJson(key: CryptoKey, value: unknown): Promise<string> {
  return encryptBytes(key, new TextEncoder().encode(JSON.stringify(value)) as Uint8Array<ArrayBuffer>);
}

export async function decryptJson<T>(key: CryptoKey, payload: string): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await decryptBytes(key, payload))) as T;
}
