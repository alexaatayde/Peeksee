import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Encryption at rest for patient files on the Pi: captured fundus images,
 * derived images (processed, Grad-CAM) and generated report PDFs.
 *
 * - Key: derived from DB_KEY (same secret and same handling as the SQLCipher
 *   database) with HKDF-SHA256 and a separate label, so the file key and the
 *   database key are different keys.
 * - Format: "PKENC" + version byte (1) + 12-byte IV + 16-byte GCM tag +
 *   ciphertext (AES-256-GCM).
 * - The file's base name is authenticated (GCM additional data), so an
 *   encrypted file cannot be swapped in under another name.
 * - Plaintext is never written: callers hand over bytes and get bytes back.
 *
 * Legacy plaintext files (written before encryption existed) are readable in
 * development only; production refuses them (run `npm run files:encrypt`).
 */

const MAGIC = Buffer.from('PKENC', 'ascii');
const VERSION = 1;
const HEADER_LEN = MAGIC.length + 1;
const IV_LEN = 12;
const TAG_LEN = 16;

export function deriveFileKey(dbKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(dbKey, 'utf8'), Buffer.from('peeksee-file-vault'), Buffer.from('aes-256-gcm:v1'), 32));
}

export function isEncryptedBytes(data: Buffer): boolean {
  return data.length >= HEADER_LEN && data.subarray(0, MAGIC.length).equals(MAGIC);
}

export function encryptBytes(plain: Buffer, key: Buffer, name: string): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name, 'utf8'));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

export function decryptBytes(blob: Buffer, key: Buffer, name: string): Buffer {
  if (!isEncryptedBytes(blob)) throw new Error('Not an encrypted PeekSee file');
  const version = blob[MAGIC.length];
  if (version !== VERSION) throw new Error(`Unsupported encrypted file version ${version}`);
  const iv = blob.subarray(HEADER_LEN, HEADER_LEN + IV_LEN);
  const tag = blob.subarray(HEADER_LEN + IV_LEN, HEADER_LEN + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(name, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(blob.subarray(HEADER_LEN + IV_LEN + TAG_LEN)), decipher.final()]);
}

export interface FileVault {
  /** Encrypts and writes atomically (temp file + rename in the same folder). */
  write(filePath: string, plain: Buffer): void;
  /** Reads and decrypts. Legacy plaintext: allowed outside production only. */
  read(filePath: string): Buffer;
  /** True when the file on disk is encrypted. */
  isEncrypted(filePath: string): boolean;
}

export function createFileVault(config: { DB_KEY: string; NODE_ENV?: string }): FileVault {
  const key = deriveFileKey(config.DB_KEY);
  const production = config.NODE_ENV === 'production';
  return {
    write(filePath, plain) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, encryptBytes(plain, key, path.basename(filePath)), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    },
    read(filePath) {
      const data = fs.readFileSync(filePath);
      if (isEncryptedBytes(data)) return decryptBytes(data, key, path.basename(filePath));
      if (production) {
        throw new Error(`Unencrypted patient file refused in production: ${path.basename(filePath)} — run "npm run files:encrypt"`);
      }
      return data;
    },
    isEncrypted(filePath) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const head = Buffer.alloc(HEADER_LEN);
        const n = fs.readSync(fd, head, 0, HEADER_LEN, 0);
        return isEncryptedBytes(head.subarray(0, n));
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}

/** Folders under DATA_DIR that hold patient files. */
export function patientFileDirs(dataDir: string): string[] {
  return [path.join(dataDir, 'captures'), path.join(dataDir, 'reports')];
}

/** Lists plaintext (legacy) files in the patient-file folders. */
export function findPlaintextFiles(vault: FileVault, dataDir: string): string[] {
  const out: string[] = [];
  for (const dir of patientFileDirs(dataDir)) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      // Capture metadata sidecars (*.json) hold no image data.
      if (!fs.statSync(full).isFile() || name.endsWith('.json') || name.endsWith('.tmp')) continue;
      if (!vault.isEncrypted(full)) out.push(full);
    }
  }
  return out;
}
