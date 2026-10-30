import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import { patientUuidOf } from '../lib/publicIds.js';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';

/**
 * Activity Logs (Increment 4): the append-only audit feed with the Stitch
 * filters (timeline pills, sort) plus CSV export. Read-only — the audit_logs
 * table rejects UPDATE/DELETE at the database level.
 */

const ROLES = ['superadmin', 'admin'];

const querySchema = z.object({
  q: z.string().max(120).optional(),
  range: z.enum(['today', '7d', 'month']).optional(),
  sort: z.enum(['created', 'action', 'entity', 'patient']).default('created'),
  // z.coerce turns a missing param into NaN before `.default()` can act —
  // preprocess normalizes absent/empty params to undefined first.
  page: z.preprocess((v) => (v === undefined || v === '' ? undefined : Number(v)), z.number().int().min(1).default(1)),
  pageSize: z.preprocess((v) => (v === undefined || v === '' ? undefined : Number(v)), z.number().int().min(1).max(100).default(15)),
});

const ACTION_LABELS: Record<string, string> = {
  'patient.created': 'Patient Registered',
  'patient.updated': 'Patient Updated',
  'patient.verified': 'Patient Verified',
  'patient.deleted': 'Patient Archived',
  'screening.started': 'Diagnostic Eye Scan',
  'screening.completed': 'Screening Completed',
  'screening.released': 'Results Released',
  'patient.account_linked': 'Account Linked',
  'patient.email_reassigned': 'Email Reassigned',
  'screening.cancelled': 'Screening Cancelled',
  'ai.inference_completed': 'AI Inference',
  'report.generated': 'Screening Report Generated',
  'report.exported': 'Report Exported',
  'report.printed': 'Report Printed',
  'auth.login': 'Sign In',
  'auth.login_failed': 'Sign In Failed',
  'auth.portal_denied': 'Portal Access Denied',
};

function rangeWhere(range: string | undefined): string {
  if (range === 'today') return `date(a.created_at) = date('now', 'localtime')`;
  if (range === '7d') return `a.created_at >= datetime('now', '-7 days')`;
  if (range === 'month') return `a.created_at >= datetime('now', '-1 month')`;
  return '';
}

const SORT_SQL: Record<string, string> = {
  created: 'a.created_at DESC, a.id DESC',
  action: 'a.action COLLATE NOCASE ASC, a.id DESC',
  entity: 'a.entity_type COLLATE NOCASE ASC, a.entity_id DESC',
  // Patient ID (P001…) ascending; rows with no linked patient sink to the end.
  patient: 'p.patient_code IS NULL, p.patient_code ASC, a.created_at DESC, a.id DESC',
};

/**
 * Links each audit row to the patient it concerns: directly (patient rows),
 * through the screening, or via a patientId recorded in details.
 */
const FROM_SQL = `audit_logs a
  LEFT JOIN users u ON u.id = a.actor_id
  LEFT JOIN screenings s ON a.entity_type = 'screening' AND s.id = a.entity_id
  LEFT JOIN patients p ON p.id = CASE
    WHEN a.entity_type = 'patient' THEN a.entity_id
    WHEN a.entity_type = 'screening' THEN s.patient_id
    WHEN json_valid(a.details) THEN json_extract(a.details, '$.patientId')
  END`;

/** Patient references leave this server as UUIDs only (lib/publicIds). */
const PATIENT_DETAIL_KEYS = ['patientId', 'retiredRecordId', 'previousPatientId'];

function publicEntityId(db: Database.Database, entityType: string | null, entityId: number | null): number | string | null {
  return entityType === 'patient' ? patientUuidOf(db, entityId) : entityId;
}

function publicDetails(db: Database.Database, raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  const details = JSON.parse(raw) as Record<string, unknown>;
  for (const key of PATIENT_DETAIL_KEYS) {
    if (typeof details[key] === 'number') details[key] = patientUuidOf(db, details[key] as number);
  }
  return details;
}

function buildWhere(query: { q?: string; range?: string }): { sql: string; args: unknown[] } {
  const where: string[] = ['1=1'];
  const args: unknown[] = [];
  if (query.q) {
    where.push(
      `(a.action LIKE ? OR a.details LIKE ? OR a.entity_type LIKE ? OR u.full_name LIKE ? COLLATE NOCASE
        OR p.full_name LIKE ? COLLATE NOCASE OR p.patient_code LIKE ?)`,
    );
    const like = `%${query.q}%`;
    args.push(like, like, like, like, like, like);
  }
  where.push(rangeWhere(query.range));
  return { sql: where.filter(Boolean).join(' AND '), args };
}

export function createAuditLogsRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireRole } = createAuthMiddleware(db, config);

  router.get('/', requireRole(...ROLES), validate(querySchema, 'query'), (req, res) => {
    const query = req.query as unknown as z.infer<typeof querySchema>;
    const where = buildWhere(query);

    const total = (db.prepare(`SELECT count(*) AS n FROM ${FROM_SQL} WHERE ${where.sql}`).get(...where.args) as { n: number }).n;
    const rows = db
      .prepare(
        `SELECT a.id, a.action, a.entity_type, a.entity_id, a.details, a.created_at,
                u.full_name AS actor_name, u.role AS actor_role,
                p.uuid AS patient_uuid, p.full_name AS patient_name, p.patient_code
         FROM ${FROM_SQL}
         WHERE ${where.sql}
         ORDER BY ${SORT_SQL[query.sort]}
         LIMIT ? OFFSET ?`,
      )
      .all(...where.args, query.pageSize, (query.page - 1) * query.pageSize) as {
      id: number;
      action: string;
      entity_type: string | null;
      entity_id: number | null;
      details: string | null;
      created_at: string;
      actor_name: string | null;
      actor_role: string | null;
      patient_uuid: string | null;
      patient_name: string | null;
      patient_code: string | null;
    }[];

    res.json({
      logs: rows.map((row) => ({
        id: row.id,
        action: row.action,
        label: ACTION_LABELS[row.action] ?? row.action,
        actor: row.actor_name ?? 'System',
        actorRole: row.actor_role,
        patient: row.patient_uuid !== null ? { id: row.patient_uuid, name: row.patient_name, code: row.patient_code } : null,
        entityType: row.entity_type,
        entityId: publicEntityId(db, row.entity_type, row.entity_id),
        details: publicDetails(db, row.details),
        createdAt: row.created_at,
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  /** CSV export (audit-logged). No PHI beyond identifiers already shown in the UI. */
  router.get('/export.csv', requireRole(...ROLES), validate(querySchema.omit({ page: true, pageSize: true }), 'query'), (req, res) => {
    const query = req.query as unknown as z.infer<typeof querySchema>;
    const where = buildWhere(query);
    const rows = db
      .prepare(
        `SELECT a.created_at, a.action, u.full_name AS actor_name, a.entity_type, a.entity_id, a.details
         FROM ${FROM_SQL}
         WHERE ${where.sql}
         ORDER BY a.created_at DESC, a.id DESC LIMIT 5000`,
      )
      .all(...where.args) as {
      created_at: string;
      action: string;
      actor_name: string | null;
      entity_type: string | null;
      entity_id: number | null;
      details: string | null;
    }[];

    const esc = (value: string): string => `"${value.replace(/"/g, '""')}"`;
    const lines = [
      ['Time/Date', 'Action', 'Actor', 'Entity Type', 'Entity ID', 'Details'].join(','),
      ...rows.map((row) =>
        [
          row.created_at,
          row.action,
          row.actor_name ?? 'System',
          row.entity_type ?? '',
          String(publicEntityId(db, row.entity_type, row.entity_id) ?? ''),
          row.details ? JSON.stringify(publicDetails(db, row.details)) : '',
        ]
          .map((cell) => esc(String(cell)))
          .join(','),
      ),
    ];
    audit.log({
      actorId: req.user!.id,
      action: 'audit.exported',
      entityType: 'audit_logs',
      details: { rows: rows.length, range: query.range ?? 'all' },
    });
    res
      .type('text/csv')
      .setHeader('Content-Disposition', `attachment; filename="peeksee-audit-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(lines.join('\r\n'));
  });

  return router;
}
