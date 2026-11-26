import { hkdfSync } from 'node:crypto';
import { decryptBytes, encryptBytes } from './fileVault.js';

/**
 * Small secrets (the SMTP password) stored in system_settings, encrypted with
 * AES-256-GCM on top of the encrypted database. The key is derived from
 * DB_KEY with its own HKDF label, so it differs from the file and database
 * keys. The name is authenticated, so a value can't be moved to another key.
 */

function secretKey(dbKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(dbKey, 'utf8'), Buffer.from('peeksee-settings-secrets'), Buffer.from('aes-256-gcm:v1'), 32));
}

export function encryptSecret(dbKey: string, name: string, plain: string): string {
  return encryptBytes(Buffer.from(plain, 'utf8'), secretKey(dbKey), name).toString('base64');
}

export function decryptSecret(dbKey: string, name: string, stored: string): string {
  return decryptBytes(Buffer.from(stored, 'base64'), secretKey(dbKey), name).toString('utf8');
}
