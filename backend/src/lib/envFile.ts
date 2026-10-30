import fs from 'node:fs';
import { parse } from 'dotenv';

/**
 * Loads backend/.env for DEVELOPMENT, with override (values in the file win
 * over the shell, so a stale exported variable cannot silently change the
 * dev setup).
 *
 * PRODUCTION refuses the file: a Pi gets its settings only from
 * /etc/peeksee/peeksee.env (systemd EnvironmentFile). A leftover dev .env
 * would override them — including DB_KEY, which would open (or create) the
 * wrong database. Production is detected from the process environment
 * (systemd sets NODE_ENV=production) or from the file itself.
 */
export function loadBackendEnvFile(envPath: string, env: NodeJS.ProcessEnv = process.env): 'absent' | 'loaded' {
  if (!fs.existsSync(envPath)) return 'absent';
  const fileVars = parse(fs.readFileSync(envPath));
  if (env.NODE_ENV === 'production' || fileVars.NODE_ENV === 'production') {
    throw new Error(
      `Refusing to start: ${envPath} exists but NODE_ENV=production. ` +
        'In production all settings come from the systemd EnvironmentFile (/etc/peeksee/peeksee.env); ' +
        'a backend/.env would override them, including DB_KEY. Remove or rename the file, then restart.',
    );
  }
  for (const [key, value] of Object.entries(fileVars)) env[key] = value;
  return 'loaded';
}
