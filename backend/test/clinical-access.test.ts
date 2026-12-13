import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { emitScreeningEvent } from '../src/socket/events.js';
import { createTestContext, insertActiveUser, loginCookie, loginPath, type TestContext, deskAgent } from './helpers.js';

/**
 * Phase 2 of the Secretary / Doctor split: clinical data (screenings, fundus
 * images, AI results, report PDFs, screening history, clinical dashboard
 * numbers, live screening events) is enforced on the server by capability.
 * Every request here is a direct API call (supertest / socket.io-client):
 * nothing depends on the frontend hiding a link. Synthetic accounts and a
 * temporary encrypted database only.
 */

const NOTE = 'Authorized by the RHU head (synthetic); screening training batch 2026-11.';
type Agent = ReturnType<typeof request.agent>;

function connect(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}
const join = (socket: Socket, screeningId: number) =>
  new Promise<{ ok: boolean; reason?: string }>((resolve) => socket.emit('screening:join', { screeningId }, resolve));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('clinical data access (P2)', () => {
  let ctx: TestContext;
  let doctor: Agent;
  let secretary: Agent;
  let admin: Agent;
  let superadmin: Agent;
  let patientA: Agent;
  let patientB: Agent;
  let secretaryId: number;
  let doctorId: number;
  /** Patient A: released screening with a capture, an AI result and a report PDF. */
  let released: number;
  /** Patient A: finished, awaiting review (eligible for release). */
  let pending: number;
  let patientAId: string;
  let patientBId: string;
  let screeningCode: string;
  let captureFile: string;
  const MISSING = 987654;

  async function agentFor(email: string, patient = false): Promise<Agent> {
    const a = request.agent(ctx.app);
    const res = patient
      ? await a.post('/api/auth/patient/login').send({ email, password: 'password-123' })
      : await a.post(loginPath(email)).send({ email, password: 'password-123' });
    expect(res.status, email).toBe(200);
    return a;
  }

  async function screenedSession(patientId: string, finish: boolean): Promise<number> {
    const started = await doctor.post('/api/screenings').send({ patientId, laterality: 'od' });
    expect(started.status).toBe(201);
    const id = started.body.screening.id as number;
    for (const step of ['capture', 'analyze'] as const) {
      const res = await doctor.post(`/api/screenings/${id}/${step}`).send({ eye: 'od' });
      expect(res.status, step).toBeLessThan(300);
    }
    if (finish) expect((await doctor.post(`/api/screenings/${id}/finish`)).status).toBe(200);
    return id;
  }

  beforeEach(async () => {
    ctx = await createTestContext();
    doctorId = await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', 'password-123', { subrole: 'doctor' });
    secretaryId = await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', 'password-123', { subrole: 'secretary' });
    await insertActiveUser(ctx.db, 'healthworker', 'legacy@test.local', 'password-123', { subrole: null });
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const ptA = await insertActiveUser(ctx.db, 'patient', 'pa@test.local');
    const ptB = await insertActiveUser(ctx.db, 'patient', 'pb@test.local');

    doctor = await agentFor('doc@test.local');
    secretary = await agentFor('sec@test.local');
    admin = await agentFor('admin@test.local');
    superadmin = request.agent(ctx.app);
    expect(
      (await superadmin.post(loginPath(ctx.config.SUPERADMIN_EMAIL)).send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD }))
        .status,
    ).toBe(200);

    patientAId = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Ana Synthetic', dob: '1950-05-05', gender: 'female' })).body.patient.id;
    patientBId = (await (await deskAgent(ctx)).post('/api/patients').send({ fullName: 'Ben Synthetic', dob: '1948-02-02', gender: 'male' })).body.patient.id;
    // In-person linked accounts (results are visible to a linked patient once released).
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptA, patientAId);
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptB, patientBId);
    patientA = await agentFor('pa@test.local', true);
    patientB = await agentFor('pb@test.local', true);

    released = await screenedSession(patientAId, true);
    expect((await doctor.post(`/api/screenings/${released}/reports/patient_sheet/generate`)).status).toBe(201);
    expect((await doctor.post(`/api/screenings/${released}/release`)).status).toBe(200);
    pending = await screenedSession(patientAId, true);

    const row = ctx.db.prepare(`SELECT screening_code FROM screenings WHERE id = ?`).get(released) as { screening_code: string };
    screeningCode = row.screening_code;
    const img = ctx.db.prepare(`SELECT image_path FROM screening_images WHERE screening_id = ? LIMIT 1`).get(released) as { image_path: string };
    captureFile = path.basename(img.image_path);
  }, 60_000);
  afterEach(() => ctx.cleanup());

  /** Clinical reads, each with a real and an unknown/invalid identifier. */
  const clinicalReads = () => [
    '/api/screenings',
    '/api/screenings?q=Ana',
    `/api/screenings/${released}`,
    `/api/screenings/${MISSING}`,
    '/api/screenings/not-a-number',
    `/api/screenings/${released}/timings`,
    `/api/screenings/${MISSING}/timings`,
    `/api/screenings/${released}/reports`,
    `/api/screenings/${MISSING}/reports`,
    `/api/screenings/${released}/reports/patient_sheet/pdf`,
    `/api/screenings/${released}/reports/patient_sheet/pdf?download=1`,
    `/api/screenings/${MISSING}/reports/patient_sheet/pdf`,
    `/api/screenings/${released}/reports/bogus/pdf`,
    `/api/camera/captures/${captureFile}`,
    `/api/camera/captures/${randomUUID()}.png`,
    '/api/camera/captures/..%2F..%2Fpeeksee.db',
    `/api/patients/${patientAId}/screenings`,
    `/api/patients/${randomUUID()}/screenings`,
    '/api/print/queue',
    '/api/audit-logs/mine',
    '/api/camera/status',
    '/api/camera/preview',
    '/api/gpio/status',
  ];

  /** Clinical writes (capture, analysis, release, reports, camera, LEDs). */
  const clinicalWrites = (): [string, object][] => [
    ['/api/screenings', { patientId: patientBId, laterality: 'od' }],
    [`/api/screenings/${pending}/capture`, { eye: 'od' }],
    [`/api/screenings/${MISSING}/capture`, { eye: 'od' }],
    [`/api/screenings/${pending}/capture-upload`, { eye: 'od', frames: [] }],
    [`/api/screenings/${pending}/analyze`, { eye: 'od' }],
    [`/api/screenings/${pending}/finish`, {}],
    [`/api/screenings/${pending}/cancel`, {}],
    [`/api/screenings/${pending}/release`, {}],
    [`/api/screenings/${MISSING}/release`, {}],
    [`/api/screenings/${released}/release`, {}],
    [`/api/screenings/${pending}/reports/provider_chart/generate`, {}],
    [`/api/screenings/${released}/reports/patient_sheet/regenerate`, {}],
    [`/api/screenings/${released}/reports/patient_sheet/print`, {}],
    ['/api/camera/capture', {}],
    ['/api/gpio/mode', { mode: 'ir' }],
    ['/api/gpio/intensity', { percent: 10 }],
  ];

  const leaks = (body: unknown) => {
    const text = JSON.stringify(body);
    return ['Ana Synthetic', screeningCode, 'classification', 'confidence', 'image_path', patientAId].filter((s) => text.includes(s));
  };

  describe('Secretary', () => {
    it('is refused every clinical read with the same 403, real id or not, and learns nothing', async () => {
      const auditBefore = (ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get() as { n: number }).n;
      for (const url of clinicalReads()) {
        const res = await secretary.get(url);
        expect(res.status, url).toBe(403);
        expect(res.headers['content-type'], url).toMatch(/json/);
        expect(res.body, url).toEqual({ error: { code: 'FORBIDDEN', message: expect.any(String) } });
        expect(leaks(res.body), url).toEqual([]);
      }
      // A refused read is not an export or a view.
      const auditAfter = ctx.db.prepare(`SELECT action FROM audit_logs ORDER BY id`).all().slice(auditBefore) as { action: string }[];
      expect(auditAfter).toEqual([]);
    });

    it('is refused every clinical write; nothing changes', async () => {
      const snapshot = () =>
        JSON.stringify([
          ctx.db.prepare(`SELECT id, status, reviewed_by FROM screenings ORDER BY id`).all(),
          ctx.db.prepare(`SELECT count(*) AS n FROM screening_images`).get(),
          ctx.db.prepare(`SELECT count(*) AS n FROM ai_results`).get(),
          ctx.db.prepare(`SELECT id, version FROM reports ORDER BY id`).all(),
          ctx.db.prepare(`SELECT count(*) AS n FROM print_jobs`).get(),
          ctx.db.prepare(`SELECT count(*) AS n FROM audit_logs`).get(),
        ]);
      const before = snapshot();
      for (const [url, body] of clinicalWrites()) {
        const res = await secretary.post(url).send(body);
        expect(res.status, url).toBe(403);
        expect(res.body.error.code, url).toBe('FORBIDDEN');
        expect(leaks(res.body), url).toEqual([]);
      }
      expect(snapshot()).toBe(before);
      // Only the Secretary's own sign-in is on record.
      expect(ctx.db.prepare(`SELECT action FROM audit_logs WHERE actor_id = ? AND action NOT LIKE 'auth.%'`).all(secretaryId)).toEqual([]);
    });

    it('release: refused by authorization before any clinical-validity check', async () => {
      // Eligible screening (pending_review) and ineligible ones (released, unknown): same 403.
      for (const id of [pending, released, MISSING]) {
        const res = await secretary.post(`/api/screenings/${id}/release`);
        expect(res.status, String(id)).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }
      // The clinical restrictions still apply to the authorized operator.
      expect((await doctor.post(`/api/screenings/${released}/release`)).status).toBe(409);
    });

    it('sees the patient directory and a record, without screening history', async () => {
      const list = await secretary.get('/api/patients');
      expect(list.status).toBe(200);
      expect(list.body.patients.map((p: { full_name: string }) => p.full_name).sort()).toEqual(['Ana Synthetic', 'Ben Synthetic']);
      expect(JSON.stringify(list.body)).not.toMatch(/classification|screening_code/);

      const record = await secretary.get(`/api/patients/${patientAId}`);
      expect(record.status).toBe(200);
      expect(record.body.patient.full_name).toBe('Ana Synthetic');
      expect(record.body.screenings).toEqual([]);
      expect(record.body.screeningsHidden).toBe(true);
      expect(JSON.stringify(record.body)).not.toContain(screeningCode);
      expect(JSON.stringify(record.body)).not.toMatch(/classification|confidence|findings/);
    });

    it('gets the front-desk dashboard only', async () => {
      const res = await secretary.get('/api/dashboard/stats');
      expect(res.status).toBe(200);
      expect(res.body.clinical).toBe(false);
      expect(res.body.totalPatients).toBe(2);
      for (const key of ['activeSessions', 'screeningsToday', 'completedToday', 'recentScreenings', 'screeningDays']) {
        expect(res.body, key).not.toHaveProperty(key);
      }
      expect(Object.keys(res.body.trends)).toEqual(['patients']);
      expect(JSON.stringify(res.body)).not.toContain('Ana Synthetic');

      const doc = await doctor.get('/api/dashboard/stats');
      expect(doc.body.clinical).toBe(true);
      expect(doc.body.recentScreenings.length).toBe(2);
    });
  });

  describe('Doctor / Specialist', () => {
    it('reads every clinical resource', async () => {
      for (const url of [
        '/api/screenings',
        `/api/screenings/${released}`,
        `/api/screenings/${released}/timings`,
        `/api/screenings/${released}/reports`,
        `/api/patients/${patientAId}/screenings`,
        '/api/print/queue',
        '/api/audit-logs/mine',
        '/api/camera/status',
        '/api/gpio/status',
      ]) {
        expect((await doctor.get(url)).status, url).toBe(200);
      }
      const detail = await doctor.get(`/api/screenings/${released}`);
      expect(detail.body.aiResults.length).toBeGreaterThan(0);
      expect(detail.body.releaseEligibility).toBeDefined();
      const pdf = await doctor.get(`/api/screenings/${released}/reports/patient_sheet/pdf`);
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toMatch(/pdf/);
      const img = await doctor.get(`/api/camera/captures/${captureFile}`);
      expect(img.status).toBe(200);
      expect(img.headers['content-type']).toMatch(/image/);
      const record = await doctor.get(`/api/patients/${patientAId}`);
      expect(record.body.screenings).toHaveLength(2);
      expect(record.body).not.toHaveProperty('screeningsHidden');
      // Unknown ids are still a plain 404 for an authorized operator.
      expect((await doctor.get(`/api/screenings/${MISSING}`)).status).toBe(404);
    });

    it('runs and releases a screening', async () => {
      const id = await screenedSession(patientBId, true);
      const rel = await doctor.post(`/api/screenings/${id}/release`);
      expect(rel.status).toBe(200);
      expect(rel.body.screening.reviewed_by).toBe(doctorId);
    });
  });

  describe('Admin and SuperAdmin (approved matrix)', () => {
    it.each(['admin', 'superadmin'] as const)('%s keeps clinical reads and the release override', async (who) => {
      const a = who === 'admin' ? admin : superadmin;
      for (const url of [`/api/screenings/${released}`, `/api/screenings/${released}/reports/patient_sheet/pdf`, '/api/print/queue']) {
        expect((await a.get(url)).status, url).toBe(200);
      }
      expect((await a.get('/api/dashboard/stats')).body.clinical).toBe(true);
      expect((await a.post(`/api/screenings/${pending}/release`)).status).toBe(200);
      // Own-activity is the Doctor's page; staff-wide logs are the Admin's (unchanged).
      expect((await a.get('/api/audit-logs/mine')).status).toBe(403);
    });
  });

  describe('unassigned Health Worker', () => {
    it('stays fail-closed on every clinical route', async () => {
      const legacy = await agentFor('legacy@test.local');
      for (const url of clinicalReads()) {
        const res = await legacy.get(url);
        expect(res.status, url).toBe(403);
        expect(res.body.error.code, url).toBe('ROLE_NOT_ASSIGNED');
      }
      for (const [url, body] of clinicalWrites()) {
        expect((await legacy.post(url).send(body)).body.error.code, url).toBe('ROLE_NOT_ASSIGNED');
      }
      expect((await legacy.get(`/api/patients/${patientAId}`)).body.error.code).toBe('ROLE_NOT_ASSIGNED');
    });
  });

  describe('patient data isolation', () => {
    it("a patient can't read another patient's clinical data", async () => {
      for (const url of [
        `/api/screenings/${released}`,
        `/api/screenings/${released}/timings`,
        `/api/screenings/${released}/reports`,
        `/api/screenings/${released}/reports/patient_sheet/pdf`,
        `/api/patients/${patientAId}`,
        `/api/patients/${patientAId}/screenings`,
      ]) {
        const res = await patientB.get(url);
        expect(res.status, url).toBe(403);
        expect(leaks(res.body), url).toEqual([]);
      }
    });

    it('a patient reads their own released results, never staff-only routes', async () => {
      for (const url of [`/api/screenings/${released}`, `/api/screenings/${released}/reports/patient_sheet/pdf`, `/api/patients/${patientAId}/screenings`]) {
        expect((await patientA.get(url)).status, url).toBe(200);
      }
      // Unreleased: still hidden.
      expect((await patientA.get(`/api/screenings/${pending}`)).body.error.code).toBe('RESULTS_NOT_RELEASED');
      for (const url of ['/api/screenings', '/api/dashboard/stats', `/api/camera/captures/${captureFile}`, '/api/print/queue']) {
        const res = await patientA.get(url);
        expect(res.status, url).toBe(403);
      }
      expect((await patientA.post(`/api/screenings/${pending}/release`)).status).toBe(403);
    });
  });

  describe('Socket.IO', () => {
    let port: number;
    let sockets: Socket[] = [];
    beforeEach(() => {
      attachSocket(ctx.server, ctx.db, ctx.config);
      port = ctx.port;
      sockets = [];
    });
    afterEach(() => {
      for (const s of sockets) s.disconnect();
    });
    const open = async (email: string) => {
      const s = await connect(port, await loginCookie(ctx.app, email, 'password-123'));
      sockets.push(s);
      return s;
    };

    it('a Secretary cannot join any screening room, real or unknown, and gets no stale probe', async () => {
      const sec = await open('sec@test.local');
      const stale: unknown[] = [];
      sec.on('screening:stale', (m) => stale.push(m));
      expect(await join(sec, released)).toEqual({ ok: false, reason: 'forbidden' });
      expect(await join(sec, MISSING)).toEqual({ ok: false, reason: 'forbidden' });
      await sleep(50);
      expect(stale).toEqual([]);
    });

    it('clinical live events reach the Doctor, never the Secretary', async () => {
      const doc = await open('doc@test.local');
      const sec = await open('sec@test.local');
      const secEvents: string[] = [];
      sec.onAny((event) => secEvents.push(event));
      const docEvents: string[] = [];
      doc.onAny((event) => docEvents.push(event));
      expect((await join(doc, pending)).ok).toBe(true);
      // Direct emit (what /analyze does) and a whole real walk-in session.
      emitScreeningEvent(pending, 'screening:result', { eye: 'od', classification: 'cataract', confidence: 0.9 });
      await screenedSession(patientBId, true);
      await sleep(100);
      expect(docEvents).toContain('screening:result');
      expect(secEvents).toEqual([]);
    });

    it('a changed clinic role drops the socket; the old session cannot come back', async () => {
      const cookie = await loginCookie(ctx.app, 'doc@test.local', 'password-123');
      const doc = await connect(port, cookie);
      sockets.push(doc);
      expect((await join(doc, pending)).ok).toBe(true);
      const dropped = new Promise<string>((resolve) => doc.on('disconnect', resolve));
      const res = await superadmin.put(`/api/users/${doctorId}/clinic-role`).send({ subrole: 'secretary' });
      expect(res.status).toBe(200);
      expect(await dropped).toBe('io server disconnect');
      await expect(connect(port, cookie)).rejects.toThrow();
      expect((await request(ctx.app).get(`/api/screenings/${pending}`).set('Cookie', cookie)).status).toBe(401);
      // Signed in again: now a Secretary, refused.
      const again = await open('doc@test.local');
      expect(await join(again, pending)).toEqual({ ok: false, reason: 'forbidden' });
    });

    it('joins are re-checked against the database, not the connect-time role', async () => {
      const doc = await open('doc@test.local');
      expect((await join(doc, pending)).ok).toBe(true);
      // A role removed without a session revocation (defense in depth).
      ctx.db.prepare(`UPDATE users SET subrole = 'secretary' WHERE id = ?`).run(doctorId);
      expect(await join(doc, released)).toEqual({ ok: false, reason: 'forbidden' });
      ctx.db.prepare(`UPDATE users SET subrole = NULL WHERE id = ?`).run(doctorId);
      expect(await join(doc, released)).toEqual({ ok: false, reason: 'role_not_assigned' });
    });
  });

  describe('session revocation', () => {
    it('Doctor → Secretary takes clinical access away at once, and back again with a note', async () => {
      expect((await doctor.get(`/api/screenings/${released}`)).status).toBe(200);
      expect((await superadmin.put(`/api/users/${doctorId}/clinic-role`).send({ subrole: 'secretary' })).body.sessionsRevoked).toBeGreaterThan(0);
      expect((await doctor.get(`/api/screenings/${released}`)).status).toBe(401);
      const asSecretary = await agentFor('doc@test.local');
      expect((await asSecretary.get(`/api/screenings/${released}`)).status).toBe(403);

      expect((await superadmin.put(`/api/users/${doctorId}/clinic-role`).send({ subrole: 'doctor', authorizationNote: NOTE })).status).toBe(200);
      expect((await asSecretary.get(`/api/screenings/${released}`)).status).toBe(401);
      expect((await (await agentFor('doc@test.local')).get(`/api/screenings/${released}`)).status).toBe(200);
    });
  });
});
