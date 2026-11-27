import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { clinicTodayRange, inRangeSql } from '../lib/clinicTime.js';
import { roleToPortal } from '../lib/jwt.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import type { CameraService } from '../services/camera/index.js';
import type { InferenceProvider } from '../services/inferenceService.js';
import type { PrinterProvider } from '../services/printerService.js';
import { summarizeActivity } from '../services/activityText.js';
import { getJsonSetting } from '../services/systemSettings.js';

/**
 * SuperAdmin system endpoints (docs/peeksee-superadmin-handoff). Phase 1:
 * the Dashboard overview. Every route here is SuperAdmin-only and bound to
 * the admin portal; admins and health workers get 403.
 */
export function createSystemRouter(
  db: Database.Database,
  config: AppConfig,
  camera: CameraService,
  inference: InferenceProvider,
  printer: PrinterProvider,
): Router {
  const router = Router();
  const { requireRole, requirePortal } = createAuthMiddleware(db, config);
  const superadminOnly = [requireRole('superadmin'), requirePortal('admin')];

  router.get(
    '/overview',
    ...superadminOnly,
    asyncHandler(async (_req, res) => {
      const [health, storage] = await Promise.all([readHealth(config, camera, inference, printer, db), readStorage(config)]);
      res.json({
        unitName: settingValue(db, 'unit_name') ?? firstFacilityName(db),
        kpis: readKpis(db, config.CLINIC_TIMEZONE),
        health,
        storage,
        lastBackupAt: settingValue(db, 'last_backup_at'),
        recentActivity: readRecentActivity(db, 4),
      });
    }),
  );

  return router;
}

/* ------------------------------------------------------------------ kpis --- */

function readKpis(db: Database.Database, tz: string) {
  // Clinic calendar day (audit M4), not UTC or the server OS zone.
  const today = clinicTodayRange(tz);
  const one = (sql: string, ...args: unknown[]): number => (db.prepare(sql).get(...args) as { n: number }).n;
  const staff = `role IN ('superadmin', 'admin', 'healthworker')`;

  const nowIso = new Date().toISOString();
  const sessionRoles = db
    .prepare(
      `SELECT DISTINCT u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.revoked_at IS NULL AND s.expires_at > ?`,
    )
    .all(nowIso) as { role: string }[];

  return {
    activeUsers: one(`SELECT count(*) AS n FROM users WHERE ${staff} AND status = 'active'`),
    admins: one(`SELECT count(*) AS n FROM users WHERE role = 'admin' AND status = 'active'`),
    healthWorkers: one(`SELECT count(*) AS n FROM users WHERE role = 'healthworker' AND status = 'active'`),
    inactiveUsers: one(`SELECT count(*) AS n FROM users WHERE ${staff} AND status = 'disabled'`),
    screeningsToday: one(`SELECT count(*) AS n FROM screenings WHERE ${inRangeSql('created_at')}`, today.start, today.end),
    eyesCapturedToday: one(
      `SELECT count(DISTINCT screening_id || '-' || eye) AS n FROM screening_images
       WHERE ${inRangeSql('captured_at')}`,
      today.start,
      today.end,
    ),
    pendingReview: one(`SELECT count(*) AS n FROM screenings WHERE status = 'pending_review'`),
    activeSessions: one(`SELECT count(*) AS n FROM sessions WHERE revoked_at IS NULL AND expires_at > ?`, nowIso),
    sessionPortals: new Set(sessionRoles.map((r) => roleToPortal(r.role)).filter(Boolean)).size,
  };
}

/* ---------------------------------------------------------------- health --- */

async function readHealth(
  config: AppConfig,
  camera: CameraService,
  inference: InferenceProvider,
  printer: PrinterProvider,
  db: Database.Database,
) {
  const sidecar = async () => {
    if (config.INFERENCE_MODE === 'mock') return { mode: config.INFERENCE_MODE, status: 'mock' as const };
    try {
      const result = await inference.health();
      return { mode: config.INFERENCE_MODE, status: result === 'ok' ? ('online' as const) : ('offline' as const) };
    } catch {
      return { mode: config.INFERENCE_MODE, status: 'offline' as const };
    }
  };
  const cameraHealth = async () => {
    try {
      const h = await camera.health();
      return { mode: h.mode, status: h.status };
    } catch {
      return { mode: config.HARDWARE_MODE, status: 'error' };
    }
  };
  const printerHealth = async () => {
    const lastJob = db
      .prepare(`SELECT status, created_at FROM print_jobs ORDER BY id DESC LIMIT 1`)
      .get() as { status: string; created_at: string } | undefined;
    // Device screen → Print test page (Phase 3).
    const lastTest = getJsonSetting<{ ok: boolean; at: string }>(db, 'printer_last_test');
    try {
      const h = await printer.health();
      return { mode: h.mode, available: h.available, lastJob: lastJob ?? null, lastTest };
    } catch {
      return { mode: config.PRINTER_MODE, available: false, lastJob: lastJob ?? null, lastTest };
    }
  };
  const [sidecarStatus, cameraStatus, printerStatus] = await Promise.all([sidecar(), cameraHealth(), printerHealth()]);
  return {
    api: 'online' as const,
    sidecar: sidecarStatus,
    // openDatabase only ever opens the file through SQLCipher with DB_KEY.
    database: { encrypted: Boolean(config.DB_KEY) },
    camera: cameraStatus,
    printer: printerStatus,
  };
}

/* --------------------------------------------------------------- storage --- */

function dirSize(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        /* removed while scanning */
      }
    }
  }
  return total;
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Disk capacity of the volume holding DATA_DIR (its nearest existing parent). */
async function diskTotal(dataDir: string): Promise<number | null> {
  let dir = path.resolve(dataDir);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  try {
    const stats = await fs.promises.statfs(dir);
    return stats.blocks * stats.bsize;
  } catch {
    return null;
  }
}

async function readStorage(config: AppConfig) {
  const onDisk = config.DATA_DIR !== ':tmp:';
  const filesBytes = onDisk
    ? dirSize(path.resolve(config.DATA_DIR, 'captures')) + dirSize(path.resolve(config.DATA_DIR, 'reports'))
    : 0;
  const dbOnDisk = !config.DB_PATH.startsWith('file:') && config.DB_PATH !== ':memory:';
  const databaseBytes = dbOnDisk
    ? fileSize(path.resolve(config.DB_PATH)) + fileSize(`${path.resolve(config.DB_PATH)}-wal`)
    : 0;
  return {
    filesBytes,
    databaseBytes,
    diskTotalBytes: onDisk ? await diskTotal(config.DATA_DIR) : null,
  };
}

/* ------------------------------------------------------- recent activity --- */

interface ActivityRow {
  id: number;
  action: string;
  entity_type: string | null;
  details: string | null;
  created_at: string;
  actor_name: string | null;
  actor_role: string | null;
  patient_code: string | null;
  target_email: string | null;
}

function readRecentActivity(db: Database.Database, limit: number) {
  const rows = db
    .prepare(
      `SELECT a.id, a.action, a.entity_type, a.details, a.created_at,
              u.full_name AS actor_name, u.role AS actor_role,
              p.patient_code, t.email AS target_email
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_id
       LEFT JOIN screenings s ON a.entity_type = 'screening' AND s.id = a.entity_id
       LEFT JOIN patients p ON p.id = CASE
         WHEN a.entity_type = 'patient' THEN a.entity_id
         WHEN a.entity_type = 'screening' THEN s.patient_id
         WHEN json_valid(a.details) THEN json_extract(a.details, '$.patientId')
       END
       LEFT JOIN users t ON a.entity_type = 'user' AND t.id = a.entity_id
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(limit) as ActivityRow[];
  return rows.map((row) => ({
    id: row.id,
    actor: row.actor_name ?? 'System',
    actorRole: row.actor_role,
    action: row.action,
    summary: summarizeActivity(row),
    createdAt: row.created_at,
  }));
}

/* -------------------------------------------------------------- settings --- */

function settingValue(db: Database.Database, key: string): string | null {
  return (db.prepare(`SELECT value FROM system_settings WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null;
}

function firstFacilityName(db: Database.Database): string | null {
  return (db.prepare(`SELECT name FROM facilities ORDER BY id LIMIT 1`).get() as { name: string } | undefined)?.name ?? null;
}
