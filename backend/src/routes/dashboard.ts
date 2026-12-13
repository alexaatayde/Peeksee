import { Router } from 'express';
import type Database from 'better-sqlite3-multiple-ciphers';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { Errors } from '../lib/ApiError.js';
import { can } from '../lib/permissions.js';
import { listAppointments } from '../services/appointmentService.js';
import { clinicDate, clinicDayRange, clinicMonth, clinicTodayRange, clinicYear, inRangeSql, parseStoredUtc } from '../lib/clinicTime.js';

/** First day ("YYYY-MM-01") of the clinic month `back` months before `month` ("YYYY-MM"). */
function monthStart(month: string, back: number): string {
  const [y, m] = month.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 - back, 1));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

/**
 * Real aggregates for the Stitch dashboard cards (Phase 2).
 * Calendar-based numbers ("today", per day, per month) follow the clinic's
 * calendar in config.CLINIC_TIMEZONE, not UTC or the server's OS zone
 * (audit M4; see lib/clinicTime.ts). Rolling 7-day trends are calendar-free.
 */
export function createDashboardRouter(db: Database.Database, config: AppConfig): Router {
  const router = Router();
  const { requirePortal } = createAuthMiddleware(db, config);

  // Operator route group: patient-portal sessions are rejected. Front-desk
  // numbers (patients) need dashboard.frontDesk; everything about screenings
  // needs dashboard.clinical and is left out otherwise (Secretary).
  router.get('/stats', requirePortal('admin', 'healthworker'), (req, res) => {
    const clinical = can(req.user!, 'dashboard.clinical');
    if (!clinical && !can(req.user!, 'dashboard.frontDesk')) throw Errors.forbidden();
    const one = (sql: string, ...params: unknown[]): number => (db.prepare(sql).get(...params) as { n: number }).n;
    const tz = config.CLINIC_TIMEZONE;
    const now = new Date();
    const today = clinicTodayRange(tz, now);

    const totalPatients = one(`SELECT count(*) AS n FROM patients WHERE deleted_at IS NULL`);
    const activeSessions = one(`SELECT count(*) AS n FROM screenings WHERE status = 'in_progress'`);
    // The clinic's calendar day as UTC bounds [start, end).
    const screeningsToday = one(
      `SELECT count(*) AS n FROM screenings WHERE ${inRangeSql('created_at')}`,
      today.start,
      today.end,
    );
    const completedToday = one(
      `SELECT count(*) AS n FROM screenings WHERE status IN ('pending_review', 'released') AND ${inRangeSql('completed_at')}`,
      today.start,
      today.end,
    );

    // Patients by age: counts per decade by gender (active, non-deleted).
    const ageRows = db
      .prepare(
        `SELECT
           CAST((? - strftime('%Y', dob)) / 10 AS INTEGER) AS bucket,
           gender,
           count(*) AS n
         FROM patients
         WHERE deleted_at IS NULL
         GROUP BY bucket, gender`,
      )
      .all(clinicYear(tz, now)) as { bucket: number; gender: string; n: number }[];
    const buckets = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    const ageDistribution = buckets.map((b) => {
      const male = ageRows.find((r) => r.bucket === b && r.gender === 'male')?.n ?? 0;
      const female = ageRows.find((r) => r.bucket === b && r.gender === 'female')?.n ?? 0;
      return { label: `${b * 10}–${b * 10 + 9}`, male, female };
    });

    // Monthly registrations by gender for the trend chart: the current clinic
    // month and the 11 before it, each bucketed by its clinic-calendar month.
    const thisMonth = clinicMonth(tz, now);
    const monthsFrom = clinicDayRange(tz, monthStart(thisMonth, 11));
    const monthRows = db
      .prepare(
        `SELECT created_at, gender FROM patients
         WHERE deleted_at IS NULL AND datetime(created_at) >= ?`,
      )
      .all(monthsFrom.start) as { created_at: string; gender: string }[];
    const monthly = monthRows.reduce<Record<string, { male: number; female: number }>>((acc, r) => {
      const month = clinicMonth(tz, parseStoredUtc(r.created_at));
      acc[month] ??= { male: 0, female: 0 };
      acc[month][r.gender === 'female' ? 'female' : 'male'] += 1;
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

    // Screening counts per clinic day (this month and the 12 before) for the calendar card.
    const daysFrom = clinicDayRange(tz, monthStart(thisMonth, 12));
    const dayRows = db
      .prepare(`SELECT created_at FROM screenings WHERE datetime(created_at) >= ?`)
      .all(daysFrom.start) as { created_at: string }[];
    const screeningDays: Record<string, number> = {};
    for (const r of dayRows) {
      const day = clinicDate(tz, parseStoredUtc(r.created_at));
      screeningDays[day] = (screeningDays[day] ?? 0) + 1;
    }

    const front = { totalPatients, ageDistribution, monthly };
    if (!clinical) {
      res.json({
        ...front,
        trends: { patients: trends.patients },
        clinical: false,
        clinicToday: today.date,
        timeZone: tz,
        appointments: { total: 0, note: 'Appointments arrive in Phase 3' },
      });
      return;
    }
    res.json({
      ...front,
      activeSessions,
      screeningsToday,
      completedToday,
      trends,
      recentScreenings,
      screeningDays,
      clinical: true,
      // The clinic's calendar (M4): the UI anchors "today" and month charts on this.
      clinicToday: today.date,
      timeZone: tz,
      appointments: { total: 0, note: 'Appointments arrive in Phase 3' },
    });
  });

  /**
   * Role-specific dashboard summary (P4). One response per capability:
   *  - `frontDesk` (dashboard.frontDesk: Secretary, Admin, SuperAdmin):
   *    appointment queue numbers and rows WITHOUT any linked screening, plus
   *    the most recently registered patients (name, Patient ID, date only).
   *  - `clinical` (dashboard.clinical: Doctor / Specialist, Admin, SuperAdmin):
   *    today's Confirmed appointments with their screening link, open
   *    screening sessions and report counts.
   * A section the caller may not see is absent, not empty. The appointment
   * rows come from listAppointments, the same filter the P3 Appointments API
   * uses, so no appointment rule is duplicated here.
   */
  router.get('/summary', requirePortal('admin', 'healthworker'), (req, res) => {
    const user = req.user!;
    const frontDesk = can(user, 'dashboard.frontDesk');
    const clinical = can(user, 'dashboard.clinical');
    if (!frontDesk && !clinical) throw Errors.forbidden();
    const tz = config.CLINIC_TIMEZONE;
    const today = clinicTodayRange(tz);
    const fromToday = { at: today.start, side: 'upcoming' as const };
    const count = (sql: string, ...params: unknown[]): number => (db.prepare(sql).get(...params) as { n: number }).n;
    const body: Record<string, unknown> = { clinicToday: today.date, timeZone: tz };

    if (frontDesk) {
      const list = (opts: Partial<Parameters<typeof listAppointments>[1]>, pageSize: number) =>
        listAppointments(db, { sort: 'date', page: 1, pageSize, ...opts, withScreening: false });
      // Requests still ahead (from the clinic's midnight on); older ones have expired.
      const pending = list({ status: 'pending', split: fromToday }, 6);
      const todays = list({ range: today }, 10);
      const confirmed = list({ status: 'confirmed', split: fromToday }, 6);
      const recentPatients = db
        .prepare(
          `SELECT uuid AS id, patient_code AS patientCode, full_name AS patientName, created_at AS createdAt
           FROM patients WHERE deleted_at IS NULL
           ORDER BY created_at DESC, id DESC LIMIT 5`,
        )
        .all();
      body.frontDesk = {
        counts: {
          today: todays.total,
          pendingRequests: pending.total,
          confirmedUpcoming: confirmed.total,
          registeredThisWeek: count(
            `SELECT count(*) AS n FROM patients WHERE deleted_at IS NULL AND created_at >= datetime('now', '-7 days')`,
          ),
        },
        pendingRequests: pending.appointments,
        today: todays.appointments,
        upcomingConfirmed: confirmed.appointments,
        recentPatients,
      };
    }

    if (clinical) {
      const todayConfirmed = listAppointments(db, {
        status: 'confirmed',
        range: today,
        sort: 'date',
        page: 1,
        pageSize: 50,
        withScreening: true,
      });
      const awaitingScreening = todayConfirmed.appointments.filter((a) => !a.screening).length;
      const OPEN = `s.status IN ('in_progress', 'captured', 'analyzed')`;
      const openSessions = db
        .prepare(
          `SELECT s.id, s.status, s.created_at AS createdAt, s.started_at AS startedAt,
                  p.uuid AS patientId, p.patient_code AS patientCode, p.full_name AS patientName
           FROM screenings s JOIN patients p ON p.id = s.patient_id
           WHERE ${OPEN} AND p.deleted_at IS NULL
           ORDER BY s.created_at DESC, s.id DESC LIMIT 6`,
        )
        .all();
      body.clinical = {
        counts: {
          todayConfirmed: todayConfirmed.total,
          awaitingScreening,
          sessionsOpen: count(
            `SELECT count(*) AS n FROM screenings s JOIN patients p ON p.id = s.patient_id WHERE ${OPEN} AND p.deleted_at IS NULL`,
          ),
          awaitingReview: count(
            `SELECT count(*) AS n FROM screenings s JOIN patients p ON p.id = s.patient_id
             WHERE s.status = 'pending_review' AND p.deleted_at IS NULL`,
          ),
          finishedToday: count(
            `SELECT count(*) AS n FROM screenings WHERE status IN ('pending_review', 'released') AND ${inRangeSql('completed_at')}`,
            today.start,
            today.end,
          ),
        },
        todayConfirmed: todayConfirmed.appointments,
        openSessions,
      };
    }

    res.json(body);
  });

  return router;
}
