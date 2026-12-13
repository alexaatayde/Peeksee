import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3-multiple-ciphers';
import { openDatabase, openKeyed, SQLCIPHER_4 } from '../src/db/index.js';
import { createFileVault } from '../src/lib/fileVault.js';
import {
  applyPendingRestore,
  backupsDir,
  listBackups,
  pruneBackups,
  schemaCompatible,
  verifyFolder,
  type BackupManifest,
} from '../src/services/backupService.js';
import { dueForAutoBackup } from '../src/services/backupScheduler.js';
import { setMaintenance } from '../src/services/maintenance.js';
import { createTestContext, insertActiveUser, type TestContext, loginPath, deskAgent } from './helpers.js';

type Agent = ReturnType<typeof request.agent>;

async function signedIn(ctx: TestContext, email: string, password: string): Promise<Agent> {
  const agent = request.agent(ctx.app);
  const res = await agent.post(loginPath(email)).send({ email, password });
  expect(res.status, `login ${email}`).toBe(200);
  return agent;
}

function audits(db: Database.Database, action: string) {
  return db.prepare(`SELECT * FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as { actor_id: number | null; details: string | null }[];
}

async function setup(overrides: Parameters<typeof createTestContext>[0] = {}) {
  const ctx = await createTestContext(overrides);
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  return {
    ctx,
    sa: await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD),
    admin: await signedIn(ctx, 'admin@test.local', 'password-123'),
    hw: await signedIn(ctx, 'hw@test.local', 'password-123'),
  };
}

/** An encrypted capture file + a plain report file, like the real app writes. */
function writePatientFiles(ctx: TestContext, name: string) {
  const vault = createFileVault(ctx.config);
  vault.write(path.join(ctx.config.DATA_DIR, 'captures', `${name}.png`), Buffer.from(`image-${name}`));
  vault.write(path.join(ctx.config.DATA_DIR, 'reports', `${name}.pdf`), Buffer.from(`%PDF-${name}`));
}

const patientNames = (db: Database.Database) =>
  (db.prepare(`SELECT full_name FROM patients ORDER BY id`).all() as { full_name: string }[]).map((r) => r.full_name);

afterEach(() => setMaintenance(null));

/* ---------------------------------------------------------------- backup --- */

describe('Backups (/api/system/backups)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup();
    writePatientFiles(t.ctx, 'cap-1');
    await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'Before Backup', dob: '1950-01-01', gender: 'female' });
  });
  afterEach(() => t.ctx.cleanup());

  it('creates an encrypted, verified backup of the database, images and PDFs', async () => {
    const res = await t.sa.post('/api/system/backups').send({ images: true, reports: true });
    expect(res.status).toBe(201);
    const b = res.body.backup;
    expect(b).toMatchObject({ type: 'manual', createdBy: 'Super Admin', contents: { database: true, images: true, reports: true } });
    expect(b.verification.ok).toBe(true);
    expect(b.verification.checks.map((c: { name: string }) => c.name)).toEqual([
      'Files match their checksums',
      'Database is encrypted',
      "Opens with this unit's key",
      'SQLite integrity check',
      'Foreign keys consistent',
      'Schema compatible with this PeekSee version',
      'Images are encrypted',
    ]);
    expect(b.rowCounts.patients).toBe(1);
    expect(b.latestMigration).toBe('028_patient_registration_source.sql');

    const dir = path.join(backupsDir(t.ctx.config), b.id);
    const dbFile = path.join(dir, 'peeksee.db');
    // Encrypted: not readable without the key; readable with it; no plaintext inside.
    const plain = new Database(dbFile, { readonly: true });
    expect(() => plain.prepare('SELECT count(*) FROM sqlite_master').get()).toThrow(/not a database/i);
    plain.close();
    const keyed = openKeyed(dbFile, t.ctx.config.DB_KEY, true, SQLCIPHER_4)!;
    expect(patientNames(keyed)).toEqual(['Before Backup']);
    keyed.close();
    expect(fs.readFileSync(dbFile).includes('Before Backup')).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'captures', 'cap-1.png')).includes('image-cap-1')).toBe(false);

    // No key or secret anywhere in the manifest or the response.
    const manifest = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    for (const text of [manifest, JSON.stringify(res.body)]) {
      expect(text).not.toContain(t.ctx.config.DB_KEY);
      expect(text).not.toContain(t.ctx.config.JWT_SECRET);
    }
    // Dashboard "Last backup" and the audit log.
    expect((await t.sa.get('/api/system/overview')).body.lastBackupAt).toBe(b.createdAt);
    expect(JSON.parse(audits(t.ctx.db, 'backup.created')[0].details!)).toMatchObject({ id: b.id, type: 'manual', verified: true });
  });

  it('database-only backups leave images and PDFs out', async () => {
    const res = await t.sa.post('/api/system/backups').send({ images: false, reports: false });
    expect(res.body.backup.contents).toEqual({ database: true, images: false, reports: false });
    expect(res.body.backup.fileCount).toBe(1);
  });

  it('history lists backups newest first with size and verification', async () => {
    await t.sa.post('/api/system/backups').send({ images: true, reports: true });
    await new Promise((r) => setTimeout(r, 1100)); // ids carry the second
    await t.sa.post('/api/system/backups').send({ images: false, reports: false });
    const res = await t.sa.get('/api/system/backups');
    expect(res.body.backups).toHaveLength(2);
    expect(res.body.backups[0].contents.images).toBe(false);
    expect(res.body.backups[0].totalBytes).toBeGreaterThan(0);
    expect(res.body).toMatchObject({ busy: null, restorePending: false, lastRestore: null, schedule: { enabled: false, time: '18:00', keep: 7 } });
  });

  it('a corrupted backup fails verification and cannot be restored', async () => {
    const id = (await t.sa.post('/api/system/backups').send({ images: true, reports: true })).body.backup.id;
    const dbFile = path.join(backupsDir(t.ctx.config), id, 'peeksee.db');
    const bytes = fs.readFileSync(dbFile);
    bytes[bytes.length - 100] ^= 0xff;
    fs.writeFileSync(dbFile, bytes);

    const verify = await t.sa.post(`/api/system/backups/${id}/verify`).send({});
    expect(verify.body.backup.verification.ok).toBe(false);
    expect(verify.body.backup.verification.checks[0]).toMatchObject({ name: 'Files match their checksums', ok: false });

    const restore = await t.sa.post(`/api/system/backups/${id}/restore`).send({ confirm: 'RESTORE' });
    expect(restore.status).toBe(422);
    expect(restore.body.error.code).toBe('BACKUP_INVALID');
    expect(fs.existsSync(path.join(t.ctx.config.DATA_DIR, 'restore-pending.json'))).toBe(false);
    expect((await t.hw.get('/api/auth/me')).status).toBe(200); // nobody was signed out
  });

  it("a backup made with another unit's key is refused", async () => {
    const id = (await t.sa.post('/api/system/backups').send({ images: false, reports: false })).body.backup.id;
    const dir = path.join(backupsDir(t.ctx.config), id);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as BackupManifest;
    const v = verifyFolder(dir, manifest, 'some-other-unit-key-0123456789');
    expect(v.ok).toBe(false);
    expect(v.checks.find((c) => c.name === "Opens with this unit's key")).toMatchObject({ ok: false });
  });

  it('a backup from a newer PeekSee version is refused (schema check)', () => {
    expect(schemaCompatible(['001_init.sql'], ['001_init.sql', '002_x.sql'])).toEqual({ ok: true, unknown: [] });
    expect(schemaCompatible(['001_init.sql', '099_future.sql'], ['001_init.sql'])).toEqual({ ok: false, unknown: ['099_future.sql'] });
  });

  it('download is a tar of the backup folder (contents still encrypted)', async () => {
    const created = (await t.sa.post('/api/system/backups').send({ images: true, reports: true })).body.backup;
    const res = await t.sa.get(`/api/system/backups/${created.id}/download`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/x-tar');
    expect(res.headers['content-disposition']).toContain(`${created.id}.tar`);
    const tar = res.body as Buffer;
    // Walk the ustar headers.
    const names: string[] = [];
    for (let off = 0; off + 512 <= tar.length; ) {
      const header = tar.subarray(off, off + 512);
      if (header.every((b) => b === 0)) break;
      expect(header.subarray(257, 262).toString()).toBe('ustar');
      const name = header.subarray(0, 100).toString().replace(/\0.*$/, '');
      const prefix = header.subarray(345, 500).toString().replace(/\0.*$/, '');
      const size = parseInt(header.subarray(124, 136).toString().replace(/\0.*$/, ''), 8);
      names.push(prefix ? `${prefix}/${name}` : name);
      off += 512 + Math.ceil(size / 512) * 512;
    }
    expect(names).toEqual(expect.arrayContaining([`${created.id}/peeksee.db`, `${created.id}/manifest.json`, `${created.id}/captures/cap-1.png`]));
    expect(tar.includes(Buffer.from(t.ctx.config.DB_KEY))).toBe(false);
    expect(audits(t.ctx.db, 'backup.downloaded')).toHaveLength(1);
  });

  it('unknown or malformed ids are 404 (no path traversal)', async () => {
    expect((await t.sa.get('/api/system/backups/peeksee-20990101-000000-abcd/download')).status).toBe(404);
    expect((await t.sa.get('/api/system/backups/..%2F..%2Fpeeksee.db/download')).status).toBe(404);
    expect((await t.sa.post('/api/system/backups/x/restore').send({ confirm: 'RESTORE' })).status).toBe(404);
  });

  it('automatic schedule: saved, validated, and due only after the daily time', async () => {
    const res = await t.sa.put('/api/system/backups/schedule').send({ enabled: true, time: '18:30', keep: 14 });
    expect(res.status).toBe(200);
    expect(res.body.schedule).toEqual({ enabled: true, time: '18:30', keep: 14 });
    expect((await t.sa.put('/api/system/backups/schedule').send({ enabled: true, time: '25:00', keep: 14 })).status).toBe(400);
    expect((await t.sa.put('/api/system/backups/schedule').send({ enabled: true, time: '18:30', keep: 9 })).status).toBe(400);

    const s = { enabled: true, time: '18:00', keep: 7 as const };
    const at = (h: number, m = 0, day = 2) => new Date(2026, 10, day, h, m);
    expect(dueForAutoBackup(s, null, at(17, 59))).toBe(false);
    expect(dueForAutoBackup(s, null, at(18, 0))).toBe(true);
    expect(dueForAutoBackup(s, at(18, 1), at(20))).toBe(false); // already ran today
    expect(dueForAutoBackup(s, at(18, 1, 1), at(18, 5))).toBe(true); // yesterday's
    expect(dueForAutoBackup({ ...s, enabled: false }, null, at(20))).toBe(false);
  });

  it('retention prunes old automatic backups only', () => {
    const root = backupsDir(t.ctx.config);
    fs.mkdirSync(root, { recursive: true });
    const make = (id: string, type: string, createdAt: string) => {
      fs.mkdirSync(path.join(root, id));
      fs.writeFileSync(path.join(root, id, 'manifest.json'), JSON.stringify({ id, type, createdAt, files: [], contents: {}, database: {}, verification: {} }));
    };
    for (let i = 1; i <= 4; i++) make(`peeksee-2026110${i}-180000-000${i}`, 'automatic', `2026-11-0${i}T10:00:00Z`);
    make('peeksee-20261001-120000-aaaa', 'manual', '2026-10-01T04:00:00Z');
    const removed = pruneBackups(t.ctx.config, 2);
    expect(removed).toEqual(['peeksee-20261102-180000-0002', 'peeksee-20261101-180000-0001']);
    expect(listBackups(t.ctx.config).map((b) => b.id)).toContain('peeksee-20261001-120000-aaaa');
  });

  it('rejects cross-origin backup and restore requests (CSRF guard)', async () => {
    expect((await t.sa.post('/api/system/backups').set('Origin', 'https://evil.example').send({ images: true, reports: true })).status).toBe(403);
    expect(listBackups(t.ctx.config)).toHaveLength(0);
  });

  it('403 for admin and healthworker (including download), 401 signed out', async () => {
    const id = (await t.sa.post('/api/system/backups').send({ images: false, reports: false })).body.backup.id;
    for (const agent of [t.admin, t.hw]) {
      expect((await agent.get('/api/system/backups')).status).toBe(403);
      expect((await agent.post('/api/system/backups').send({ images: true, reports: true })).status).toBe(403);
      expect((await agent.get(`/api/system/backups/${id}/download`)).status).toBe(403);
      expect((await agent.post(`/api/system/backups/${id}/verify`).send({})).status).toBe(403);
      expect((await agent.post(`/api/system/backups/${id}/restore`).send({ confirm: 'RESTORE' })).status).toBe(403);
      expect((await agent.put('/api/system/backups/schedule').send({ enabled: true, time: '18:00', keep: 7 })).status).toBe(403);
    }
    expect((await request(t.ctx.app).get(`/api/system/backups/${id}/download`)).status).toBe(401);
    expect(listBackups(t.ctx.config)).toHaveLength(1);
  });
});

/* ---------------------------------------------------------------- restore --- */

describe('Restore — end to end on an isolated temporary database', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup();
  });
  afterEach(() => {
    try {
      t.ctx.cleanup();
    } catch {
      /* already closed by the test */
    }
  });

  /** Simulates the process restart: close everything, run the start-up step, reopen. */
  function restartAndApply() {
    t.ctx.server.close();
    t.ctx.db.close();
    const result = applyPendingRestore(t.ctx.config);
    const db = openDatabase(t.ctx.config);
    return { result, db };
  }

  it('confirmation required; screenings block it; then: stage → read-only → restart → data is the backup’s, everyone signed out, rollback kept', async () => {
    writePatientFiles(t.ctx, 'cap-before');
    await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'In The Backup', dob: '1950-01-01', gender: 'female' });
    const backupId = (await t.sa.post('/api/system/backups').send({ images: true, reports: true })).body.backup.id;

    // Changes after the backup.
    await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'After The Backup', dob: '1960-01-01', gender: 'male' });
    fs.rmSync(path.join(t.ctx.config.DATA_DIR, 'captures', 'cap-before.png'));
    writePatientFiles(t.ctx, 'cap-after');

    // Typed confirmation.
    for (const confirm of ['', 'restore', 'yes']) {
      const res = await t.sa.post(`/api/system/backups/${backupId}/restore`).send({ confirm });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('CONFIRMATION_REQUIRED');
    }
    // No restore during a live screening.
    const userId = (t.ctx.db.prepare(`SELECT id FROM users WHERE email = 'hw@test.local'`).get() as { id: number }).id;
    const live = t.ctx.db.prepare(`INSERT INTO screenings (patient_id, operator_id, status) VALUES ((SELECT id FROM patients LIMIT 1), ?, 'in_progress')`).run(userId);
    expect((await t.sa.post(`/api/system/backups/${backupId}/restore`).send({ confirm: 'RESTORE' })).body.error.code).toBe('SCREENING_IN_PROGRESS');
    t.ctx.db.prepare(`UPDATE screenings SET status = 'cancelled' WHERE id = ?`).run(live.lastInsertRowid);

    // Stage it.
    const staged = await t.sa.post(`/api/system/backups/${backupId}/restore`).send({ confirm: 'RESTORE' });
    expect(staged.status).toBe(202);
    expect(staged.body).toMatchObject({ staged: true, backupId, restarting: false });
    const preRestoreId = staged.body.preRestoreBackupId as string;
    expect(listBackups(t.ctx.config).find((b) => b.id === preRestoreId)).toMatchObject({ type: 'pre-restore' });
    // Read-only from now on: every API call answers 503 (except health), sessions ended.
    const blocked = await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'Too Late', dob: '1970-01-01', gender: 'male' });
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe('MAINTENANCE');
    expect((await request(t.ctx.app).get('/api/health')).status).toBe(200);
    // The live data is untouched until the restart.
    expect(patientNames(t.ctx.db)).toEqual(['In The Backup', 'After The Backup']);
    expect(JSON.parse(audits(t.ctx.db, 'backup.restore_requested')[0].details!)).toMatchObject({ id: backupId, preRestoreBackupId: preRestoreId });

    // "Restart": the swap happens before the database opens.
    const { result, db } = restartAndApply();
    try {
      expect(result).toMatchObject({ ok: true, backupId, error: null, requestedBy: 'Super Admin' });
      expect(patientNames(db)).toEqual(['In The Backup']);
      expect(fs.existsSync(path.join(t.ctx.config.DATA_DIR, 'captures', 'cap-before.png'))).toBe(true);
      expect(fs.existsSync(path.join(t.ctx.config.DATA_DIR, 'captures', 'cap-after.png'))).toBe(false);
      expect(createFileVault(t.ctx.config).read(path.join(t.ctx.config.DATA_DIR, 'captures', 'cap-before.png')).toString()).toBe('image-cap-before');
      // Everyone signed out, including sessions that were live when the backup was taken.
      expect(db.prepare(`SELECT count(*) AS n FROM sessions WHERE revoked_at IS NULL`).get()).toEqual({ n: 0 });
      expect(JSON.parse(audits(db, 'backup.restored')[0].details!)).toMatchObject({ backupId, requestedBy: 'Super Admin' });
      // Rollback: the previous data is kept intact next to the live one.
      const rollbackDb = openKeyed(path.join(result!.rollbackDir!, 'peeksee.db'), t.ctx.config.DB_KEY, true, SQLCIPHER_4)!;
      expect(patientNames(rollbackDb)).toEqual(['In The Backup', 'After The Backup']);
      rollbackDb.close();
      expect(fs.existsSync(path.join(result!.rollbackDir!, 'captures', 'cap-after.png'))).toBe(true);
      // Nothing left pending; the outcome is recorded.
      expect(fs.existsSync(path.join(t.ctx.config.DATA_DIR, 'restore-pending.json'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(t.ctx.config.DATA_DIR, 'restore-result.json'), 'utf8')).ok).toBe(true);
      // The pre-restore backup is still listed (metadata lives with the backups, not in the DB).
      expect(listBackups(t.ctx.config).map((b) => b.id)).toEqual(expect.arrayContaining([backupId, preRestoreId]));
    } finally {
      db.close();
    }
  });

  it('a restore that fails at start-up puts the original data back', async () => {
    await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'Original', dob: '1950-01-01', gender: 'female' });
    const backupId = (await t.sa.post('/api/system/backups').send({ images: false, reports: false })).body.backup.id;
    await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'Newer', dob: '1950-01-01', gender: 'female' });
    expect((await t.sa.post(`/api/system/backups/${backupId}/restore`).send({ confirm: 'RESTORE' })).status).toBe(202);

    // The staged copy gets damaged before the restart (power loss, bad SD card…).
    const stagedDb = path.join(t.ctx.config.DATA_DIR, '.restore-staged', 'peeksee.db');
    fs.writeFileSync(stagedDb, Buffer.alloc(4096, 7));

    const { result, db } = restartAndApply();
    try {
      expect(result!.ok).toBe(false);
      expect(result!.error).toMatch(/key|not a database/i);
      expect(patientNames(db)).toEqual(['Original', 'Newer']); // untouched
      expect(fs.existsSync(path.join(t.ctx.config.DATA_DIR, 'restore-pending.json'))).toBe(false);
      expect(fs.existsSync(path.join(t.ctx.config.DATA_DIR, '.restore-staged'))).toBe(false);
    } finally {
      db.close();
    }
  });

  it('nothing pending: the start-up step does nothing', () => {
    expect(applyPendingRestore(t.ctx.config)).toBeNull();
  });
});

/* -------------------------------------------------------------- settings --- */

const SETTINGS = {
  sessionTimeoutMinutes: 30,
  minPasswordLength: 12,
  loginLockoutAttempts: 5,
  patientSignup: false,
  captureTimerSeconds: 180,
  captureShots: 1,
  autoPrintAfterRelease: false,
};
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('System Settings (/api/system/settings)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup();
  });
  afterEach(() => t.ctx.cleanup());

  const save = (settings: object = SETTINGS, branding: object = { name: 'Rural Health Unit 1', address: 'Poblacion, Lipa City' }) =>
    t.sa.put('/api/system/settings').send({ settings, branding });

  it('GET: editable defaults, branding, and read-only environment values without secrets', async () => {
    const res = await t.sa.get('/api/system/settings');
    expect(res.status).toBe(200);
    expect(res.body.settings).toEqual({
      sessionTimeoutMinutes: 60, minPasswordLength: 8, loginLockoutAttempts: 0, patientSignup: true,
      captureTimerSeconds: 150, captureShots: 3, autoPrintAfterRelease: false,
    });
    expect(res.body.environment).toMatchObject({ nodeEnv: 'test', unitCode: 'PK01', hardwareMode: 'mock' });
    const text = JSON.stringify(res.body);
    for (const secret of [t.ctx.config.DB_KEY, t.ctx.config.JWT_SECRET, t.ctx.config.SUPERADMIN_PASSWORD]) expect(text).not.toContain(secret);
  });

  it('save persists, is audit-logged with what changed, and takes effect', async () => {
    const res = await save();
    expect(res.status).toBe(200);
    expect(res.body.settings).toEqual(SETTINGS);
    expect(res.body.branding).toMatchObject({ name: 'Rural Health Unit 1', address: 'Poblacion, Lipa City', logo: null });
    const logged = JSON.parse(audits(t.ctx.db, 'settings.system_updated')[0].details!);
    expect(logged.changed.minPasswordLength).toEqual({ from: 8, to: 12 });
    expect(logged.branding).toEqual(['name', 'address']);

    // Session timeout → new sign-ins; shots and timer → screens via /api/meta.
    expect(t.ctx.config.JWT_EXPIRES_MINUTES).toBe(30);
    const meta = (await t.hw.get('/api/meta')).body;
    expect(meta).toMatchObject({ camera: { captureShots: 1 }, screening: { timerSeconds: 180 }, patientSignup: false });
    const login = await request(t.ctx.app).post(loginPath('admin@test.local')).send({ email: 'admin@test.local', password: 'password-123' });
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0];
    expect(cookie).toMatch(/Max-Age=1800/);
    // Dashboard subtitle uses the clinic name.
    expect((await t.sa.get('/api/system/overview')).body.unitName).toBe('Rural Health Unit 1');
  });

  it('password policy is enforced by the server', async () => {
    await save();
    const short = await t.sa.post('/api/users').send({ role: 'healthworker', email: 'short@test.local', password: 'eleven-char', fullName: 'Short Pw' });
    expect(short.status).toBe(400);
    expect(short.body.error.message).toBe('Password must be at least 12 characters');
    expect((await t.sa.post('/api/users').send({ role: 'healthworker', email: 'ok@test.local', password: 'twelve-chars', fullName: 'Ok Pw' })).status).toBe(201);
    const change = await t.hw.patch('/api/settings/password').send({ oldPassword: 'password-123', newPassword: 'short-pass' });
    expect(change.status).toBe(400);
  });

  it('patient self sign-up can be turned off (server-enforced)', async () => {
    await save();
    const res = await request(t.ctx.app).post('/api/auth/patient/signup').send({ fullName: 'P Q', email: 'p@test.local', password: 'a-long-password-1', dob: '1970-01-01', gender: 'male' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SIGNUP_DISABLED');
    // Staff sign-up is unaffected.
    expect((await request(t.ctx.app).post('/api/auth/healthworker/signup').send({ fullName: 'H W', email: 'h@test.local', password: 'a-long-password-1' })).status).not.toBe(403);
  });

  it('per-account lockout after failed sign-ins; other accounts and correct passwords are unaffected', async () => {
    await save({ ...SETTINGS, loginLockoutAttempts: 5 });
    const attempt = (email: string, password: string) => request(t.ctx.app).post(loginPath(email)).send({ email, password });
    for (let i = 0; i < 5; i++) expect((await attempt('hw@test.local', 'wrong')).status).toBe(401);
    const locked = await attempt('hw@test.local', 'password-123');
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    expect((await attempt('admin@test.local', 'password-123')).status).toBe(200); // same IP, other account
    expect(audits(t.ctx.db, 'auth.login_failed').some((a) => a.details?.includes('account_locked'))).toBe(true);
  });

  it('lockout is off until set', async () => {
    for (let i = 0; i < 12; i++) await request(t.ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'wrong' });
    expect((await request(t.ctx.app).post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' })).status).toBe(200);
  });

  it('logo: PNG/JPEG only, kept when omitted, removed with null', async () => {
    expect((await save(SETTINGS, { name: '', address: '', logo: { mime: 'image/png', b64: Buffer.from('not a png at all').toString('base64') } })).status).toBe(400);
    const ok = await save(SETTINGS, { name: '', address: '', logo: { mime: 'image/png', b64: PNG_1PX } });
    expect(ok.body.branding.logo).toEqual({ mime: 'image/png', b64: PNG_1PX });
    expect((await save(SETTINGS, { name: '', address: '' })).body.branding.logo).toEqual({ mime: 'image/png', b64: PNG_1PX });
    expect((await save(SETTINGS, { name: '', address: '', logo: null })).body.branding.logo).toBeNull();
    // Cleared name: the Dashboard falls back to the facility name again.
    expect((await t.sa.get('/api/system/settings')).body.branding.name).toBeNull();
  });

  it('validates with zod; "hold results for review" is not a setting', async () => {
    expect((await save({ ...SETTINGS, sessionTimeoutMinutes: 5 })).status).toBe(400);
    expect((await save({ ...SETTINGS, captureShots: 2 })).status).toBe(400);
    expect((await save({ ...SETTINGS, holdResultsForReview: false })).status).toBe(400);
    expect((await save(SETTINGS, { name: 'x'.repeat(121), address: '' })).status).toBe(400);
  });

  it('auto-print after release prints the patient sheet as a real print job', async () => {
    await save({ ...SETTINGS, minPasswordLength: 8, patientSignup: true, autoPrintAfterRelease: true });
    const patient = (await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'Print Me', dob: '1950-01-01', gender: 'female' })).body.patient;
    const s = (await t.hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' })).body.screening;
    await t.hw.post(`/api/screenings/${s.id}/capture`).send({ eye: 'od' });
    await t.hw.post(`/api/screenings/${s.id}/analyze`).send({ eye: 'od' });
    await t.hw.post(`/api/screenings/${s.id}/finish`);
    expect((await t.hw.post(`/api/screenings/${s.id}/release`)).status).toBe(200);
    await expect
      .poll(() => t.ctx.db.prepare(`SELECT pj.status, r.report_type FROM print_jobs pj JOIN reports r ON r.id = pj.report_id`).get(), { timeout: 5000 })
      .toEqual({ status: 'printed', report_type: 'patient_sheet' });
    expect(audits(t.ctx.db, 'report.printed').some((a) => a.details?.includes('"trigger":"auto"'))).toBe(true);
  });

  it('rejects cross-origin saves (CSRF guard)', async () => {
    expect((await t.sa.put('/api/system/settings').set('Origin', 'https://evil.example').send({ settings: SETTINGS, branding: { name: '', address: '' } })).status).toBe(403);
    expect(t.ctx.config.JWT_EXPIRES_MINUTES).toBe(60);
  });

  it('403 for admin and healthworker, 401 signed out', async () => {
    for (const agent of [t.admin, t.hw]) {
      expect((await agent.get('/api/system/settings')).status).toBe(403);
      expect((await agent.put('/api/system/settings').send({ settings: SETTINGS, branding: { name: '', address: '' } })).status).toBe(403);
    }
    expect((await request(t.ctx.app).get('/api/system/settings')).status).toBe(401);
  });
});
