/**
 * Encrypted SQLCipher database backup (Increment 4).
 *
 * Opens the database with the key and runs VACUUM INTO — the backup file is
 * a valid SQLCipher database encrypted with the same key. Works while the
 * backend is running (SQLite's VACUUM INTO is safe against concurrent
 * readers/writers on a single-writer database).
 *
 *   node deploy/backup-db.mjs [output-path]
 *
 * DB_PATH/DB_KEY come from the environment (same .env as the backend).
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

const DB_PATH = process.env.DB_PATH ?? './data/peeksee.db';
const DB_KEY = process.env.DB_KEY ?? '';

if (!DB_KEY || DB_KEY.length < 16) {
  console.error('DB_KEY is required (>= 16 chars) — set it like the backend environment.');
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const outPath = process.argv[2] ?? path.join(path.dirname(DB_PATH), `backups`, `peeksee-${stamp}.db`);

const { default: Database } = await import('better-sqlite3-multiple-ciphers');
const db = new Database(DB_PATH);
try {
  db.pragma(`key = '${DB_KEY.replace(/'/g, "''")}'`);
  db.pragma('cipher = sqlcipher');
  db.prepare('SELECT count(*) FROM sqlite_master').get(); // prove the key

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await db.backup(outPath); // asynchronous backup API (VACUUM-based)
  console.log(`Backup written: ${outPath}`);
  console.log('Restore: stop the backend, replace the DB file, keep the same DB_KEY.');
} finally {
  db.close();
}
