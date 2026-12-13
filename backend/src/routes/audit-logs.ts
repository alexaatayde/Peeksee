import { Router } from 'express';
import { z } from 'zod';
import type Database from 'better-sqlite3-multiple-ciphers';
import { patientUuidOf } from '../lib/publicIds.js';
import type { AppConfig } from '../config.js';
import { clinicDayRange, clinicTodayRange, inRangeSql } from '../lib/clinicTime.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AuditService } from '../services/auditService.js';
import {
  ACTION_CATEGORIES,
  ACTION_LABELS,
  activityOutcome,
  describeActivity,
  MY_ACTIVITY_CATEGORIES,
  myActivityCategoryOf,
} from '../services/activityText.js';

/**
 * Activity Logs (Increment 4): the append-only audit feed with the Stitch
 * filters (timeline pills, sort) plus CSV export. Read-only — the audit_logs
 * table rejects UPDATE/DELETE at the database level.
 */

const ROLES = ['superadmin', 'admin'];

const dateParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional();

const querySchema = z.object({
  q: z.string().max(120).optional(),
  range: z.enum(['today', '7d', 'month']).optional(),
  /** SuperAdmin Activity Logs filters (Phase 2). */
  user: z.string().max(120).optional(),
  action: z.enum(Object.keys(ACTION_CATEGORIES) as [string, ...string[]]).optional(),
  from: dateParam,
  to: dateParam,
  role: z.enum(['superadmin', 'admin', 'healthworker', 'patient']).optional(),
  sort: z.enum(['created', 'action', 'entity', 'patient']).default('created'),
  // z.coerce turns a missing param into NaN before `.default()` can act —
  // preprocess normalizes absent/empty params to undefined first.
  page: z.preprocess((v) => (v === undefined || v === '' ? undefined : Number(v)), z.number().int().min(1).default(1)),
  pageSize: z.preprocess((v) => (v === undefined || v === '' ? undefined : Number(v)), z.number().int().min(1).max(100).default(15)),
});


/** Quick ranges. "Today" is the clinic's calendar day (audit M4); 7d / month are rolling windows. */
function rangeWhere(range: string | undefined, tz: string): { sql: string; args: unknown[] } {
  if (range === 'today') {
    const today = clinicTodayRange(tz);
    return { sql: inRangeSql('a.created_at'), args: [today.start, today.end] };
  }
  if (range === '7d') return { sql: `a.created_at >= datetime('now', '-7 days')`, args: [] };
  if (range === 'month') return { sql: `a.created_at >= datetime('now', '-1 month')`, args: [] };
  return { sql: '', args: [] };
}

/**
 * My Activity (audit M6): the signed-in Health Worker's own entries only.
 * No user / role / actor parameter exists, so another worker's activity
 * can't be asked for; ownership is the session's user id, added server-side.
 */
const MY_CATEGORY_KEYS: [string, ...string[]] = ['other', ...Object.keys(MY_ACTIVITY_CATEGORIES)];
const myQuerySchema = z
  .object({
    q: z.string().trim().max(120).optional(),
    range: z.enum(['today', '7d', 'month']).optional(),
    category: z.enum(MY_CATEGORY_KEYS).optional(),
    from: dateParam,
    to: dateParam,
    page: querySchema.shape.page,
    pageSize: querySchema.shape.pageSize,
  })
  .strict();

const ALL_MY_ACTIONS = Object.values(MY_ACTIVITY_CATEGORIES).flatMap((c) => c.actions);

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
  LEFT JOIN users tu ON a.entity_type = 'user' AND tu.id = a.entity_id
  LEFT JOIN facilities tf ON a.entity_type = 'facility' AND tf.id = a.entity_id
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

type Filters = { q?: string; range?: string; user?: string; action?: string; from?: string; to?: string; role?: string };

function buildWhere(query: Filters, tz: string): { sql: string; args: unknown[] } {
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
  const range = rangeWhere(query.range, tz);
  where.push(range.sql);
  args.push(...range.args);
  if (query.user) {
    where.push(`(u.full_name LIKE ? COLLATE NOCASE OR u.email LIKE ? COLLATE NOCASE)`);
    args.push(`%${query.user}%`, `%${query.user}%`);
  }
  if (query.action) {
    const actions = ACTION_CATEGORIES[query.action];
    where.push(`a.action IN (${actions.map(() => '?').join(', ')})`);
    args.push(...actions);
  }
  // Dates are the clinic's calendar days (audit times are stored in UTC):
  // from = start of that clinic day, to = end of that clinic day.
  if (query.from) {
    where.push(`datetime(a.created_at) >= ?`);
    args.push(clinicDayRange(tz, query.from).start);
  }
  if (query.to) {
    where.push(`datetime(a.created_at) < ?`);
    args.push(clinicDayRange(tz, query.to).end);
  }
  if (query.role) {
    where.push('u.role = ?');
    args.push(query.role);
  }
  return { sql: where.filter(Boolean).join(' AND '), args };
}

export function createAuditLogsRouter(
  db: Database.Database,
  config: AppConfig,
  audit: AuditService,
): Router {
  const router = Router();
  const { requireRole, requireCapability, requirePortal } = createAuthMiddleware(db, config);

  /** GET /api/audit-logs/mine — My Activity (Health Worker portal). Newest first. */
  // Own activity names screenings and results: Doctor / Specialist only (D6).
  router.get('/mine', requireCapability('activity.own'), requirePortal('healthworker'), validate(myQuerySchema, 'query'), (req, res) => {
    const query = req.query as unknown as z.infer<typeof myQuerySchema>;
    // Shared filters (clinic-day today / from / to, M4), then ownership.
    const base = buildWhere({ range: query.range, from: query.from, to: query.to }, config.CLINIC_TIMEZONE);
    const where = [base.sql, 'a.actor_id = ?'];
    const args: unknown[] = [...base.args, req.user!.id];
    if (query.category === 'other') {
      where.push(`a.action NOT IN (${ALL_MY_ACTIONS.map(() => '?').join(', ')})`);
      args.push(...ALL_MY_ACTIONS);
    } else if (query.category) {
      const actions = MY_ACTIVITY_CATEGORIES[query.category].actions;
      where.push(`a.action IN (${actions.map(() => '?').join(', ')})`);
      args.push(...actions);
    }
    if (query.q) {
      // Action names and patient display IDs only (not raw details).
      where.push(`(a.action LIKE ? OR p.patient_code LIKE ?)`);
      args.push(`%${query.q}%`, `%${query.q}%`);
    }
    const sql = where.join(' AND ');
    const total = (db.prepare(`SELECT count(*) AS n FROM ${FROM_SQL} WHERE ${sql}`).get(...args) as { n: number }).n;
    const rows = db
      .prepare(
        `SELECT a.id, a.action, a.details, a.created_at, p.uuid AS patient_uuid, p.patient_code
         FROM ${FROM_SQL}
         WHERE ${sql}
         ORDER BY datetime(a.created_at) DESC, a.id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, query.pageSize, (query.page - 1) * query.pageSize) as {
      id: number;
      action: string;
      details: string | null;
      created_at: string;
      patient_uuid: string | null;
      patient_code: string | null;
    }[];
    res.json({
      // Derived text only: raw details (and anything else in them) never leave the server.
      activities: rows.map((row) => {
        const category = myActivityCategoryOf(row.action);
        return {
          id: row.id,
          action: row.action,
          label: ACTION_LABELS[row.action] ?? row.action,
          text: describeActivity({ action: row.action, details: row.details, patient_code: row.patient_code, target_email: null }),
          category,
          categoryLabel: MY_ACTIVITY_CATEGORIES[category]?.label ?? 'Other',
          outcome: activityOutcome(row.action),
          // Patient display ID + public UUID (to open the record); no name.
          patient: row.patient_uuid !== null ? { id: row.patient_uuid, code: row.patient_code } : null,
          createdAt: row.created_at,
        };
      }),
      categories: Object.entries(MY_ACTIVITY_CATEGORIES).map(([key, c]) => ({ key, label: c.label })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    });
  });

  router.get('/', requireRole(...ROLES), validate(querySchema, 'query'), (req, res) => {
    const query = req.query as unknown as z.infer<typeof querySchema>;
    const where = buildWhere(query, config.CLINIC_TIMEZONE);

    const total = (db.prepare(`SELECT count(*) AS n FROM ${FROM_SQL} WHERE ${where.sql}`).get(...where.args) as { n: number }).n;
    const rows = db
      .prepare(
        `SELECT a.id, a.action, a.entity_type, a.entity_id, a.details, a.created_at,
                u.full_name AS actor_name, u.role AS actor_role,
                p.uuid AS patient_uuid, p.full_name AS patient_name, p.patient_code,
                tu.email AS target_email, tf.code AS target_facility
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
      target_email: string | null;
      target_facility: string | null;
    }[];

    res.json({
      logs: rows.map((row) => ({
        id: row.id,
        action: row.action,
        label: ACTION_LABELS[row.action] ?? row.action,
        // Plain-language action + target for the SuperAdmin table.
        text: describeActivity(row),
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
    const where = buildWhere(query, config.CLINIC_TIMEZONE);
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
      details: {
        rows: rows.length,
        range: query.range ?? 'all',
        // Which slice was exported (Phase 2 filters), when any were used.
        ...Object.fromEntries(
          (['user', 'action', 'from', 'to', 'role'] as const).filter((k) => query[k]).map((k) => [k, query[k]]),
        ),
      },
    });
    res
      .type('text/csv')
      .setHeader('Content-Disposition', `attachment; filename="peeksee-audit-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(lines.join('\r\n'));
  });

  return router;
}
