import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';

/** Real aggregates for the Stitch dashboard cards (Phase 2). */
export function createDashboardRouter(db: Database.Database, config: AppConfig): Router {
  const router = Router();
  const { requirePortal } = createAuthMiddleware(db, config);

  // Operator route group: patient-portal sessions are rejected here even
  // though the dashboard previously had no role restriction.
  router.get('/stats', requirePortal('admin', 'healthworker'), (_req, res) => {
    const one = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;

    const totalPatients = one(`SELECT count(*) AS n FROM patients WHERE deleted_at IS NULL`);
    const activeSessions = one(`SELECT count(*) AS n FROM screenings WHERE status = 'in_progress'`);
    const screeningsToday = one(
      `SELECT count(*) AS n FROM screenings WHERE date(created_at) = date('now', 'localtime')`,
    );
    const completedToday = one(
      `SELECT count(*) AS n FROM screenings WHERE status IN ('pending_review', 'released') AND date(completed_at) = date('now', 'localtime')`,
    );

    // Patients by age: counts per decade by gender (active, non-deleted).
    const ageRows = db
      .prepare(
        `SELECT
           CAST((strftime('%Y', 'now') - strftime('%Y', dob)) / 10 AS INTEGER) AS bucket,
           gender,
           count(*) AS n
         FROM patients
         WHERE deleted_at IS NULL
         GROUP BY bucket, gender`,
      )
      .all() as { bucket: number; gender: string; n: number }[];
    const buckets = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    const ageDistribution = buckets.map((b) => {
      const male = ageRows.find((r) => r.bucket === b && r.gender === 'male')?.n ?? 0;
      const female = ageRows.find((r) => r.bucket === b && r.gender === 'female')?.n ?? 0;
      return { label: `${b * 10}–${b * 10 + 9}`, male, female };
    });

    // Monthly registrations by gender (last 12 months) for the trend chart.
    const monthRows = db
      .prepare(
        `SELECT strftime('%Y-%m', created_at) AS month, gender, count(*) AS n
         FROM patients
         WHERE deleted_at IS NULL AND created_at >= date('now', '-12 months')
         GROUP BY month, gender ORDER BY month`,
      )
      .all() as { month: string; gender: string; n: number }[];
    const monthly = monthRows.reduce<Record<string, { male: number; female: number }>>((acc, r) => {
      acc[r.month] ??= { male: 0, female: 0 };
      acc[r.month][r.gender === 'female' ? 'female' : 'male'] += r.n;
      return acc;
    }, {});

    // 7-day windows for the stat-card trend chips: [last 7 days, the 7 days before].
    const window7 = (table: string, column: string, extra = ''): { current: number; previous: number } => {
      const row = db
        .prepare(
          `SELECT
             sum(CASE WHEN ${column} >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS current,
             sum(CASE WHEN ${column} < datetime('now', '-7 days') THEN 1 ELSE 0 END) AS previous
           FROM ${table}
           WHERE ${column} >= datetime('now', '-14 days') ${extra}`,
        )
        .get() as { current: number | null; previous: number | null };
      return { current: row.current ?? 0, previous: row.previous ?? 0 };
    };
    const trends = {
      patients: window7('patients', 'created_at', 'AND deleted_at IS NULL'),
      sessions: window7('screenings', 'created_at'),
      completed: window7('screenings', 'completed_at', "AND status IN ('pending_review', 'released')"),
    };

    // Most recent screenings (the dashboard's queue table + right-rail style list).
    const recentScreenings = db
      .prepare(
        `SELECT s.id, s.status, s.laterality, s.created_at AS createdAt, s.completed_at AS completedAt,
                p.uuid AS patientId, p.patient_code AS patientCode, p.full_name AS patientName
         FROM screenings s JOIN patients p ON p.id = s.patient_id
         WHERE p.deleted_at IS NULL
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT 6`,
      )
      .all();

    // Screening counts per local day (last ~13 months) for the calendar card.
    const dayRows = db
      .prepare(
        `SELECT date(created_at, 'localtime') AS day, count(*) AS n
         FROM screenings
         WHERE created_at >= date('now', '-13 months')
         GROUP BY day`,
      )
      .all() as { day: string; n: number }[];
    const screeningDays = Object.fromEntries(dayRows.map((r) => [r.day, r.n]));

    res.json({
      totalPatients,
      activeSessions,
      screeningsToday,
      completedToday,
      ageDistribution,
      monthly,
      trends,
      recentScreenings,
      screeningDays,
      appointments: { total: 0, note: 'Appointments arrive in Phase 3' },
    });
  });

  return router;
}
