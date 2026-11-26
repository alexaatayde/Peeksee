import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { migrationFiles, openKeyed, SQLCIPHER_4 } from '../db/index.js';
import { ApiError } from '../lib/ApiError.js';
import { isEncryptedBytes } from '../lib/fileVault.js';
import { setSetting } from './systemSettings.js';

/**
 * Backup & Restore (SuperAdmin Phase 5).
 *
 * A backup is a folder in DATA_DIR/backups/<id>/:
 *   peeksee.db     — `VACUUM INTO` copy of the live database: a consistent
 *                    snapshot, encrypted with the SAME SQLCipher 4 key (the
 *                    file is unreadable without DB_KEY; no key is stored);
 *   captures/      — fundus images, Grad-CAM and their metadata (image files are
 *                    already AES-GCM encrypted by the file vault and are copied as-is);
 *   reports/       — report PDFs (already encrypted);
 *   manifest.json  — what is inside: SHA-256 + size of every file, schema
 *                    migrations, row counts, and the verification result.
 * A backup is built in a ".partial" folder and only renamed into place after
 * it has been verified, so a failed or interrupted backup never shows up.
 * The metadata lives with the backup (not in the database), so restoring an
 * older database does not lose the record of newer backups.
 *
 * Restore is two-step so the live database is never replaced under a running
 * connection: stageRestore() verifies the backup and stages a copy; the
 * swap happens at the next start (applyPendingRestore) before the database
 * is opened, with the current data moved to a rollback folder and put back if
 * anything fails.
 */

export type BackupType = 'manual' | 'automatic' | 'pre-restore';

export interface BackupFile {
  path: string; // relative to the backup folder, forward slashes
  size: number;
  sha256: string;
}

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface Verification {
  ok: boolean;
  at: string;
  checks: Check[];
}

export interface BackupManifest {
  format: 'peeksee-backup/1';
  id: string;
  type: BackupType;
  createdAt: string;
  createdBy: string | null;
  contents: { database: true; images: boolean; reports: boolean };
  database: { file: 'peeksee.db'; cipher: 'sqlcipher4'; migrations: string[]; latestMigration: string | null; rowCounts: Record<string, number> };
  files: BackupFile[];
  totalBytes: number;
  verification: Verification;
}

export const BACKUP_ID = /^peeksee-\d{8}-\d{6}-[a-f0-9]{4}$/;
const DB_FILE = 'peeksee.db';
const MANIFEST = 'manifest.json';
const COUNTED_TABLES = ['users', 'patients', 'screenings', 'consents', 'audit_logs'];

type BackupConfig = Pick<AppConfig, 'DATA_DIR' | 'DB_PATH' | 'DB_KEY'>;

export const backupsDir = (config: Pick<AppConfig, 'DATA_DIR'>) => path.join(config.DATA_DIR, 'backups');
const pendingMarker = (config: Pick<AppConfig, 'DATA_DIR'>) => path.join(config.DATA_DIR, 'restore-pending.json');
const resultFile = (config: Pick<AppConfig, 'DATA_DIR'>) => path.join(config.DATA_DIR, 'restore-result.json');
const stagingDir = (config: Pick<AppConfig, 'DATA_DIR'>) => path.join(config.DATA_DIR, '.restore-staged');

/** One backup or restore at a time (per process). */
let busy: string | null = null;
export const backupBusy = () => busy;

async function exclusive<T>(what: string, fn: () => Promise<T>): Promise<T> {
  if (busy) throw new ApiError(409, 'BACKUP_BUSY', `A ${busy} is already running. Try again when it finishes.`);
  busy = what;
  try {
    return await fn();
  } finally {
    busy = null;
  }
}

/* ---------------------------------------------------------------- helpers --- */

function sha256File(file: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Every regular file under dir, as paths relative to dir. */
function walk(dir: string, rel = ''): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else if (e.isFile() && !e.name.endsWith('.tmp')) out.push(r);
  }
  return out;
}

function copyTree(src: string, dst: string): void {
  for (const rel of walk(src)) {
    const target = path.join(dst, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(src, rel), target);
  }
}

function freeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

function newId(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `peeksee-${stamp}-${randomBytes(2).toString('hex')}`;
}

/** Opens a database file with this unit's key (read-only); null if the key doesn't fit. */
function openWithKey(file: string, key: string): Database.Database | null {
  try {
    return openKeyed(file, key, true, SQLCIPHER_4);
  } catch {
    return null;
  }
}

/** Backup made by this or an older build: every migration it applied is one this build knows. */
export function schemaCompatible(backupMigrations: string[], known: string[] = migrationFiles()): { ok: boolean; unknown: string[] } {
  const set = new Set(known);
  const unknown = backupMigrations.filter((m) => !set.has(m));
  return { ok: unknown.length === 0, unknown };
}

/* ----------------------------------------------------------- verification --- */

/** Checks a backup folder against its manifest and opens its database with the unit key. */
export function verifyFolder(dir: string, manifest: Pick<BackupManifest, 'files' | 'contents'>, dbKey: string): Verification {
  const checks: Check[] = [];
  let filesOk = true;
  let firstBad = '';
  for (const f of manifest.files) {
    const full = path.join(dir, f.path);
    if (!fs.existsSync(full) || fs.statSync(full).size !== f.size || sha256File(full) !== f.sha256) {
      filesOk = false;
      firstBad ||= f.path;
    }
  }
  checks.push({ name: 'Files match their checksums', ok: filesOk, detail: filesOk ? `${manifest.files.length} files` : `mismatch: ${firstBad}` });

  const dbFile = path.join(dir, DB_FILE);
  const head = fs.existsSync(dbFile) ? fs.readFileSync(dbFile).subarray(0, 16).toString('latin1') : '';
  checks.push({ name: 'Database is encrypted', ok: head.length === 16 && head !== 'SQLite format 3\0' });

  const db = fs.existsSync(dbFile) ? openWithKey(dbFile, dbKey) : null;
  checks.push({ name: "Opens with this unit's key", ok: db !== null, detail: db ? undefined : 'wrong key or not a SQLCipher database' });
  if (db) {
    try {
      const integrity = (db.pragma('integrity_check', { simple: true }) as string) ?? '';
      checks.push({ name: 'SQLite integrity check', ok: integrity === 'ok', detail: integrity === 'ok' ? undefined : integrity.slice(0, 200) });
      const fk = db.pragma('foreign_key_check') as unknown[];
      checks.push({ name: 'Foreign keys consistent', ok: fk.length === 0, detail: fk.length ? `${fk.length} broken references` : undefined });
      const migrations = (db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[]).map((r) => r.name);
      const compat = schemaCompatible(migrations);
      checks.push({
        name: 'Schema compatible with this PeekSee version',
        ok: compat.ok,
        detail: compat.ok ? migrations.at(-1) : `made by a newer version (${compat.unknown.join(', ')})`,
      });
    } catch (err) {
      checks.push({ name: 'Database readable', ok: false, detail: (err as Error).message });
    } finally {
      db.close();
    }
  }

  if (manifest.contents.images) {
    const images = manifest.files.filter((f) => f.path.startsWith('captures/') && !f.path.endsWith('.json'));
    const plain = images.filter((f) => {
      const full = path.join(dir, f.path);
      if (!fs.existsSync(full)) return true;
      const fd = fs.openSync(full, 'r');
      const b = Buffer.alloc(6);
      fs.readSync(fd, b, 0, 6, 0);
      fs.closeSync(fd);
      return !isEncryptedBytes(b);
    });
    checks.push({ name: 'Images are encrypted', ok: plain.length === 0, detail: plain.length ? `${plain.length} unencrypted` : `${images.length} images` });
  }
  return { ok: checks.every((c) => c.ok), at: new Date().toISOString(), checks };
}

/* ----------------------------------------------------------------- create --- */

export interface CreateOptions {
  type: BackupType;
  images: boolean;
  reports: boolean;
  createdBy: string | null;
}

export function createBackup(db: Database.Database, config: BackupConfig, opts: CreateOptions): Promise<BackupManifest> {
  return exclusive('backup', async () => createBackupUnlocked(db, config, opts));
}

async function createBackupUnlocked(db: Database.Database, config: BackupConfig, opts: CreateOptions): Promise<BackupManifest> {
  const root = backupsDir(config);
  fs.mkdirSync(root, { recursive: true });
  const id = newId();
  const partial = path.join(root, `.${id}.partial`);
  const finalDir = path.join(root, id);

  // Enough room? Estimate: database + selected file trees, plus 10%.
  const dirSize = (d: string) => walk(d).reduce((sum, r) => sum + fs.statSync(path.join(d, r)).size, 0);
  const estimate =
    (fs.existsSync(config.DB_PATH) ? fs.statSync(config.DB_PATH).size : 0) +
    (opts.images ? dirSize(path.join(config.DATA_DIR, 'captures')) : 0) +
    (opts.reports ? dirSize(path.join(config.DATA_DIR, 'reports')) : 0);
  const free = freeBytes(root);
  if (free !== null && free < estimate * 1.1) {
    throw new ApiError(507, 'BACKUP_NO_SPACE', `Not enough free space for a backup (needs about ${Math.ceil(estimate / 1e6)} MB).`);
  }

  try {
    fs.mkdirSync(partial);
    // Consistent snapshot, encrypted with the same key (verified below).
    db.prepare('VACUUM INTO ?').run(path.join(partial, DB_FILE));
    if (opts.images) copyTree(path.join(config.DATA_DIR, 'captures'), path.join(partial, 'captures'));
    if (opts.reports) copyTree(path.join(config.DATA_DIR, 'reports'), path.join(partial, 'reports'));

    const files: BackupFile[] = walk(partial).map((rel) => {
      const full = path.join(partial, rel);
      return { path: rel, size: fs.statSync(full).size, sha256: sha256File(full) };
    });
    const migrations = (db.prepare('SELECT name FROM schema_migrations ORDER BY name').all() as { name: string }[]).map((r) => r.name);
    const rowCounts: Record<string, number> = {};
    const snap = openWithKey(path.join(partial, DB_FILE), config.DB_KEY);
    if (snap) {
      for (const t of COUNTED_TABLES) rowCounts[t] = (snap.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
      snap.close();
    }
    const contents = { database: true as const, images: opts.images, reports: opts.reports };
    const verification = verifyFolder(partial, { files, contents }, config.DB_KEY);
    if (!verification.ok) {
      const failed = verification.checks.filter((c) => !c.ok).map((c) => c.name).join('; ');
      throw new ApiError(500, 'BACKUP_VERIFY_FAILED', `The backup did not pass verification (${failed}); it was discarded.`);
    }
    const manifest: BackupManifest = {
      format: 'peeksee-backup/1',
      id,
      type: opts.type,
      createdAt: new Date().toISOString(),
      createdBy: opts.createdBy,
      contents,
      database: { file: DB_FILE, cipher: 'sqlcipher4', migrations, latestMigration: migrations.at(-1) ?? null, rowCounts },
      files,
      totalBytes: files.reduce((sum, f) => sum + f.size, 0),
      verification,
    };
    fs.writeFileSync(path.join(partial, MANIFEST), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    fs.renameSync(partial, finalDir);
    setSetting(db, 'last_backup_at', manifest.createdAt);
    return manifest;
  } catch (err) {
    fs.rmSync(partial, { recursive: true, force: true });
    throw err;
  }
}

/* ------------------------------------------------------------ list / read --- */

export function readManifest(config: Pick<AppConfig, 'DATA_DIR'>, id: string): BackupManifest {
  if (!BACKUP_ID.test(id)) throw new ApiError(404, 'NOT_FOUND', 'Backup not found');
  const file = path.join(backupsDir(config), id, MANIFEST);
  if (!fs.existsSync(file)) throw new ApiError(404, 'NOT_FOUND', 'Backup not found');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as BackupManifest;
  } catch {
    throw new ApiError(422, 'BACKUP_INVALID', 'The backup manifest is unreadable');
  }
}

export function listBackups(config: Pick<AppConfig, 'DATA_DIR'>): BackupManifest[] {
  let names: string[];
  try {
    names = fs.readdirSync(backupsDir(config));
  } catch {
    return [];
  }
  const out: BackupManifest[] = [];
  for (const name of names.filter((n) => BACKUP_ID.test(n))) {
    try {
      out.push(readManifest(config, name));
    } catch {
      /* unreadable manifest: not listed */
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Re-checks a stored backup and records the result in its manifest. */
export function verifyBackup(config: BackupConfig, id: string): BackupManifest {
  const manifest = readManifest(config, id);
  const verification = verifyFolder(path.join(backupsDir(config), id), manifest, config.DB_KEY);
  const updated = { ...manifest, verification };
  fs.writeFileSync(path.join(backupsDir(config), id, MANIFEST), JSON.stringify(updated, null, 2), { mode: 0o600 });
  return updated;
}

export function backupEntries(config: Pick<AppConfig, 'DATA_DIR'>, id: string) {
  const manifest = readManifest(config, id);
  const dir = path.join(backupsDir(config), id);
  const files = [...manifest.files.map((f) => f.path), MANIFEST];
  return files.map((rel) => {
    const full = path.join(dir, rel);
    const st = fs.statSync(full);
    return { name: `${id}/${rel}`, file: full, size: st.size, mtime: st.mtime };
  });
}

/** Keeps the newest `keep` automatic backups (manual ones are never pruned) and the last 3 pre-restore ones. */
export function pruneBackups(config: Pick<AppConfig, 'DATA_DIR'>, keep: number): string[] {
  const all = listBackups(config);
  const remove = [
    ...all.filter((b) => b.type === 'automatic').slice(keep),
    ...all.filter((b) => b.type === 'pre-restore').slice(3),
  ];
  for (const b of remove) fs.rmSync(path.join(backupsDir(config), b.id), { recursive: true, force: true });
  return remove.map((b) => b.id);
}

/* ---------------------------------------------------------------- restore --- */

export interface PendingRestore {
  backupId: string;
  contents: BackupManifest['contents'];
  requestedBy: string;
  requestedAt: string;
  preRestoreBackupId: string;
}

export interface RestoreResult {
  ok: boolean;
  backupId: string;
  at: string;
  requestedBy: string;
  rollbackDir: string | null;
  error: string | null;
}

export const restorePending = (config: Pick<AppConfig, 'DATA_DIR'>) => fs.existsSync(pendingMarker(config));

export function lastRestoreResult(config: Pick<AppConfig, 'DATA_DIR'>): RestoreResult | null {
  try {
    return JSON.parse(fs.readFileSync(resultFile(config), 'utf8')) as RestoreResult;
  } catch {
    return null;
  }
}

/**
 * Verifies the backup, takes a pre-restore safety backup of the current data,
 * and stages copies for the swap at the next start. Never touches the live
 * database or files.
 */
export function stageRestore(db: Database.Database, config: BackupConfig, id: string, requestedBy: string): Promise<PendingRestore> {
  return exclusive('restore', async () => {
    if (restorePending(config)) throw new ApiError(409, 'RESTORE_PENDING', 'A restore is already waiting for the restart.');
    const verified = verifyBackup(config, id);
    if (!verified.verification.ok) {
      const failed = verified.verification.checks.filter((c) => !c.ok).map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ''}`);
      throw new ApiError(422, 'BACKUP_INVALID', `This backup can't be restored: ${failed.join('; ')}`);
    }
    // Safety net first: if the restored data turns out wrong, this brings today's data back.
    const pre = await createBackupUnlocked(db, config, {
      type: 'pre-restore',
      images: verified.contents.images,
      reports: verified.contents.reports,
      createdBy: requestedBy,
    });

    const src = path.join(backupsDir(config), id);
    const stage = stagingDir(config);
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    fs.copyFileSync(path.join(src, DB_FILE), path.join(stage, DB_FILE));
    if (verified.contents.images) copyTree(path.join(src, 'captures'), path.join(stage, 'captures'));
    if (verified.contents.reports) copyTree(path.join(src, 'reports'), path.join(stage, 'reports'));
    // The staged copy must still match the backup.
    const staged = verifyFolder(stage, verified, config.DB_KEY);
    if (!staged.ok) {
      fs.rmSync(stage, { recursive: true, force: true });
      throw new ApiError(500, 'RESTORE_STAGE_FAILED', 'Copying the backup for restore failed verification; nothing was changed.');
    }
    const pending: PendingRestore = {
      backupId: id,
      contents: verified.contents,
      requestedBy,
      requestedAt: new Date().toISOString(),
      preRestoreBackupId: pre.id,
    };
    fs.writeFileSync(pendingMarker(config), JSON.stringify(pending, null, 2), { mode: 0o600 });
    return pending;
  });
}

function moveIfExists(from: string, to: string): void {
  if (fs.existsSync(from)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }
}

/**
 * Start-up step (before the database is opened): applies a staged restore.
 * Current data → restore-rollback-<time>/, staged copy → live paths, then the
 * restored database is opened and checked, every session is revoked and the
 * restore is written to its audit log. Any failure moves the original data
 * back. Returns null when nothing was pending.
 */
export function applyPendingRestore(
  config: BackupConfig,
  log: (msg: string, extra?: Record<string, unknown>) => void = () => undefined,
): RestoreResult | null {
  if (!restorePending(config)) return null;
  const pending = JSON.parse(fs.readFileSync(pendingMarker(config), 'utf8')) as PendingRestore;
  const stage = stagingDir(config);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rollback = path.join(config.DATA_DIR, `restore-rollback-${stamp}`);
  const dbPath = path.resolve(config.DB_PATH);
  const trees = (['captures', 'reports'] as const).filter((t) => (t === 'captures' ? pending.contents.images : pending.contents.reports));
  const moved: { from: string; to: string }[] = [];
  const move = (from: string, to: string) => {
    if (fs.existsSync(from)) {
      moveIfExists(from, to);
      moved.push({ from, to });
    }
  };

  let result: RestoreResult;
  try {
    fs.mkdirSync(rollback, { recursive: true });
    for (const suffix of ['', '-wal', '-shm', '-journal']) move(`${dbPath}${suffix}`, path.join(rollback, `peeksee.db${suffix}`));
    for (const t of trees) move(path.join(config.DATA_DIR, t), path.join(rollback, t));

    move(path.join(stage, DB_FILE), dbPath);
    for (const t of trees) move(path.join(stage, t), path.join(config.DATA_DIR, t));

    const db = openKeyed(dbPath, config.DB_KEY, false, SQLCIPHER_4);
    if (!db) throw new Error("the restored database doesn't open with this unit's key");
    try {
      const integrity = db.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') throw new Error(`integrity check failed: ${String(integrity).slice(0, 120)}`);
      // Nobody stays signed in across a restore (sessions in the backup included).
      db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE revoked_at IS NULL`).run();
      db.prepare(`INSERT INTO audit_logs (actor_id, action, entity_type, details) VALUES (NULL, 'backup.restored', 'backup', ?)`).run(
        JSON.stringify({ backupId: pending.backupId, requestedBy: pending.requestedBy, requestedAt: pending.requestedAt, preRestoreBackupId: pending.preRestoreBackupId }),
      );
    } finally {
      db.close();
    }
    result = { ok: true, backupId: pending.backupId, at: new Date().toISOString(), requestedBy: pending.requestedBy, rollbackDir: rollback, error: null };
    log('restore applied', { backupId: pending.backupId, rollback });
  } catch (err) {
    // Put everything back exactly where it was.
    for (const m of [...moved].reverse()) {
      try {
        if (fs.existsSync(m.from)) fs.rmSync(m.from, { recursive: true, force: true });
        fs.renameSync(m.to, m.from);
      } catch {
        /* keep going: the rollback folder still holds the originals */
      }
    }
    result = {
      ok: false,
      backupId: pending.backupId,
      at: new Date().toISOString(),
      requestedBy: pending.requestedBy,
      rollbackDir: null,
      error: (err as Error).message,
    };
    log('restore FAILED — original data put back', { backupId: pending.backupId, error: result.error });
    // Only an EMPTY rollback folder is removed: if anything could not be moved
    // back, the originals are still in there and must not be deleted.
    try {
      fs.rmdirSync(rollback);
    } catch {
      result.rollbackDir = rollback;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(pendingMarker(config), { force: true });
  }
  fs.writeFileSync(resultFile(config), JSON.stringify(result, null, 2), { mode: 0o600 });
  return result;
}
