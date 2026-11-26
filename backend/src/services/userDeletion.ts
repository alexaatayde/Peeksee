import type Database from 'better-sqlite3-multiple-ciphers';

/**
 * Permanent user deletion — only for accounts that never left a trace.
 *
 * Every table with a foreign key to users is found from the schema itself,
 * so a table added by a later migration is protected by default. Only the
 * short-lived tables below are cleared together with the user; any row in
 * any other table (audit history, patients, screenings, reports, consents,
 * appointments, ...) blocks the deletion and the account must be
 * deactivated instead. Nothing is ever cascaded.
 */
const TRANSIENT_TABLES = new Set(['sessions', 'email_verification_tokens', 'email_tokens', 'link_codes', 'email_outbox']);

const TABLE_LABELS: Record<string, string> = {
  audit_logs: 'activity history',
  patients: 'patient records',
  patient_registrations: 'a patient registration',
  screenings: 'screenings',
  ai_results: 'AI results',
  reports: 'reports',
  print_jobs: 'print jobs',
  consents: 'consent records',
  consent_notices: 'published consent notices',
  appointments: 'appointments',
};

/** Labels for a specific reference, where the table alone reads wrong. */
const COLUMN_LABELS: Record<string, string> = {
  'patients.user_id': 'a linked patient profile',
  'consents.user_id': 'consent records',
};

export interface UserReference {
  table: string;
  column: string;
}

export interface UserDependency {
  /** Plain-language name, e.g. "activity history". */
  label: string;
  count: number;
}

/** Every (table, column) pair that references users(id). */
export function userReferences(db: Database.Database): UserReference[] {
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as { name: string }[];
  const refs: UserReference[] = [];
  for (const { name } of tables) {
    const fks = db.pragma(`foreign_key_list("${name.replace(/"/g, '""')}")`) as { table: string; from: string }[];
    for (const fk of fks) if (fk.table === 'users') refs.push({ table: name, column: fk.from });
  }
  return refs;
}

const labelFor = ({ table, column }: UserReference) =>
  COLUMN_LABELS[`${table}.${column}`] ?? TABLE_LABELS[table] ?? table.replace(/_/g, ' ');

/** Records that prevent deleting this user (empty = deletion allowed). */
export function protectedDependencies(db: Database.Database, userId: number): UserDependency[] {
  const counts = new Map<string, number>();
  for (const ref of userReferences(db)) {
    if (TRANSIENT_TABLES.has(ref.table)) continue;
    const n = (
      db.prepare(`SELECT count(*) AS n FROM "${ref.table}" WHERE "${ref.column}" = ?`).get(userId) as { n: number }
    ).n;
    if (n > 0) counts.set(labelFor(ref), (counts.get(labelFor(ref)) ?? 0) + n);
  }
  return [...counts].map(([label, count]) => ({ label, count }));
}

/** "activity history and screenings" — for the 409 message. */
export function describeDependencies(deps: UserDependency[]): string {
  const labels = deps.map((d) => d.label);
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
}

export interface DeletedRows {
  /** Session ids that were removed (to cut their live sockets). */
  jtis: string[];
  /** Rows removed per short-lived table, e.g. { sessions: 2, email_tokens: 1 }. */
  removed: Record<string, number>;
}

/**
 * Removes the user's short-lived rows (sessions, email and link tokens,
 * queued emails) and then the account row itself, password hash included.
 * Call inside a transaction, after protectedDependencies() came back empty.
 * Foreign keys stay ON, so if anything protected slipped in, SQLite aborts.
 */
export function deleteUserRows(db: Database.Database, userId: number): DeletedRows {
  const jtis = (db.prepare(`SELECT jti FROM sessions WHERE user_id = ?`).all(userId) as { jti: string }[]).map(
    (r) => r.jti,
  );
  const removed: Record<string, number> = {};
  for (const { table, column } of userReferences(db)) {
    if (!TRANSIENT_TABLES.has(table)) continue;
    const n = db.prepare(`DELETE FROM "${table}" WHERE "${column}" = ?`).run(userId).changes;
    if (n > 0) removed[table] = (removed[table] ?? 0) + n;
  }
  db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
  return { jtis, removed };
}
