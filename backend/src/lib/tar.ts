import fs from 'node:fs';
import type { Writable } from 'node:stream';

/**
 * Minimal POSIX ustar writer (no dependency) for backup downloads. Files are
 * streamed one after another; nothing is buffered whole in memory. Backup
 * contents are already encrypted, so the archive is not compressed.
 */

export interface TarEntry {
  /** Path inside the archive (forward slashes). */
  name: string;
  /** File on disk. */
  file: string;
  size: number;
  mtime: Date;
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

/** Splits long paths into ustar prefix (155) + name (100). */
function splitName(name: string): { prefix: string; base: string } {
  if (Buffer.byteLength(name) <= 100) return { prefix: '', base: name };
  const cut = name.lastIndexOf('/', 155);
  if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`Path too long for tar: ${name}`);
  return { prefix: name.slice(0, cut), base: name.slice(cut + 1) };
}

export function tarHeader(entry: Pick<TarEntry, 'name' | 'size' | 'mtime'>): Buffer {
  const h = Buffer.alloc(512, 0);
  const { prefix, base } = splitName(entry.name);
  h.write(base, 0, 100, 'utf8');
  h.write(octal(0o600, 8), 100, 8, 'ascii'); // mode
  h.write(octal(0, 8), 108, 8, 'ascii'); // uid
  h.write(octal(0, 8), 116, 8, 'ascii'); // gid
  h.write(octal(entry.size, 12), 124, 12, 'ascii');
  h.write(octal(Math.floor(entry.mtime.getTime() / 1000), 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii'); // checksum placeholder (spaces)
  h.write('0', 156, 1, 'ascii'); // regular file
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of h) sum += byte;
  h.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
  return h;
}

function write(out: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (out.write(chunk)) resolve();
    else {
      out.once('drain', resolve);
      out.once('error', reject);
    }
  });
}

/** Writes every entry, then the two zero blocks that end an archive. Does not end `out`. */
export async function writeTar(out: Writable, entries: TarEntry[]): Promise<void> {
  for (const entry of entries) {
    await write(out, tarHeader(entry));
    for await (const chunk of fs.createReadStream(entry.file)) await write(out, chunk as Buffer);
    const pad = (512 - (entry.size % 512)) % 512;
    if (pad) await write(out, Buffer.alloc(pad, 0));
  }
  await write(out, Buffer.alloc(1024, 0));
}
