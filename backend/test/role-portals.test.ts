import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PRIVACY_NOTICE_VERSION } from '../src/services/consentService.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * Phase 4: the role-specific dashboard summary (GET /api/dashboard/summary)
 * and the Screening Sessions filters. The Secretary's section must carry no
 * screening ids, findings, clinical statuses, images or report information;
 * the Doctor / Specialist's carries today's Confirmed patients and sessions.
 * Synthetic accounts and a temporary encrypted database only.
 */

const TZ = 'Asia/Manila';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
type Agent = ReturnType<typeof request.agent>;

/** A clinic wall-clock time `days` from the clinic's today, as ISO UTC. */
function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}
let rid = 0;
const requestId = () => `00000000-0000-4000-8000-${String(++rid).padStart(12, '0')}`;

/** Words that would reveal clinical data in a front-desk response. */
const CLINICAL_WORDS = ['screening', 'pending_review', 'in_progress', 'captured', 'analyzed', 'released', 'classification', 'finding', 'fundus', 'report', 'SCR-'];

describe('role-specific portals (P4)', () => {
  let ctx: TestContext;
  let secretary: Agent;
  let doctor: Agent;
  let admin: Agent;
  let patientId: string;
  let patientRow: number;
  let secondId: string;

  async function login(email: string): Promise<Agent> {
    const a = request.agent(ctx.app);
    expect((await a.post(loginPath(email)).send({ email, password: 'password-123' })).status, email).toBe(200);
    return a;
  }
  async function registered(name: string): Promise<string> {
    const res = await secretary.post('/api/patients').send({ fullName: name, dob: '1955-03-04', gender: 'female' });
    expect(res.status).toBe(201);
    return res.body.patient.id as string;
  }
  const rowOf = (uuid: string) => (ctx.db.prepare(`SELECT id FROM patients WHERE uuid = ?`).get(uuid) as { id: number }).id;
  /** Synthetic appointment row (fixture): any slot of the clinic's day, whatever the time now. */
  const appointment = (patient: number, scheduledAt: string, status: string): number =>
    Number(
      ctx.db
        .prepare(`INSERT INTO appointments (patient_id, scheduled_at, ends_at, status) VALUES (?, ?, ?, ?)`)
        .run(patient, scheduledAt, new Date(Date.parse(scheduledAt) + 30 * 60_000).toISOString(), status).lastInsertRowid,
    );
  async function screening(patient: string): Promise<number> {
    const consent = await secretary
      .post(`/api/patients/${patient}/consents/assisted`)
      .send({ requestId: requestId(), noticeVersion: PRIVACY_NOTICE_VERSION, care: 'granted', signaturePng: PNG, signedBy: 'Synthetic Signer', signerRelationship: 'self' });
    expect([200, 201]).toContain(consent.status);
    const res = await doctor.post('/api/screenings').send({ patientId: patient, laterality: 'od' });
    expect(res.status).toBe(201);
    return res.body.screening.id as number;
  }

  beforeEach(async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ, CONSENT_REQUIRED: true });
    await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', 'password-123', { subrole: 'secretary' });
    await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', 'password-123', { subrole: 'doctor' });
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    secretary = await login('sec@test.local');
    doctor = await login('doc@test.local');
    admin = await login('admin@test.local');
    patientId = await registered('Paz Synthetic');
    patientRow = rowOf(patientId);
    secondId = await registered('Rico Synthetic');
  });
  afterEach(() => ctx.cleanup());

  /** Today: one Pending request and one Confirmed visit with a screening linked;
   *  tomorrow: a Pending request and a Confirmed visit; plus an open session. */
  async function busyDay() {
    const pendingToday = appointment(patientRow, at(0, 23, 0), 'pending');
    const confirmedToday = appointment(patientRow, at(0, 23, 30), 'confirmed');
    const confirmedOther = appointment(rowOf(secondId), at(0, 22, 30), 'confirmed');
    const pendingTomorrow = appointment(rowOf(secondId), at(1, 9, 0), 'pending');
    const confirmedTomorrow = appointment(rowOf(secondId), at(1, 10, 0), 'confirmed');
    const sid = await screening(patientId);
    ctx.db.prepare(`UPDATE screenings SET appointment_id = ? WHERE id = ?`).run(confirmedToday, sid);
    return { pendingToday, confirmedToday, confirmedOther, pendingTomorrow, confirmedTomorrow, sid };
  }

  describe('Secretary dashboard data', () => {
    it('has the front-desk section only, with requests, today, upcoming and recent registrations', async () => {
      const day = await busyDay();
      const res = await secretary.get('/api/dashboard/summary');
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['clinicToday', 'frontDesk', 'timeZone']);
      const desk = res.body.frontDesk;
      expect(desk.counts).toEqual({ today: 3, pendingRequests: 2, confirmedUpcoming: 3, registeredThisWeek: 2 });
      expect(desk.pendingRequests.map((a: { id: number }) => a.id)).toEqual([day.pendingToday, day.pendingTomorrow]);
      expect(desk.today.map((a: { id: number }) => a.id)).toEqual([day.confirmedOther, day.pendingToday, day.confirmedToday]);
      expect(desk.upcomingConfirmed.map((a: { id: number }) => a.id)).toEqual([day.confirmedOther, day.confirmedToday, day.confirmedTomorrow]);
      expect(desk.recentPatients.map((p: { patientName: string }) => p.patientName).sort()).toEqual(['Paz Synthetic', 'Rico Synthetic']);
      expect(Object.keys(desk.recentPatients[0]).sort()).toEqual(['createdAt', 'id', 'patientCode', 'patientName']);
    });

    it('carries no screening ids, clinical statuses, findings, images or report data', async () => {
      const day = await busyDay();
      // A finished screening for the other patient too (results awaiting review).
      const done = await screening(secondId);
      await doctor.post(`/api/screenings/${done}/capture`).send({ eye: 'od' });
      await doctor.post(`/api/screenings/${done}/analyze`).send({ eye: 'od' });
      expect((await doctor.post(`/api/screenings/${done}/finish`)).status).toBe(200);
      const res = await secretary.get('/api/dashboard/summary');
      const text = JSON.stringify(res.body);
      for (const word of CLINICAL_WORDS) expect(text.toLowerCase(), word).not.toContain(word.toLowerCase());
      for (const row of [...res.body.frontDesk.today, ...res.body.frontDesk.upcomingConfirmed]) {
        expect(row).not.toHaveProperty('screening');
      }
      // The linked screening exists: it is the response, not the data, that leaves it out.
      expect((await doctor.get('/api/dashboard/summary')).body.clinical.todayConfirmed.find((a: { id: number }) => a.id === day.confirmedToday).screening).toEqual({
        id: day.sid,
        status: 'in_progress',
      });
    });

    it('a deleted patient is not listed anywhere on it', async () => {
      await busyDay();
      ctx.db.prepare(`UPDATE patients SET deleted_at = datetime('now') WHERE uuid = ?`).run(secondId);
      const desk = (await secretary.get('/api/dashboard/summary')).body.frontDesk;
      expect(JSON.stringify(desk)).not.toContain('Rico Synthetic');
      expect(desk.counts.today).toBe(2);
    });

    it('Confirm and Decline from the dashboard go through the P3 rules and are audited as the Secretary', async () => {
      const id = appointment(patientRow, at(1, 9, 0), 'pending');
      const other = appointment(rowOf(secondId), at(1, 9, 30), 'pending');
      expect((await secretary.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(200);
      expect((await secretary.patch(`/api/appointments/${other}`).send({ status: 'declined' })).status).toBe(200);
      const desk = (await secretary.get('/api/dashboard/summary')).body.frontDesk;
      expect(desk.pendingRequests).toEqual([]);
      expect(desk.upcomingConfirmed.map((a: { id: number }) => a.id)).toEqual([id]);
      const actors = ctx.db
        .prepare(`SELECT u.email FROM audit_logs l JOIN users u ON u.id = l.actor_id WHERE l.entity_id IN (?, ?) AND l.action LIKE 'appointment.%' ORDER BY l.id`)
        .all(id, other) as { email: string }[];
      expect(actors.map((a) => a.email)).toEqual(['sec@test.local', 'sec@test.local']);
      // The Doctor still may not do either (P3).
      const third = appointment(patientRow, at(2, 9, 0), 'pending');
      expect((await doctor.patch(`/api/appointments/${third}`).send({ status: 'confirmed' })).status).toBe(403);
    });
  });

  describe('Doctor / Specialist dashboard data', () => {
    it("has the clinical section only: today's Confirmed patients, open sessions and report counts", async () => {
      const day = await busyDay();
      const res = await doctor.get('/api/dashboard/summary');
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['clinicToday', 'clinical', 'timeZone']);
      const c = res.body.clinical;
      // Confirmed and today only: no Pending request, nothing from tomorrow.
      expect(c.todayConfirmed.map((a: { id: number }) => a.id)).toEqual([day.confirmedOther, day.confirmedToday]);
      expect(c.todayConfirmed.every((a: { status: string }) => a.status === 'confirmed')).toBe(true);
      expect(c.counts).toEqual({ todayConfirmed: 2, awaitingScreening: 1, sessionsOpen: 1, awaitingReview: 0, finishedToday: 0 });
      expect(c.openSessions).toEqual([expect.objectContaining({ id: day.sid, status: 'in_progress', patientName: 'Paz Synthetic' })]);
    });

    it('a finished screening moves from in progress to awaiting review', async () => {
      const day = await busyDay();
      await doctor.post(`/api/screenings/${day.sid}/capture`).send({ eye: 'od' });
      await doctor.post(`/api/screenings/${day.sid}/analyze`).send({ eye: 'od' });
      expect((await doctor.post(`/api/screenings/${day.sid}/finish`)).status).toBe(200);
      const c = (await doctor.get('/api/dashboard/summary')).body.clinical;
      expect(c.counts).toMatchObject({ sessionsOpen: 0, awaitingReview: 1, finishedToday: 1 });
      expect(c.openSessions).toEqual([]);
    });

    it('carries no accuracy statistics', async () => {
      await busyDay();
      const text = JSON.stringify((await doctor.get('/api/dashboard/summary')).body).toLowerCase();
      for (const word of ['accuracy', 'sensitivity', 'specificity', 'auc', 'confidence']) expect(text, word).not.toContain(word);
    });
  });

  describe('who may read it', () => {
    it('Admin and SuperAdmin get both sections', async () => {
      await busyDay();
      const res = await admin.get('/api/dashboard/summary');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('frontDesk');
      expect(res.body).toHaveProperty('clinical');
      await insertActiveUser(ctx.db, 'superadmin', 'root@test.local');
      const sa = await login('root@test.local');
      const saRes = await sa.get('/api/dashboard/summary');
      expect(saRes.status).toBe(200);
      expect(Object.keys(saRes.body).sort()).toEqual(['clinicToday', 'clinical', 'frontDesk', 'timeZone']);
    });

    it('a Health Worker without a clinic role, a patient and an anonymous caller are refused', async () => {
      await insertActiveUser(ctx.db, 'healthworker', 'none@test.local', 'password-123', { subrole: null });
      const none = await login('none@test.local');
      const res = await none.get('/api/dashboard/summary');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ROLE_NOT_ASSIGNED');
      await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
      const pt = request.agent(ctx.app);
      expect((await pt.post('/api/auth/patient/login').send({ email: 'pt@test.local', password: 'password-123' })).status).toBe(200);
      expect((await pt.get('/api/dashboard/summary')).status).toBe(403);
      expect((await request(ctx.app).get('/api/dashboard/summary')).status).toBe(401);
    });
  });

  describe('Screening Sessions filters', () => {
    it('lists open and awaiting-review sessions separately for clinical staff; the Secretary is refused', async () => {
      const open = await screening(patientId);
      const finished = await screening(secondId);
      await doctor.post(`/api/screenings/${finished}/capture`).send({ eye: 'od' });
      await doctor.post(`/api/screenings/${finished}/analyze`).send({ eye: 'od' });
      expect((await doctor.post(`/api/screenings/${finished}/finish`)).status).toBe(200);

      const openRes = await doctor.get('/api/screenings?status=open');
      expect(openRes.status).toBe(200);
      expect(openRes.body.screenings.map((s: { id: number }) => s.id)).toEqual([open]);
      expect(openRes.body.total).toBe(1);
      expect(openRes.body.counts).toMatchObject({ all: 2, open: 1, review: 1, released: 0, pending: 2 });
      const review = await doctor.get('/api/screenings?status=review');
      expect(review.body.screenings.map((s: { id: number }) => s.id)).toEqual([finished]);
      // The Patient Reports filters are unchanged.
      expect((await doctor.get('/api/screenings?status=pending')).body.total).toBe(2);
      expect((await admin.get('/api/screenings?status=open')).status).toBe(200);
      for (const status of ['open', 'review']) {
        expect((await secretary.get(`/api/screenings?status=${status}`)).status).toBe(403);
      }
    });
  });
});
