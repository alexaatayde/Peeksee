import fs from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { ApiError } from '../lib/ApiError.js';
import { writeTar } from '../lib/tar.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import {
  backupBusy,
  backupEntries,
  backupsDir,
  createBackup,
  lastRestoreResult,
  listBackups,
  pruneBackups,
  readManifest,
  restorePending,
  stageRestore,
  verifyBackup,
  type BackupManifest,
} from '../services/backupService.js';
import { getSchedule } from '../services/backupScheduler.js';
import { setMaintenance } from '../services/maintenance.js';
import { getJsonSetting, setJsonSetting } from '../services/systemSettings.js';
import { disconnectSessions } from '../socket/events.js';

/**
 * SuperAdmin Backup & Restore (Phase 5).
 *  - GET  /api/system/backups                history, schedule, free space, last restore
 *  - POST /api/system/backups                back up now (database always; images / PDFs optional)
 *  - POST /api/system/backups/:id/verify     re-check a stored backup
 *  - GET  /api/system/backups/:id/download   the backup as a .tar (contents stay encrypted)
 *  - POST /api/system/backups/:id/restore    typed confirmation → stage + sign everyone out + restart
 *  - PUT  /api/system/backups/schedule       daily automatic backup
 */

export const RESTORE_CONFIRMATION = 'RESTORE';

const createSchema = z.object({ images: z.boolean(), reports: z.boolean() }).strict();
const restoreSchema = z.object({ confirm: z.string() }).strict();
const scheduleSchema = z
  .object({
    enabled: z.boolean(),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM'),
    keep: z.union([z.literal(7), z.literal(14), z.literal(30)]),
  })
  .strict();
const emptyBodySchema = z.object({}).strict();

function summary(m: BackupManifest) {
  return {
    id: m.id,
    type: m.type,
    createdAt: m.createdAt,
    createdBy: m.createdBy,
    contents: m.contents,
    totalBytes: m.totalBytes,
    fileCount: m.files.length,
    latestMigration: m.database.latestMigration,
    rowCounts: m.database.rowCounts,
    verification: m.verification,
  };
}

export function createSystemBackupsRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
  requestRestart: (() => void) | undefined,
): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  const screeningLive = () =>
    Boolean(db.prepare(`SELECT 1 FROM screenings WHERE status = 'in_progress' AND updated_at >= datetime('now', '-15 minutes') LIMIT 1`).get());

  function overview() {
    let free: number | null = null;
    try {
      fs.mkdirSync(backupsDir(config), { recursive: true });
      const s = fs.statfsSync(backupsDir(config));
      free = s.bavail * s.bsize;
    } catch {
      /* unknown */
    }
    return {
      backups: listBackups(config).map(summary),
      schedule: getSchedule(db),
      lastAutoError: getJsonSetting<{ at: string; message: string }>(db, 'backup_last_auto_error'),
      freeBytes: free,
      busy: backupBusy(),
      restorePending: restorePending(config),
      lastRestore: lastRestoreResult(config),
      screeningInProgress: screeningLive(),
    };
  }

  router.get('/', ...superadminOnly, (_req, res) => {
    res.json(overview());
  });

  router.post('/', ...superadminOnly, validate(createSchema), asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createSchema>;
    try {
      const manifest = await createBackup(db, config, { type: 'manual', images: body.images, reports: body.reports, createdBy: req.user!.full_name });
      audit.log({
        actorId: req.user!.id,
        action: 'backup.created',
        entityType: 'backup',
        details: { id: manifest.id, type: 'manual', contents: manifest.contents, totalBytes: manifest.totalBytes, verified: manifest.verification.ok },
      });
      res.status(201).json({ backup: summary(manifest), ...overview() });
    } catch (err) {
      const e = err as ApiError;
      if (e.code !== 'BACKUP_BUSY') {
        audit.log({ actorId: req.user!.id, action: 'backup.failed', entityType: 'backup', details: { type: 'manual', code: e.code ?? 'ERROR', error: e.message } });
      }
      throw err;
    }
  }));

  router.post('/:id/verify', ...superadminOnly, validate(emptyBodySchema), (req, res) => {
    const manifest = verifyBackup(config, req.params.id);
    audit.log({ actorId: req.user!.id, action: 'backup.verified', entityType: 'backup', details: { id: manifest.id, ok: manifest.verification.ok } });
    res.json({ backup: summary(manifest) });
  });

  router.get('/:id/download', ...superadminOnly, asyncHandler(async (req, res) => {
    const entries = backupEntries(config, req.params.id);
    audit.log({ actorId: req.user!.id, action: 'backup.downloaded', entityType: 'backup', details: { id: req.params.id } });
    res.setHeader('Content-Type', 'application/x-tar');
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.id}.tar"`);
    res.setHeader('Cache-Control', 'no-store');
    await writeTar(res, entries);
    res.end();
  }));

  router.post('/:id/restore', ...superadminOnly, validate(restoreSchema), asyncHandler(async (req, res) => {
    const { confirm } = req.body as z.infer<typeof restoreSchema>;
    const manifest = readManifest(config, req.params.id); // 404 for unknown ids
    if (confirm !== RESTORE_CONFIRMATION) {
      throw new ApiError(400, 'CONFIRMATION_REQUIRED', `Type ${RESTORE_CONFIRMATION} to confirm the restore.`);
    }
    if (screeningLive()) {
      throw new ApiError(409, 'SCREENING_IN_PROGRESS', 'A screening is in progress on this unit. Restore when it is finished.');
    }
    const pending = await stageRestore(db, config, manifest.id, req.user!.full_name);
    pruneBackups(config, getSchedule(db).keep);

    // From here nothing may write to the database that is about to be replaced.
    setMaintenance('PeekSee is restoring a backup and will restart. Sign in again in a minute.');
    const jtis = (db.prepare(`SELECT jti FROM sessions WHERE revoked_at IS NULL`).all() as { jti: string }[]).map((r) => r.jti);
    db.prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE revoked_at IS NULL`).run();
    disconnectSessions(jtis);
    audit.log({
      actorId: req.user!.id,
      action: 'backup.restore_requested',
      entityType: 'backup',
      details: { id: manifest.id, preRestoreBackupId: pending.preRestoreBackupId, sessionsEnded: jtis.length },
    });
    setJsonSetting(db, 'restore_requested_at', pending.requestedAt);

    res.status(202).json({
      staged: true,
      backupId: manifest.id,
      preRestoreBackupId: pending.preRestoreBackupId,
      restarting: Boolean(requestRestart),
    });
    // Restart after the answer has gone out; the swap happens at start-up.
    if (requestRestart) setTimeout(requestRestart, 500).unref?.();
  }));

  router.put('/schedule', ...superadminOnly, validate(scheduleSchema), (req, res) => {
    const schedule = req.body as z.infer<typeof scheduleSchema>;
    setJsonSetting(db, 'backup_schedule', schedule);
    audit.log({ actorId: req.user!.id, action: 'backup.schedule_updated', entityType: 'backup', details: { ...schedule } });
    res.json(overview());
  });

  return router;
}
