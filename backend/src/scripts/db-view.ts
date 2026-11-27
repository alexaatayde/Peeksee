import '../loadEnv.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';

/**
 * Read-only SQLCipher inspection CLI (same openDatabase code as the app —
 * cipher = sqlcipher, key from .env, never printed):
 *   db:tables                       list every table with its row count
 *   db:show <table> [--limit N]     print a table's rows (default 50)
 *   db:shell "<SELECT ...>"         run ONE SELECT and print the result
 * Secret columns (passwords, hashes, tokens, outbox bodies, …) print as
 * [hidden]. The connection is opened read-only.
 */

const SECRET_COLUMN = /(password|passwd|pass$|secret|token|hash|salt|jti|body|key$)/i;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function maskSecrets(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(row)) {
      out[col] = SECRET_COLUMN.test(col) ? '[hidden]' : value;
    }
    return out;
  });
}

function fail(msg: string): never {
  console.error(`db-view: ${msg}`);
  process.exit(1);
}

function printRows(rows: Record<string, unknown>[]): void {
  console.log(`${rows.length} row${rows.length === 1 ? '' : 's'}`);
  if (rows.length > 0) console.table(maskSecrets(rows));
}

const sub = process.argv[2];
const args = process.argv.slice(3);

const config = loadConfig();
const db = openDatabase(config, { readonly: true });

switch (sub) {
  case 'tables': {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[];
    printRows(
      tables.map((t) => ({
        table: t.name,
        rows: (db.prepare(`SELECT count(*) AS n FROM "${t.name.replace(/"/g, '""')}"`).get() as { n: number }).n,
      })),
    );
    break;
  }

  case 'show': {
    const table = args[0];
    if (!table) fail('usage: npm run db:show -- <table> [--limit N]');
    if (!IDENTIFIER.test(table)) fail(`invalid table name "${table}"`);
    const exists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')`)
      .get(table);
    if (!exists) fail(`no table named "${table}" in sqlite_master`);

    const limitIdx = args.indexOf('--limit');
    let limit = 50;
    if (limitIdx !== -1) {
      const n = Number(args[limitIdx + 1]);
      if (!Number.isInteger(n) || n < 1 || n > 1000) fail('--limit must be an integer between 1 and 1000');
      limit = n;
    }
    console.log(`table: ${table} (showing up to ${limit} rows)`);
    printRows(db.prepare(`SELECT * FROM "${table}" LIMIT ?`).all(limit) as Record<string, unknown>[]);
    break;
  }

  case 'shell': {
    const sql = args.join(' ').trim();
    if (!sql) fail('usage: npm run db:shell -- "<SELECT ...>"');
    if (!/^(select|with)\b/i.test(sql)) fail('only a single SELECT statement is allowed');
    const stmt = db.prepare(sql);
    if (!stmt.readonly) fail('only a single SELECT statement is allowed');
    printRows(stmt.all() as Record<string, unknown>[]);
    break;
  }

  default:
    fail('usage: db:tables | db:show <table> [--limit N] | db:shell "<SELECT ...>"');
}

db.close();
