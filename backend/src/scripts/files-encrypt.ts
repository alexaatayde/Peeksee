import '../loadEnv.js';
import fs from 'node:fs';
import { loadConfig } from '../config.js';
import { createFileVault, findPlaintextFiles } from '../lib/fileVault.js';

/**
 * One-off: encrypts patient files written before encryption at rest existed
 * (DATA_DIR/captures and DATA_DIR/reports). Idempotent — already encrypted
 * files are skipped. Each file is rewritten atomically (temp + rename).
 * Uses the same key handling as the database (derived from DB_KEY).
 *
 *   npm run files:encrypt            # encrypt
 *   npm run files:encrypt -- --check # only list plaintext files
 */
const config = loadConfig();
const vault = createFileVault({ ...config, NODE_ENV: 'development' }); // must read the plaintext ones
const plaintext = findPlaintextFiles(vault, config.DATA_DIR);
const checkOnly = process.argv.includes('--check');

console.log(`${plaintext.length} unencrypted patient file(s) under ${config.DATA_DIR}`);
if (checkOnly) {
  for (const f of plaintext) console.log(`  ${f}`);
  process.exit(plaintext.length > 0 ? 1 : 0);
}
let done = 0;
for (const file of plaintext) {
  vault.write(file, fs.readFileSync(file));
  done++;
}
console.log(`encrypted ${done} file(s)`);
