/**
 * Offline-cache encryption (policy: IndexedDB holds only pending writes and
 * a small recent-record cache, encrypted with WebCrypto AES-GCM).
 *
 * The key is derived from the user's password at sign-in (PBKDF2). The raw
 * key bytes are kept in sessionStorage so the cache survives a page reload
 * in the same tab, and are wiped on logout/session expiry together with the
 * stores themselves.
 */

const PBKDF2_ITERATIONS = 100_000;
const KEY_SALT = 'peeksee-offline-v1';
const SESSION_STORAGE_KEY = 'peeksee-offline-key';

function b64(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function unb64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function deriveSessionKey(password: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: new TextEncoder().encode(KEY_SALT), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    true, // extractable — the raw bytes persist per-tab in sessionStorage
    ['encrypt', 'decrypt'],
  );
}

/** Restores the per-tab key after a page reload (sessionStorage). */
export async function restoreSessionKey(): Promise<CryptoKey | null> {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    return crypto.subtle.importKey('raw', unb64(raw), 'AES-GCM', true, ['encrypt', 'decrypt']);
  } catch {
    return null;
  }
}

export async function persistSessionKey(key: CryptoKey): Promise<void> {
  const raw = await crypto.subtle.exportKey('raw', key);
  sessionStorage.setItem(SESSION_STORAGE_KEY, b64(new Uint8Array(raw as ArrayBuffer)));
}

export function clearPersistedSessionKey(): void {
  sessionStorage.removeItem(SESSION_STORAGE_KEY);
}

export async function encryptJson(key: CryptoKey, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return JSON.stringify({ iv: b64(iv), data: b64(new Uint8Array(ciphertext)) });
}

export async function decryptJson<T>(key: CryptoKey, payload: string): Promise<T> {
  const { iv, data } = JSON.parse(payload) as { iv: string; data: string };
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unb64(iv) },
    key,
    unb64(data),
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as T;
}
