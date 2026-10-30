import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';

// Import this FIRST in every entry point, before anything reads process.env.
// Loads backend/.env, found relative to this file (src/ under tsx, dist/ under
// node), so it works from any working directory.
// override: true → values in .env win over variables already exported in the
// shell or OS. A missing file is fine (the Pi gets its env from systemd).
const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env');
config({ path: envPath, override: true });
