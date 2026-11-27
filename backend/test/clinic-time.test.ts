import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  addDays,
  clinicDate,
  clinicDayRange,
  clinicDaysRange,
  clinicMonth,
  clinicTodayRange,
  isValidTimeZone,
  toSqlUtc,
} from '../src/lib/clinicTime.js';
import { loadConfig } from '../src/config.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * Audit M4: "today", per-day and per-month dashboard numbers follow the
 * clinic's calendar (CLINIC_TIMEZONE, default Asia/Manila = UTC+8), not UTC
 * and not the server's OS timezone.
 */

const MNL = 'Asia/Manila';
/** A Manila wall-clock time as a UTC instant. */
const manila = (local: string) => new Date(`${local}+08:00`);

describe('clinic calendar helpers', () => {
  it('maps Manila midnight to 16:00 UTC the day before', () => {
    expect(clinicDayRange(MNL, '2026-11-17')).toEqual({ start: '2026-11-16 16:00:00', end: '2026-11-17 16:00:00' });
  });

  it('records immediately before and after Manila midnight land on different clinic days', () => {
    expect(clinicDate(MNL, new Date('2026-11-16T15:59:59Z'))).toBe('2026-11-16'); // 23:59:59 local
    expect(clinicDate(MNL, new Date('2026-11-16T16:00:00Z'))).toBe('2026-11-17'); // 00:00:00 local
  });

  it('between midnight and 8 AM Manila, "today" is the new local day (UTC is still on yesterday)', () => {
    const now = manila('2026-11-17T03:15:00');
    expect(now.toISOString().slice(0, 10)).toBe('2026-11-16'); // the old bug's "today"
    expect(clinicTodayRange(MNL, now)).toEqual({ date: '2026-11-17', start: '2026-11-16 16:00:00', end: '2026-11-17 16:00:00' });
  });

  it('noon and the last second of the day are the same clinic day', () => {
    expect(clinicTodayRange(MNL, manila('2026-11-17T12:00:00')).date).toBe('2026-11-17');
    expect(clinicTodayRange(MNL, manila('2026-11-17T23:59:59')).date).toBe('2026-11-17');
    expect(clinicTodayRange(MNL, manila('2026-11-18T00:00:00')).date).toBe('2026-11-18');
  });

  it('handles month end, year end and leap day', () => {
    expect(clinicMonth(MNL, manila('2026-11-30T23:59:59'))).toBe('2026-11');
    expect(clinicMonth(MNL, manila('2026-12-01T00:00:00'))).toBe('2026-12');
    expect(clinicDate(MNL, new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
    expect(clinicDayRange(MNL, '2027-01-01')).toEqual({ start: '2026-12-31 16:00:00', end: '2027-01-01 16:00:00' });
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(clinicDaysRange(MNL, '2026-12-01', '2026-12-31')).toEqual({ start: '2026-11-30 16:00:00', end: '2026-12-31 16:00:00' });
  });

  it('follows daylight-saving transitions in zones that have them (23 h and 25 h days)', () => {
    const ny = 'America/New_York';
    const hours = (r: { start: string; end: string }) => (Date.parse(`${r.end}Z`.replace(' ', 'T')) - Date.parse(`${r.start}Z`.replace(' ', 'T'))) / 3_600_000;
    expect(clinicDayRange(ny, '2026-03-08')).toEqual({ start: '2026-03-08 05:00:00', end: '2026-03-09 04:00:00' });
    expect(hours(clinicDayRange(ny, '2026-03-08'))).toBe(23);
    expect(hours(clinicDayRange(ny, '2026-11-01'))).toBe(25);
    expect(hours(clinicDayRange(MNL, '2026-11-01'))).toBe(24); // Manila has no DST
  });

  it('gives the same answer whatever the server OS timezone is', () => {
    const saved = process.env.TZ;
    const instant = manila('2026-11-17T01:00:00');
    try {
      const answers = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo', 'Pacific/Kiritimati'].map((zone) => {
        process.env.TZ = zone;
        return [clinicTodayRange(MNL, instant), clinicMonth(MNL, instant), toSqlUtc(instant)];
      });
      for (const a of answers) expect(a).toEqual(answers[0]);
      expect(answers[0][0]).toMatchObject({ date: '2026-11-17' });
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it('config: defaults to Asia/Manila and rejects unknown zones', () => {
    const base = {
      DB_KEY: 'test-key-0123456789abcdef',
      JWT_SECRET: 'test-secret-0123456789abcdef',
      SUPERADMIN_EMAIL: 'sa@test.local',
      SUPERADMIN_PASSWORD: 'superadmin-pw',
    } as NodeJS.ProcessEnv;
    expect(loadConfig(base).CLINIC_TIMEZONE).toBe('Asia/Manila');
    expect(loadConfig({ ...base, CLINIC_TIMEZONE: 'Asia/Singapore' }).CLINIC_TIMEZONE).toBe('Asia/Singapore');
    expect(() => loadConfig({ ...base, CLINIC_TIMEZONE: 'Mars/Olympus' })).toThrow(/CLINIC_TIMEZONE/);
    expect(isValidTimeZone('Asia/Manila')).toBe(true);
  });
});

describe('dashboard and staff "today" endpoints use the clinic day', () => {
  let ctx: TestContext;
  let hw: ReturnType<typeof request.agent>;
  let sa: ReturnType<typeof request.agent>;
  let hwId: number;
  let patientSeq = 0;

  async function setNow(local: string) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(manila(local));
  }

  beforeEach(async () => {
    ctx = await createTestContext();
    hwId = await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  });
  afterEach(() => {
    vi.useRealTimers();
    ctx.cleanup();
  });

  async function signIn() {
    hw = request.agent(ctx.app);
    await hw.post(loginPath('hw@test.local')).send({ email: 'hw@test.local', password: 'password-123' }).expect(200);
    sa = request.agent(ctx.app);
    await sa.post(loginPath('superadmin@test.local')).send({ email: 'superadmin@test.local', password: 'superadmin-test-pw' }).expect(200);
  }

  /** Test fixtures only (fresh in-memory database). */
  function patient(createdAt: string, gender = 'female', dob = '1980-01-01'): number {
    patientSeq += 1;
    const r = ctx.db
      .prepare(`INSERT INTO patients (full_name, dob, gender, status, created_by, updated_by, created_at) VALUES (?, ?, ?, 'active', ?, ?, ?)`)
      .run(`Patient ${patientSeq}`, dob, gender, hwId, hwId, createdAt);
    return Number(r.lastInsertRowid);
  }
  function screening(createdAt: string, opts: { status?: string; completedAt?: string | null } = {}): number {
    const pid = patient('2026-01-01 00:00:00');
    const r = ctx.db
      .prepare(`INSERT INTO screenings (patient_id, operator_id, status, created_at, completed_at) VALUES (?, ?, ?, ?, ?)`)
      .run(pid, hwId, opts.status ?? 'in_progress', createdAt, opts.completedAt ?? null);
    return Number(r.lastInsertRowid);
  }
  const stats = async () => (await hw.get('/api/dashboard/stats').expect(200)).body;

  /** Screenings around Manila midnight between Nov 16 and Nov 17 (UTC strings, as stored). */
  function seedAroundMidnight() {
    screening('2026-11-16 15:59:59'); // Nov 16 23:59:59 Manila: yesterday
    screening('2026-11-16 16:00:00'); // Nov 17 00:00:00 Manila: today
    screening('2026-11-16 22:30:00'); // Nov 17 06:30 Manila: today (UTC date is still Nov 16)
    screening('2026-11-16T23:00:00.000Z'); // ISO-format timestamp: today
    screening('2026-11-17 15:59:59'); // Nov 17 23:59:59 Manila: today
    screening('2026-11-17 16:00:00', { status: 'pending_review', completedAt: '2026-11-17 16:10:00' }); // Nov 18: tomorrow
    // Completed today vs yesterday:
    screening('2026-11-16 10:00:00', { status: 'released', completedAt: '2026-11-16 16:05:00' }); // created Nov 16, completed Nov 17 00:05
    screening('2026-11-16 09:00:00', { status: 'pending_review', completedAt: '2026-11-16 15:55:00' }); // completed Nov 16 23:55
  }

  it('between midnight and 8 AM Manila counts the new day (the UTC-date bug counted yesterday)', async () => {
    await setNow('2026-11-17T01:30:00');
    await signIn();
    seedAroundMidnight();
    const s = await stats();
    expect(s.clinicToday).toBe('2026-11-17');
    expect(s.timeZone).toBe('Asia/Manila');
    expect(s.screeningsToday).toBe(4);
    expect(s.completedToday).toBe(1);
    expect(s.screeningDays['2026-11-17']).toBe(4);
    expect(s.screeningDays['2026-11-16']).toBe(3);
    expect(s.screeningDays['2026-11-18']).toBe(1);
  });

  it('noon and the last second of the clinic day give the same counts; one second later is a new day', async () => {
    for (const [time, expected] of [
      ['2026-11-17T12:00:00', 4],
      ['2026-11-17T23:59:59', 4],
      ['2026-11-18T00:00:00', 1],
    ] as const) {
      await setNow(time);
      await signIn();
      if (time === '2026-11-17T12:00:00') seedAroundMidnight();
      expect((await stats()).screeningsToday).toBe(expected);
    }
  });

  it('month and year transitions bucket registrations by clinic month, and the 12-month window starts on a clinic month', async () => {
    await setNow('2027-01-01T00:30:00');
    await signIn();
    patient('2026-12-31 16:10:00', 'female'); // Jan 1 00:10 Manila → 2027-01
    patient('2026-12-31 15:50:00', 'male'); // Dec 31 23:50 Manila → 2026-12
    patient('2026-01-31 16:00:00', 'female'); // Feb 1 00:00 Manila → 2026-02, first month in the window
    patient('2026-01-31 15:59:00', 'female'); // Jan 31 Manila → outside the 12 months
    patient('2017-06-01 00:00:00', 'male', '2017-06-01'); // ages by the clinic year (2027)

    const s = await stats();
    expect(s.clinicToday).toBe('2027-01-01');
    expect(s.monthly['2027-01']).toEqual({ male: 0, female: 1 });
    expect(s.monthly['2026-12']).toEqual({ male: 1, female: 0 });
    expect(s.monthly['2026-02']).toEqual({ male: 0, female: 1 });
    expect(s.monthly['2026-01']).toBeUndefined();
    // 2027 − 2017 = 10 → the 10–19 bucket (the UTC year 2026 would say 0–9).
    expect(s.ageDistribution[1]).toMatchObject({ label: '10–19', male: 1 });
  });

  it('SuperAdmin overview and Activity Logs "today" agree with the dashboard', async () => {
    await setNow('2026-11-17T01:30:00');
    await signIn();
    seedAroundMidnight();
    const img = ctx.db.prepare(`INSERT INTO screening_images (screening_id, eye, image_path, captured_at) VALUES (?, 'od', 'x', ?)`);
    const sid = screening('2026-11-16 17:00:00');
    img.run(sid, '2026-11-16 17:01:00'); // today
    img.run(screening('2026-11-16 12:00:00'), '2026-11-16 12:01:00'); // yesterday (Manila)

    const dashboard = await stats();
    const overview = (await sa.get('/api/system/overview').expect(200)).body;
    expect(overview.kpis.screeningsToday).toBe(dashboard.screeningsToday);
    expect(dashboard.screeningsToday).toBe(5);
    expect(overview.kpis.eyesCapturedToday).toBe(1);

    // Activity Logs: today, and from/to as clinic days.
    const audit = ctx.db.prepare(`INSERT INTO audit_logs (actor_id, action, created_at) VALUES (?, ?, ?)`);
    audit.run(hwId, 'm4.before_midnight', '2026-11-16 15:59:59');
    audit.run(hwId, 'm4.after_midnight', '2026-11-16 16:00:00');
    audit.run(hwId, 'm4.end_of_day', '2026-11-17 15:59:59');
    audit.run(hwId, 'm4.next_day', '2026-11-17 16:00:00');
    const actions = async (q: string) =>
      ((await sa.get(`/api/audit-logs?${q}&pageSize=100`).expect(200)).body.logs as { action: string }[])
        .map((l) => l.action)
        .filter((a) => a.startsWith('m4.'))
        .sort();
    expect(await actions('range=today')).toEqual(['m4.after_midnight', 'm4.end_of_day']);
    expect(await actions('from=2026-11-17&to=2026-11-17')).toEqual(['m4.after_midnight', 'm4.end_of_day']);
    expect(await actions('from=2026-11-16&to=2026-11-16')).toEqual(['m4.before_midnight']);
    expect(await actions('from=2026-11-18')).toEqual(['m4.next_day']);
  });

  it('dashboard counts do not change with the server OS timezone', async () => {
    const saved = process.env.TZ;
    try {
      await setNow('2026-11-17T01:30:00');
      await signIn();
      seedAroundMidnight();
      const results = [];
      for (const zone of ['UTC', 'America/Los_Angeles', 'Asia/Manila', 'Asia/Tokyo']) {
        process.env.TZ = zone;
        const s = await stats();
        results.push([s.clinicToday, s.screeningsToday, s.completedToday, s.screeningDays]);
      }
      for (const r of results) expect(r).toEqual(results[0]);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});
