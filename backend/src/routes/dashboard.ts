import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';

/** Real aggregates for the Stitch dashboard cards (Phase 2). */
export function createDashboardRouter(db: Database.Database, config: AppConfig): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(db, config);

  router.get('/stats', requireAuth, (_req, res) => {
    const one = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;

    const totalPatients = one(`SELECT count(*) AS n FROM patients WHERE deleted_at IS NULL`);
    const activeSessions = one(`SELECT count(*) AS n FROM screenings WHERE status = 'in_progress'`);
    const screeningsToday = one(
      `SELECT count(*) AS n FROM screenings WHERE date(created_at) = date('now', 'localtime')`,
    );
    const completedToday = one(
      `SELECT count(*) AS n FROM screenings WHERE status = 'completed' AND date(completed_at) = date('now', 'localtime')`,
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

    res.json({
      totalPatients,
      activeSessions,
      screeningsToday,
      completedToday,
      ageDistribution,
      monthly,
      appointments: { total: 0, note: 'Appointments arrive in Phase 3' },
    });
  });

  return router;
}
