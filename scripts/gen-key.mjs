// Generates a random hex key suitable for DB_KEY / JWT_SECRET.
// Usage: node scripts/gen-key.mjs
import { randomBytes } from 'node:crypto';

console.log(randomBytes(48).toString('hex'));
