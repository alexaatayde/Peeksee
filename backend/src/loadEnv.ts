import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBackendEnvFile } from './lib/envFile.js';

// Import this FIRST in every entry point, before anything reads process.env.
// Development: loads backend/.env (found relative to this file: src/ under
// tsx, dist/ under node) and lets it override the shell. Production: refuses
// to start while backend/.env exists — see lib/envFile.ts. A missing file is
// fine (the Pi gets its env from systemd).
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env');
loadBackendEnvFile(envPath);
