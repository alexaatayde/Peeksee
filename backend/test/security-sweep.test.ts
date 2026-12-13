import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import express from 'express';
import pino from 'pino';
import { io as ioc, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { createRequestLogger } from '../src/lib/logRedaction.js';
import { PRIVACY_NOTICE_VERSION } from '../src/services/consentService.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * P8 security re-audit. Instead of a hand-picked URL list, this walks EVERY
 * route registered on the Express app and calls it as each role, with real
 * and guessed identifiers, then checks the answer:
 *  - Secretary: every clinical route is refused; no successful answer anywhere
 *    carries screening, image, AI, report or review data;
 *  - Doctor: every front-desk operation (register, invite, link, book,
 *    confirm, decline, cancel, reschedule, No-Show, correction) is refused and
 *    changes nothing;
 *  - Patient: nothing of another patient's, and no staff route answers;
 *  - invalid clinic-role assignments, stale sockets after sign-out, and the
 *    request log (no cookies, passwords or tokens).
 * Synthetic people, one temporary encrypted database (read-mostly sweep), mock hardware.
 */

type Agent = ReturnType<typeof request.agent>;
type Layer = { route?: { path: string; methods: Record<string, boolean> }; name: string; regexp: RegExp; handle: { stack?: Layer[] } };
const TZ = 'Asia/Manila';
const PW = 'password-123';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const MISSING = 987654;

function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}

/** Every [METHOD, path] the app serves (Express 4 router stack). */
function allRoutes(app: unknown): [string, string][] {
  const prefix = (re: RegExp) => re.source.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '').replace(/\\\//g, '/');
  const out: [string, string][] = [];
  const walk = (stack: Layer[], base: string) => {
    for (const l of stack) {
      if (l.route) for (const m of Object.keys(l.route.methods)) out.push([m.toUpperCase(), `${base}${l.route.path}`.replace(/\/$/, '') || '/']);
      else if (l.name === 'router' && l.handle.stack) walk(l.handle.stack, base + prefix(l.regexp));
    }
  };
  walk((app as { _router: { stack: Layer[] } })._router.stack, '');
  return out;
}

let ctx: TestContext;
let secretary: Agent, doctor: Agent, admin: Agent, superadmin: Agent, patientA: Agent;
let recordA: string, recordB: string;
let screeningB: number, consentB: number, apptBPending: number, apptBConfirmed: number, apptBNoShow: number;
let screeningCode: string, captureFile: string, invitedRecord: string;
let secretaryId: number, doctorId: number;
let routes: [string, string][];

async function agentFor(email: string, patient = false, password = PW): Promise<Agent> {
  const a = request.agent(ctx.app);
  const res = await a.post(patient ? '/api/auth/patient/login' : loginPath(email)).send({ email, password });
  expect(res.status, email).toBe(200);
  return a;
}

beforeAll(async () => {
  ctx = await createTestContext({ CLINIC_TIMEZONE: TZ });
  secretaryId = await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', PW, { subrole: 'secretary' });
  doctorId = await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', PW, { subrole: 'doctor' });
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  const ptA = await insertActiveUser(ctx.db, 'patient', 'pa@test.local');
  const ptB = await insertActiveUser(ctx.db, 'patient', 'pb@test.local');
  secretary = await agentFor('sec@test.local');
  doctor = await agentFor('doc@test.local');
  admin = await agentFor('admin@test.local');
  superadmin = await agentFor(ctx.config.SUPERADMIN_EMAIL, false, ctx.config.SUPERADMIN_PASSWORD);

  recordA = (await secretary.post('/api/patients').send({ fullName: 'Ana Synthetic', dob: '1950-05-05', gender: 'female' })).body.patient.id;
  recordB = (await secretary.post('/api/patients').send({ fullName: 'Ben Synthetic', dob: '1948-02-02', gender: 'male' })).body.patient.id;
  invitedRecord = (
    await secretary.post('/api/patients').send({ fullName: 'Ivy Invited', dob: '1966-06-06', gender: 'female', email: 'ivy@test.local', invite: true })
  ).body.patient.id;
  ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptA, recordA);
  ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptB, recordB);
  patientA = await agentFor('pa@test.local', true);

  // Patient B: consent, a released screening with images, AI result and both reports.
  const c = await doctor
    .post(`/api/patients/${recordB}/consents/assisted`)
    .send({ requestId: randomUUID(), noticeVersion: PRIVACY_NOTICE_VERSION, care: 'granted', signaturePng: PNG, signedBy: 'Ben Synthetic', signerRelationship: 'self' });
  expect(c.status).toBe(201);
  consentB = (ctx.db.prepare(`SELECT id FROM consents WHERE patient_id = (SELECT id FROM patients WHERE uuid = ?) LIMIT 1`).get(recordB) as { id: number }).id;
  screeningB = (await doctor.post('/api/screenings').send({ patientId: recordB, laterality: 'od' })).body.screening.id;
  await doctor.post(`/api/screenings/${screeningB}/capture`).send({ eye: 'od' });
  await doctor.post(`/api/screenings/${screeningB}/analyze`).send({ eye: 'od' });
  await doctor.post(`/api/screenings/${screeningB}/finish`);
  for (const t of ['patient_sheet', 'provider_chart']) await doctor.post(`/api/screenings/${screeningB}/reports/${t}/generate`);
  expect((await doctor.post(`/api/screenings/${screeningB}/release`)).status).toBe(200);
  screeningCode = (ctx.db.prepare(`SELECT screening_code FROM screenings WHERE id = ?`).get(screeningB) as { screening_code: string }).screening_code;
  captureFile = path.basename((ctx.db.prepare(`SELECT image_path FROM screening_images WHERE screening_id = ? LIMIT 1`).get(screeningB) as { image_path: string }).image_path);

  // Patient B: a Pending, a Confirmed, and a No-Show appointment.
  apptBPending = (await secretary.post('/api/appointments').send({ patientId: recordB, start: at(5, 10) })).body.appointment.id;
  apptBConfirmed = (await secretary.post('/api/appointments').send({ patientId: recordB, start: at(6, 10), confirm: true })).body.appointment.id;
  apptBNoShow = (await secretary.post('/api/appointments').send({ patientId: recordB, start: at(7, 10), confirm: true })).body.appointment.id;
  const past = at(-2, 10);
  ctx.db.prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`).run(past, new Date(Date.parse(past) + 3_600_000).toISOString(), apptBNoShow);
  expect((await secretary.patch(`/api/appointments/${apptBNoShow}`).send({ status: 'no_show' })).status).toBe(200);

  routes = allRoutes(ctx.app);
}, 60_000);
afterAll(() => ctx.cleanup());

/** Fills a route's parameters with real ids (B's) or guessed ones. */
function fill(p: string, guess: boolean): string {
  const id = p.startsWith('/api/screenings')
    ? String(guess ? MISSING : screeningB)
    : p.startsWith('/api/patients')
      ? guess ? randomUUID() : recordB
      : p.startsWith('/api/appointments')
        ? String(guess ? MISSING : apptBConfirmed)
        : String(guess ? MISSING : 1);
  return p
    .replace(':portal', 'staff')
    .replace(':id', id)
    .replace(':type', 'patient_sheet')
    .replace(':consentId', String(guess ? MISSING : consentB))
    .replace(':filename', guess ? `${randomUUID()}.png` : captureFile);
}
async function call(agent: Agent, method: string, url: string, body: Record<string, unknown> = {}) {
  const m = method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  return m === 'get' ? agent.get(url) : agent[m](url).send(body);
}
/** Clinical content that must never reach the Secretary. */
const clinicalLeaks = (res: request.Response): string[] => {
  const ct = String(res.headers['content-type'] ?? '');
  if (/pdf|image\//.test(ct)) return [`binary ${ct}`];
  const text = JSON.stringify(res.body ?? '') + (typeof res.text === 'string' ? res.text : '');
  return [screeningCode, captureFile, '"classification"', '"confidence"', 'image_path', 'heatmap', 'pending_review', 'reviewed_by', 'findings_json', 'report_pdf']
    .filter((s) => text.includes(s));
};

/** Never swept: sign-in/out and self-service account flows (own data only), public metadata. */
const SKIP = [/^\/api\/auth\//, /^\/api\/settings\//, /^\/api\/sync/, /^\/api\/meta$/, /^\/api\/health$/, /^\/api\/consents\/notice$/];
/** Clinical, device, hardware and administration routes: a Secretary is refused outright. */
const SECRETARY_REFUSED = [
  /^\/api\/screenings/,
  /^\/api\/camera/,
  /^\/api\/gpio/,
  /^\/api\/print/,
  /^\/api\/system/,
  /^\/api\/users/,
  /^\/api\/admin/,
  /^\/api\/email-outbox/,
  /^\/api\/audit-logs/,
  /^\/api\/patients\/:id\/screenings$/,
  /^\/api\/appointments\/:id\/correct-no-show$/,
];

describe('route inventory', () => {
  it('is what this audit expects (a new route must be classified here first)', () => {
    expect(routes.length).toBe(126);
    expect(routes).toContainEqual(['POST', '/api/appointments/:id/correct-no-show']);
  });
});

describe('Secretary: every route, real and guessed ids', () => {
  it('clinical, device and admin routes are refused; no answer anywhere carries clinical data', async () => {
    const problems: string[] = [];
    for (const [method, p] of routes) {
      if (SKIP.some((r) => r.test(p))) continue;
      for (const guess of [false, true]) {
        const url = fill(p, guess);
        const res = await call(secretary, method, url);
        if (SECRETARY_REFUSED.some((r) => r.test(p)) && res.status !== 403) problems.push(`${method} ${url} → ${res.status} (want 403)`);
        const leaks = clinicalLeaks(res);
        if (res.status < 400 && leaks.length) problems.push(`${method} ${url} → ${res.status} leaks ${leaks.join(', ')}`);
      }
    }
    expect(problems).toEqual([]);
    // Nothing the sweep sent changed the clinical record.
    expect(ctx.db.prepare(`SELECT status FROM screenings WHERE id = ?`).get(screeningB)).toEqual({ status: 'released' });
  }, 60_000);

  it('the appointment list and record view for the Secretary carry no screening link or status', async () => {
    const list = await secretary.get('/api/appointments');
    expect(list.status).toBe(200);
    expect(clinicalLeaks(list)).toEqual([]);
    expect(JSON.stringify(list.body)).not.toContain('"screening"');
    const rec = await secretary.get(`/api/patients/${recordB}`);
    expect(rec.status).toBe(200);
    expect(clinicalLeaks(rec)).toEqual([]);
  });
});

describe('Doctor: front-desk operations by direct API call', () => {
  it('register, invite, link, book, confirm, decline, cancel, reschedule, No-Show and correction are refused; nothing changes', async () => {
    const snapshot = () =>
      JSON.stringify([
        ctx.db.prepare(`SELECT id, status, scheduled_at FROM appointments ORDER BY id`).all(),
        ctx.db.prepare(`SELECT uuid, full_name, phone, email, user_id, status, deleted_at FROM patients ORDER BY id`).all(),
        ctx.db.prepare(`SELECT id, purpose, used_at, revoked_at FROM email_tokens ORDER BY id`).all(),
      ]);
    const before = snapshot();
    const attempts: [string, string, Record<string, unknown>][] = [
      ['POST', '/api/patients', { fullName: 'Doc Registered', dob: '1970-01-01', gender: 'male' }],
      ['POST', '/api/patients/possible-duplicates', { fullName: 'Ben Synthetic', dob: '1948-02-02' }],
      ['PATCH', `/api/patients/${recordB}`, { phone: '+63 917 000 9999' }],
      ['DELETE', `/api/patients/${recordB}`, {}],
      ['GET', `/api/patients/${invitedRecord}/invitation`, {}],
      ['POST', `/api/patients/${invitedRecord}/invitation`, {}],
      ['POST', `/api/patients/${invitedRecord}/invitation/revoke`, {}],
      ['POST', `/api/patients/${recordB}/link-account`, { code: 'ABCD-1234' }],
      ['POST', `/api/patients/${recordB}/reassign-email`, { email: 'x@test.local' }],
      ['POST', `/api/patients/${recordB}/verify-email`, {}],
      ['POST', '/api/appointments', { patientId: recordB, start: at(9, 10) }],
      ['POST', '/api/appointments', { patientId: recordB, start: at(9, 13), confirm: true }],
      ['PATCH', `/api/appointments/${apptBPending}`, { status: 'confirmed' }],
      ['PATCH', `/api/appointments/${apptBPending}`, { status: 'declined' }],
      ['PATCH', `/api/appointments/${apptBConfirmed}`, { status: 'cancelled' }],
      ['PATCH', `/api/appointments/${apptBConfirmed}`, { status: 'no_show' }],
      ['PATCH', `/api/appointments/${apptBConfirmed}`, { scheduledAt: at(10, 10) }],
      ['POST', `/api/appointments/${apptBNoShow}/correct-no-show`, { reason: 'Doctor tries to correct', scheduledAt: at(11, 10) }],
    ];
    const answers = [];
    for (const [m, url, body] of attempts) answers.push(`${m} ${url} → ${(await call(doctor, m, url, body)).status}`);
    // 403 (no capability), or 404 where the Doctor's view hides the record (Pending / No-Show appointments).
    expect(answers.filter((a) => !/→ 40[34]$/.test(a))).toEqual([]);
    expect(snapshot()).toBe(before);
    // Clinical work stays available to the Doctor.
    expect((await doctor.get(`/api/screenings/${screeningB}`)).status).toBe(200);
  });
});

describe('Patient: another patient’s data and staff routes', () => {
  it("nothing of patient B's is reachable by patient A, by real or guessed id", async () => {
    const other = [
      `/api/patients/${recordB}`,
      `/api/patients/${recordB}/screenings`,
      `/api/patients/${recordB}/consents`,
      `/api/patients/${recordB}/consents/${consentB}/signature`,
      `/api/patients/${recordB}/age`,
      `/api/patients/${recordB}/invitation`,
      `/api/screenings/${screeningB}`,
      `/api/screenings/${screeningB}/timings`,
      `/api/screenings/${screeningB}/reports`,
      `/api/screenings/${screeningB}/reports/patient_sheet/pdf`,
      `/api/screenings/${screeningB}/reports/provider_chart/pdf`,
      `/api/camera/captures/${captureFile}`,
      `/api/appointments/${apptBConfirmed}`,
      `/api/screenings/${MISSING}`,
      `/api/patients/${randomUUID()}`,
    ];
    for (const url of other) {
      const res = await patientA.get(url);
      expect(res.status, url).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(res.body), url).not.toContain('Ben Synthetic');
    }
    expect((await patientA.patch(`/api/appointments/${apptBConfirmed}`).send({ status: 'cancelled' })).status).toBeGreaterThanOrEqual(400);
    expect((await patientA.post(`/api/appointments/${apptBConfirmed}/cancel`)).status).toBeGreaterThanOrEqual(400);
    expect((await patientA.get('/api/appointments')).body.appointments).toEqual([]);
    expect(ctx.db.prepare(`SELECT status FROM appointments WHERE id = ?`).get(apptBConfirmed)).toEqual({ status: 'confirmed' });
  });

  it('no staff, clinical or admin route answers a patient', async () => {
    const PATIENT_OK = [
      /^\/api\/patients\/me/,
      /^\/api\/appointments(\/slots)?$/,
      /^\/api\/appointments\/:id(\/cancel)?$/,
      /^\/api\/patients\/:id(\/screenings|\/consents|\/age)?$/, // own record only (checked above for others)
      /^\/api\/screenings\/:id(\/timings|\/reports|\/reports\/:type\/pdf)?$/, // own released only
      /^\/api\/facilities$/,
    ];
    const problems: string[] = [];
    for (const [method, p] of routes) {
      if (SKIP.some((r) => r.test(p)) || PATIENT_OK.some((r) => r.test(p))) continue;
      const res = await call(patientA, method, fill(p, false));
      if (res.status < 400) problems.push(`${method} ${p} → ${res.status}`);
    }
    expect(problems).toEqual([]);
  }, 60_000);
});

describe('invalid role assignments', () => {
  it('unknown subroles, non-health-worker targets and non-SuperAdmin callers are refused; nothing changes', async () => {
    const docBefore = ctx.db.prepare(`SELECT role, subrole FROM users WHERE id = ?`).get(doctorId);
    const adminId = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'admin@test.local'`).get() as { id: number }).id;
    const ptId = (ctx.db.prepare(`SELECT id FROM users WHERE email = 'pa@test.local'`).get() as { id: number }).id;
    const tries: [Agent, number, Record<string, unknown>][] = [
      [superadmin, doctorId, { subrole: 'nurse' }],
      [superadmin, doctorId, { subrole: 'superadmin' }],
      [superadmin, adminId, { subrole: 'doctor', authorizationNote: 'x'.repeat(40) }],
      [superadmin, ptId, { subrole: 'secretary' }],
      [superadmin, MISSING, { subrole: 'secretary' }],
      [admin, doctorId, { subrole: 'secretary' }],
      [secretary, secretaryId, { subrole: 'doctor', authorizationNote: 'x'.repeat(40) }],
      [doctor, secretaryId, { subrole: 'doctor', authorizationNote: 'x'.repeat(40) }],
    ];
    for (const [who, id, body] of tries) {
      const res = await who.put(`/api/users/${id}/clinic-role`).send(body);
      expect(res.status, `${id} ${JSON.stringify(body)}`).toBeGreaterThanOrEqual(400);
    }
    expect(ctx.db.prepare(`SELECT role, subrole FROM users WHERE id = ?`).get(doctorId)).toEqual(docBefore);
    expect(ctx.db.prepare(`SELECT subrole FROM users WHERE id = ?`).get(adminId)).toEqual({ subrole: null });
    expect(ctx.db.prepare(`SELECT subrole FROM users WHERE id = ?`).get(ptId)).toEqual({ subrole: null });
    // A Secretary's session still cannot reach clinical data afterwards.
    expect((await secretary.get(`/api/screenings/${screeningB}`)).status).toBe(403);
  });
});

describe('stale sockets and the request log', () => {
  it('signing out drops the live socket, and the old cookie cannot reconnect or read', async () => {
    attachSocket(ctx.server, ctx.db, ctx.config);
    await insertActiveUser(ctx.db, 'healthworker', 'doc2@test.local', PW, { subrole: 'doctor' });
    const login = await request(ctx.app).post(loginPath('doc2@test.local')).send({ email: 'doc2@test.local', password: PW });
    const cookie = (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const connect = () =>
      new Promise<Socket>((resolve, reject) => {
        const s = ioc(`http://127.0.0.1:${ctx.port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
        s.on('connect', () => resolve(s));
        s.on('connect_error', reject);
      });
    const socket = await connect();
    const dropped = new Promise<void>((r) => socket.on('disconnect', () => r()));
    expect((await request(ctx.app).post('/api/auth/logout').set('Cookie', cookie)).status).toBeLessThan(300);
    await dropped;
    await expect(connect()).rejects.toBeTruthy();
    expect((await request(ctx.app).get(`/api/screenings/${screeningB}`).set('Cookie', cookie)).status).toBe(401);
  });

  it('the request log holds no session cookie, password, or invitation / reset token', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'trace' }, new Writable({ write: (chunk, _e, cb) => (lines.push(String(chunk)), cb()) }));
    const logged = express();
    logged.use(createRequestLogger(logger));
    logged.use(ctx.app);
    const a = request.agent(logged);
    const login = await a.post(loginPath('sec@test.local')).send({ email: 'sec@test.local', password: PW });
    const cookies = (login.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0].split('=')[1]);
    await a.get('/api/appointments');
    await a.get(`/api/patients/${recordB}`);
    const token = 'tok_' + randomUUID().replace(/-/g, '');
    await request(logged).post('/api/auth/patient/invitation/check').send({ token });
    await request(logged).get(`/activate-account?token=${token}`);
    await request(logged).get(`/reset-password?token=${token}&x=1`);
    await request(logged).post('/api/auth/patient/login').send({ email: 'pa@test.local', password: 'Wrong-but-secret-77' });
    const text = lines.join('\n');
    expect(lines.length).toBeGreaterThan(5);
    for (const secret of [...cookies, PW, 'Wrong-but-secret-77', token]) expect(text).not.toContain(secret);
    expect(text.toLowerCase()).not.toMatch(/"cookie"|set-cookie/);
  });
});
