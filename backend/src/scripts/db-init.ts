import 'dotenv/config';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';

/** Creates the encrypted database and applies all pending migrations. */
const config = loadConfig();
const db = openDatabase(config);
const migrations = db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[];
console.log(`database ready at ${config.DB_PATH}`);
console.log(`applied migrations: ${migrations.map((m) => m.name).join(', ') || '(none)'}`);
db.close();
