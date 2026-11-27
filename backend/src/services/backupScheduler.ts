import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import type { AuditService } from './auditService.js';
import { backupBusy, createBackup, listBackups, pruneBackups, restorePending } from './backupService.js';
import { maintenanceReason } from './maintenance.js';
import { getJsonSetting, setJsonSetting } from './systemSettings.js';

/** Automatic daily backup (Backup & Restore → Automatic backups). */

export interface BackupSchedule {
  enabled: boolean;
  /** Local time "HH:MM". */
  time: string;
  /** Automatic backups kept (older ones are deleted; manual backups never are). */
  keep: 7 | 14 | 30;
}

export const DEFAULT_SCHEDULE: BackupSchedule = { enabled: false, time: '18:00', keep: 7 };

export function getSchedule(db: Database.Database): BackupSchedule {
  return { ...DEFAULT_SCHEDULE, ...(getJsonSetting<BackupSchedule>(db, 'backup_schedule') ?? {}) };
}

const localDay = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** Due when enabled, today's time has passed, and no automatic backup was made today after that time. */
export function dueForAutoBackup(schedule: BackupSchedule, lastAutomatic: Date | null, now = new Date()): boolean {
  if (!schedule.enabled) return false;
  const [h, m] = schedule.time.split(':').map(Number);
  const slot = new Date(now);
  slot.setHours(h, m, 0, 0);
  if (now < slot) return false;
  return !lastAutomatic || localDay(lastAutomatic) !== localDay(now) || lastAutomatic < slot;
}

export function startBackupScheduler(
  db: Database.Database,
  config: Pick<AppConfig, 'DATA_DIR' | 'DB_PATH' | 'DB_KEY'>,
  audit: AuditService,
  log: (msg: string, extra?: Record<string, unknown>) => void,
): { stop: () => void } {
  const tick = async () => {
    if (backupBusy() || maintenanceReason() || restorePending(config)) return;
    const schedule = getSchedule(db);
    const last = listBackups(config).find((b) => b.type === 'automatic');
    if (!dueForAutoBackup(schedule, last ? new Date(last.createdAt) : null)) return;
    try {
      const manifest = await createBackup(db, config, { type: 'automatic', images: true, reports: true, createdBy: null });
      const pruned = pruneBackups(config, schedule.keep);
      audit.log({ actorId: null, action: 'backup.created', entityType: 'backup', details: { id: manifest.id, type: 'automatic', totalBytes: manifest.totalBytes, pruned } });
      setJsonSetting(db, 'backup_last_auto_error', null);
      log('automatic backup created', { id: manifest.id, pruned: pruned.length });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setJsonSetting(db, 'backup_last_auto_error', { at: new Date().toISOString(), message });
      audit.log({ actorId: null, action: 'backup.failed', entityType: 'backup', details: { type: 'automatic', error: message } });
      log('automatic backup FAILED', { error: message });
    }
  };
  const timer = setInterval(() => void tick(), 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
