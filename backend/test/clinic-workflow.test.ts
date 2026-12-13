import { io as ioc, type Socket } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { attachSocket } from '../src/socket.js';
import { PRIVACY_NOTICE_VERSION } from '../src/services/consentService.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createTestContext, insertActiveUser, loginCookie, loginPath, type TestContext } from './helpers.js';

/**
 * Phase 3 of the Secretary / Doctor split: front-desk and clinical work on the
 * appointment workflow, patient registration and consent, each by capability
 * and enforced by the server (direct API calls only). Synthetic accounts and
 * a temporary encrypted database only.
 */

const TZ = 'Asia/Manila';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
type Agent = ReturnType<typeof request.agent>;

function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}
let rid = 0;
const requestId = () => `00000000-0000-4000-8000-${String(++rid).padStart(12, '0')}`;

function connect(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = ioc(`http://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie }, reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

describe('clinic workflow by role (P3)', () => {
  let ctx: TestContext;
  let secretary: Agent;
  let doctor: Agent;
  let admin: Agent;
  let patient: Agent;
  let secretaryId: number;
  let doctorId: number;
  /** The patient account's own record (Patient ID issued, account linked). */
  let ownRecord: string;

  async function login(email: string, patientPortal = false): Promise<Agent> {
    const a = request.agent(ctx.app);
    const res = patientPortal
      ? await a.post('/api/auth/patient/login').send({ email, password: 'password-123' })
      : await a.post(loginPath(email)).send({ email, password: 'password-123' });
    expect(res.status, email).toBe(200);
    return a;
  }
  const audits = (action: string, entityId?: number) =>
    ctx.db
      .prepare(`SELECT actor_id, details FROM audit_logs WHERE action = ? ${entityId ? 'AND entity_id = ?' : ''} ORDER BY id`)
      .all(...(entityId ? [action, entityId] : [action])) as { actor_id: number; details: string | null }[];
  const status = (id: number) => (ctx.db.prepare(`SELECT status FROM appointments WHERE id = ?`).get(id) as { status: string }).status;

  async function registered(name: string): Promise<string> {
    const res = await secretary.post('/api/patients').send({ fullName: name, dob: '1955-03-04', gender: 'female' });
    expect(res.status).toBe(201);
    return res.body.patient.id as string;
  }
  async function consented(patientId: string, by: Agent = secretary) {
    const res = await by
      .post(`/api/patients/${patientId}/consents/assisted`)
      .send({ requestId: requestId(), noticeVersion: PRIVACY_NOTICE_VERSION, care: 'granted', signaturePng: PNG, signedBy: 'Synthetic Signer', signerRelationship: 'self' });
    expect(res.status).toBe(201);
  }
  /** Patient's online request (Pending). */
  async function requested(days = 1, h = 10, m = 0, by: Agent = patient): Promise<number> {
    const res = await by.post('/api/appointments').send({ start: at(days, h, m) });
    expect(res.status).toBe(201);
    expect(res.body.appointment.status).toBe('pending');
    return res.body.appointment.id as number;
  }

  beforeEach(async () => {
    ctx = await createTestContext({ CLINIC_TIMEZONE: TZ, CONSENT_REQUIRED: true });
    secretaryId = await insertActiveUser(ctx.db, 'healthworker', 'sec@test.local', 'password-123', { subrole: 'secretary' });
    doctorId = await insertActiveUser(ctx.db, 'healthworker', 'doc@test.local', 'password-123', { subrole: 'doctor' });
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const ptUser = await insertActiveUser(ctx.db, 'patient', 'pt@test.local');
    secretary = await login('sec@test.local');
    doctor = await login('doc@test.local');
    admin = await login('admin@test.local');
    ownRecord = await registered('Paz Portal');
    ctx.db.prepare(`UPDATE patients SET user_id = ?, verified_at = datetime('now') WHERE uuid = ?`).run(ptUser, ownRecord);
    patient = await login('pt@test.local', true);
  });
  afterEach(() => {
    vi.useRealTimers();
    ctx.cleanup();
  });

  describe('patient registration and demographics', () => {
    it('the Secretary registers a walk-in and edits contact details; both are audited as theirs', async () => {
      const id = await registered('Walk In');
      const row = ctx.db.prepare(`SELECT id FROM patients WHERE uuid = ?`).get(id) as { id: number };
      expect(audits('patient.created', row.id)).toEqual([expect.objectContaining({ actor_id: secretaryId })]);
      const edit = await secretary.patch(`/api/patients/${id}`).send({ phone: '+63 900 000 0002', address: 'Synthetic St.' });
      expect(edit.status).toBe(200);
      expect(edit.body.patient.phone).toBe('+63 900 000 0002');
      expect(audits('patient.updated', row.id)).toEqual([expect.objectContaining({ actor_id: secretaryId })]);
      expect((await secretary.get('/api/patients?q=Walk')).body.total).toBe(1);
    });

    it('the Doctor can search the directory but cannot register, edit demographics or manage the online account', async () => {
      const id = await registered('Desk Only');
      expect((await doctor.get('/api/patients?q=Desk')).body.total).toBe(1);
      expect((await doctor.get(`/api/patients/${id}`)).status).toBe(200);
      const before = ctx.db.prepare(`SELECT count(*) AS n FROM patients`).get();
      for (const [method, url, body] of [
        ['post', '/api/patients', { fullName: 'Not Mine', dob: '1950-01-01', gender: 'male' }],
        ['patch', `/api/patients/${id}`, { phone: '+63 900 000 0003' }],
        ['post', `/api/patients/${id}/link-account`, { code: 'ABCD-EFGH' }],
        ['post', `/api/patients/${id}/reassign-email`, { email: 'x@test.local' }],
        ['patch', '/api/patients/00000000-0000-4000-8000-000000000000', { phone: '1' }],
      ] as const) {
        const res = await doctor[method](url).send(body);
        expect(res.status, url).toBe(403);
        expect(res.body.error.code, url).toBe('FORBIDDEN');
      }
      expect(ctx.db.prepare(`SELECT count(*) AS n FROM patients`).get()).toEqual(before);
    });

    it('offline sync applies the same rules per change', async () => {
      const write = { clientUuid: 'p3-offline-0001', op: 'patient_create', data: { fullName: 'Offline One', dob: '1950-01-01', gender: 'male' }, updatedAt: new Date().toISOString() };
      const byDoctor = await doctor.post('/api/sync').send({ writes: [write] });
      expect(byDoctor.status).toBe(200);
      expect(byDoctor.body.results[0]).toMatchObject({ ok: false, code: 'FORBIDDEN' });
      const bySecretary = await secretary.post('/api/sync').send({ writes: [write] });
      expect(bySecretary.body.results[0].ok).toBe(true);
    });
  });

  describe('appointments: booking and confirmation', () => {
    it('patients can still request outside clinic hours; requests stay Pending', async () => {
      // 22:30 in the clinic's zone tomorrow, for the 08:30 slot the morning after
      // (signed in at that time, so the session is current).
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(at(1, 22, 30)));
      const late = await login('pt@test.local', true);
      const id = await requested(2, 8, 30, late);
      expect(status(id)).toBe('pending');
      vi.useRealTimers();
      // A patient can't confirm their own request.
      const self = await patient.post('/api/appointments').send({ start: at(2, 10), confirm: true });
      expect(self.status).toBe(400);
    });

    it('the Secretary sees Pending requests and confirms an eligible one; it is audited', async () => {
      const id = await requested();
      const list = await secretary.get('/api/appointments?status=pending');
      expect(list.body.appointments.map((a: { id: number }) => a.id)).toEqual([id]);
      const ok = await secretary.patch(`/api/appointments/${id}`).send({ status: 'confirmed' });
      expect(ok.status).toBe(200);
      expect(ok.body.appointment).toMatchObject({ status: 'confirmed', healthWorker: { name: 'Test healthworker' } });
      expect(audits('appointment.updated', id)).toEqual([{ actor_id: secretaryId, details: JSON.stringify({ from: 'pending', to: 'confirmed' }) }]);
      // Repeating it is a no-op, not a second audit row.
      expect((await secretary.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(200);
      expect(audits('appointment.updated', id)).toHaveLength(1);
    });

    it('a Secretary booking is Pending by default, or Confirmed at once — with the same slot rules', async () => {
      const p = await registered('Desk Booked');
      const pending = await secretary.post('/api/appointments').send({ patientId: p, start: at(3, 10) });
      expect(pending.status).toBe(201);
      expect(pending.body.appointment.status).toBe('pending');
      const confirmed = await secretary.post('/api/appointments').send({ patientId: p, start: at(3, 13), confirm: true });
      expect(confirmed.status).toBe(201);
      expect(confirmed.body.appointment.status).toBe('confirmed');
      expect(JSON.parse(audits('appointment.booked', confirmed.body.appointment.id)[0].details!)).toMatchObject({ status: 'confirmed' });
      // Double booking, invalid and past slots are refused however it is booked.
      expect((await secretary.post('/api/appointments').send({ patientId: p, start: at(3, 13), confirm: true })).body.error.code).toBe('SLOT_TAKEN');
      expect((await secretary.post('/api/appointments').send({ patientId: p, start: at(3, 9, 15), confirm: true })).body.error.code).toBe('INVALID_SLOT');
      expect((await secretary.post('/api/appointments').send({ patientId: p, start: at(-1, 10), confirm: true })).body.error.code).toBe('SLOT_IN_PAST');
    });

    it('the Doctor cannot book, confirm, decline, cancel or reschedule — by direct API call', async () => {
      const id = await requested();
      const p = await registered('Not For Doctor');
      expect((await doctor.post('/api/appointments').send({ patientId: p, start: at(4, 10) })).status).toBe(403);
      for (const body of [{ status: 'confirmed' }, { status: 'declined' }, { status: 'cancelled' }, { scheduledAt: at(5, 10) }, { notes: 'x' }]) {
        const res = await doctor.patch(`/api/appointments/${id}`).send(body);
        expect(res.status, JSON.stringify(body)).toBe(403);
      }
      // Same answer for an unknown appointment.
      expect((await doctor.patch('/api/appointments/987654').send({ status: 'confirmed' })).status).toBe(403);
      expect(status(id)).toBe('pending');
      expect(audits('appointment.updated', id)).toEqual([]);
    });

    it('only eligible requests are confirmed; invalid transitions are refused', async () => {
      const expired = await requested();
      // Fixture: the slot has since passed.
      ctx.db.prepare(`UPDATE appointments SET scheduled_at = ?, ends_at = ? WHERE id = ?`).run(at(-1, 10), at(-1, 11), expired);
      expect((await secretary.patch(`/api/appointments/${expired}`).send({ status: 'confirmed' })).body.error.code).toBe('APPOINTMENT_EXPIRED');
      expect((await secretary.patch(`/api/appointments/${expired}`).send({ status: 'declined' })).status).toBe(200);
      for (const next of ['confirmed', 'completed', 'pending']) {
        expect((await secretary.patch(`/api/appointments/${expired}`).send({ status: next })).status, next).toBe(next === 'completed' ? 403 : 409);
      }

      const archived = await requested(1, 13);
      ctx.db.prepare(`UPDATE patients SET status = 'archived' WHERE uuid = ?`).run(ownRecord);
      expect((await secretary.patch(`/api/appointments/${archived}`).send({ status: 'confirmed' })).body.error.code).toBe('PATIENT_ARCHIVED');
    });

    it('the Secretary cancels and reschedules; both are audited', async () => {
      const id = await requested();
      expect((await secretary.patch(`/api/appointments/${id}`).send({ scheduledAt: at(6, 14, 30) })).status).toBe(200);
      expect(audits('appointment.rescheduled', id)).toEqual([expect.objectContaining({ actor_id: secretaryId })]);
      expect((await secretary.patch(`/api/appointments/${id}`).send({ status: 'cancelled' })).status).toBe(200);
      expect(JSON.parse(audits('appointment.updated', id)[0].details!)).toEqual({ from: 'pending', to: 'cancelled' });
      expect((await secretary.patch(`/api/appointments/${id}`).send({ scheduledAt: at(7, 10) })).body.error.code).toBe('NOT_RESCHEDULABLE');
    });
  });

  describe('appointments: clinical handoff', () => {
    it('the Doctor sees Confirmed appointments only', async () => {
      const pending = await requested(1, 8, 30);
      const confirmed = await requested(1, 10);
      const declined = await requested(1, 13);
      await secretary.patch(`/api/appointments/${confirmed}`).send({ status: 'confirmed' });
      await secretary.patch(`/api/appointments/${declined}`).send({ status: 'declined' });

      const all = await doctor.get('/api/appointments');
      expect(all.body.appointments.map((a: { id: number }) => a.id)).toEqual([confirmed]);
      expect(all.body.scope).toBe('confirmed');
      expect((await doctor.get('/api/appointments?status=pending')).body).toMatchObject({ appointments: [], total: 0 });
      expect((await doctor.get(`/api/appointments/${pending}`)).status).toBe(404);
      expect((await doctor.get(`/api/appointments/${declined}`)).status).toBe(404);
      expect((await doctor.get(`/api/appointments/${confirmed}`)).body.appointment.screening).toBeNull();
      // Front desk sees everything.
      expect((await secretary.get('/api/appointments')).body.total).toBe(3);
    });

    it('Confirmed → screened (consent first) → Completed by the Doctor once the screening is finished', async () => {
      const id = await requested();
      await secretary.patch(`/api/appointments/${id}`).send({ status: 'confirmed' });

      // Consent is mandatory before screening (gate unchanged).
      const blocked = await doctor.post('/api/screenings').send({ patientId: ownRecord, laterality: 'od', appointmentId: id });
      expect(blocked.body.error.code).toBe('CONSENT_REQUIRED');
      await consented(ownRecord, doctor);

      // No screening yet: not completable.
      expect((await doctor.patch(`/api/appointments/${id}`).send({ status: 'completed' })).body.error.code).toBe('SCREENING_REQUIRED');
      const sid = (await doctor.post('/api/screenings').send({ patientId: ownRecord, laterality: 'od', appointmentId: id })).body.screening.id;
      expect((await doctor.patch(`/api/appointments/${id}`).send({ status: 'completed' })).body.error.code).toBe('SCREENING_NOT_FINISHED');
      await doctor.post(`/api/screenings/${sid}/capture`).send({ eye: 'od' });
      await doctor.post(`/api/screenings/${sid}/analyze`).send({ eye: 'od' });
      expect((await doctor.post(`/api/screenings/${sid}/finish`)).status).toBe(200);

      // The Secretary can neither start the screening nor complete the visit.
      expect((await secretary.patch(`/api/appointments/${id}`).send({ status: 'completed' })).status).toBe(403);
      const done = await doctor.patch(`/api/appointments/${id}`).send({ status: 'completed' });
      expect(done.status).toBe(200);
      expect(done.body.appointment).toMatchObject({ status: 'completed', screening: { id: sid, status: 'pending_review' } });
      expect(audits('appointment.updated', id).at(-1)).toEqual({ actor_id: doctorId, details: JSON.stringify({ from: 'confirmed', to: 'completed' }) });
    });

    it('Secretary appointment responses never carry screening ids or clinical status', async () => {
      const id = await requested();
      await secretary.patch(`/api/appointments/${id}`).send({ status: 'confirmed' });
      await consented(ownRecord);
      const sid = (await doctor.post('/api/screenings').send({ patientId: ownRecord, laterality: 'od', appointmentId: id })).body.screening.id as number;
      const code = (ctx.db.prepare(`SELECT screening_code FROM screenings WHERE id = ?`).get(sid) as { screening_code: string }).screening_code;

      const responses = [
        await secretary.get('/api/appointments'),
        await secretary.get(`/api/appointments?patientId=${ownRecord}`),
        await secretary.get(`/api/appointments/${id}`),
        await secretary.patch(`/api/appointments/${id}`).send({ notes: 'Front desk note' }),
        await secretary.get(`/api/patients/${ownRecord}`),
      ];
      for (const res of responses) {
        expect(res.status).toBe(200);
        const text = JSON.stringify(res.body);
        expect(text).not.toContain('"screening"');
        expect(text).not.toContain(code);
        expect(text).not.toMatch(/in_progress|pending_review|classification|confidence|reportPdf|image_path/);
      }
      // The Doctor and the Admin get the link.
      expect((await doctor.get(`/api/appointments/${id}`)).body.appointment.screening).toEqual({ id: sid, status: 'in_progress' });
      expect((await admin.get(`/api/appointments/${id}`)).body.appointment.screening).toEqual({ id: sid, status: 'in_progress' });
    });
  });

  describe('consent', () => {
    it('Secretary and Doctor both record consent with full evidence; patients and unassigned staff cannot', async () => {
      const a = await registered('Consent A');
      const b = await registered('Consent B');
      await consented(a, secretary);
      await consented(b, doctor);
      const rows = ctx.db
        .prepare(
          `SELECT p.uuid AS patient, c.consent_type AS type, c.decision, c.notice_version AS notice, c.method, c.recorded_by AS recordedBy,
                  c.signed_by AS signedBy, c.signature_png IS NOT NULL AS signature, c.created_at AS at
           FROM consents c JOIN patients p ON p.id = c.patient_id WHERE p.uuid IN (?, ?) ORDER BY c.id`,
        )
        .all(a, b) as Record<string, unknown>[];
      expect(rows).toEqual([
        expect.objectContaining({ patient: a, type: 'care', decision: 'granted', notice: PRIVACY_NOTICE_VERSION, method: 'staff_assisted', recordedBy: secretaryId, signedBy: 'Synthetic Signer', signature: 1 }),
        expect.objectContaining({ patient: b, type: 'care', decision: 'granted', notice: PRIVACY_NOTICE_VERSION, method: 'staff_assisted', recordedBy: doctorId, signedBy: 'Synthetic Signer', signature: 1 }),
      ]);
      expect(rows.every((r) => typeof r.at === 'string' && (r.at as string).length > 0)).toBe(true);
      expect(audits('consent.recorded').map((r) => r.actor_id)).toEqual([secretaryId, doctorId]);

      const body = { requestId: requestId(), noticeVersion: PRIVACY_NOTICE_VERSION, care: 'granted', signaturePng: PNG };
      expect((await patient.post(`/api/patients/${a}/consents/assisted`).send(body)).status).toBe(403);
      await insertActiveUser(ctx.db, 'healthworker', 'legacy@test.local', 'password-123', { subrole: null });
      expect((await (await login('legacy@test.local')).post(`/api/patients/${a}/consents/assisted`).send(body)).body.error.code).toBe('ROLE_NOT_ASSIGNED');
    });

    it('consent does not let a Secretary screen', async () => {
      const p = await registered('Consented Not Screened');
      await consented(p);
      expect((await secretary.post('/api/screenings').send({ patientId: p, laterality: 'od' })).status).toBe(403);
    });
  });

  describe('compatibility', () => {
    it('Admin keeps front-desk and clinical appointment actions', async () => {
      const id = await requested();
      expect((await admin.get('/api/appointments?status=pending')).body.total).toBe(1);
      expect((await admin.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(200);
      const p = (await admin.post('/api/patients').send({ fullName: 'Admin Walk In', dob: '1950-01-01', gender: 'male' })).body.patient.id;
      expect((await admin.post('/api/appointments').send({ patientId: p, start: at(2, 10), confirm: true })).body.appointment.status).toBe('confirmed');
      expect((await admin.patch(`/api/patients/${p}`).send({ phone: '+63 900 000 0009' })).status).toBe(200);
    });

    it('a patient still sees and cancels only their own appointments, with no screening link', async () => {
      const id = await requested();
      const own = await patient.get('/api/appointments');
      expect(own.body.appointments.map((a: { id: number }) => a.id)).toEqual([id]);
      expect(own.body.appointments[0]).not.toHaveProperty('screening');
      expect((await patient.patch(`/api/appointments/${id}`).send({ status: 'confirmed' })).status).toBe(403);
      expect((await patient.post(`/api/appointments/${id}/cancel`)).status).toBe(200);
    });

    it('P2 clinical restrictions still hold for the Secretary', async () => {
      await consented(ownRecord);
      const sid = (await doctor.post('/api/screenings').send({ patientId: ownRecord, laterality: 'od' })).body.screening.id;
      for (const url of [`/api/screenings/${sid}`, '/api/screenings', `/api/patients/${ownRecord}/screenings`, `/api/screenings/${sid}/reports`, '/api/audit-logs/mine']) {
        expect((await secretary.get(url)).status, url).toBe(403);
      }
      expect((await secretary.post(`/api/screenings/${sid}/release`)).status).toBe(403);
    });
  });

  describe('live updates and revocation', () => {
    it('appointment screening progress reaches clinical staff only; booking updates reach both', async () => {
      attachSocket(ctx.server, ctx.db, ctx.config);
      const sec = await connect(ctx.port, await loginCookie(ctx.app, 'sec@test.local', 'password-123'));
      const doc = await connect(ctx.port, await loginCookie(ctx.app, 'doc@test.local', 'password-123'));
      const secHeard: Record<string, unknown>[] = [];
      const docHeard: Record<string, unknown>[] = [];
      sec.on('appointment:update', (m) => secHeard.push(m));
      doc.on('appointment:update', (m) => docHeard.push(m));
      try {
        const id = await requested();
        await secretary.patch(`/api/appointments/${id}`).send({ status: 'confirmed' });
        await consented(ownRecord);
        await doctor.post('/api/screenings').send({ patientId: ownRecord, laterality: 'od', appointmentId: id });
        await new Promise((r) => setTimeout(r, 150));
        expect(secHeard.map((m) => m.action)).toEqual(['booked', 'updated']);
        expect(docHeard.map((m) => m.action)).toEqual(['booked', 'updated', 'screening']);
        for (const m of secHeard) expect(Object.keys(m).sort()).toEqual(['action', 'appointmentId', 'at', 'eventId', 'patientId', 'status']);
      } finally {
        sec.disconnect();
        doc.disconnect();
      }
    });

    it('Secretary → Doctor: the old session ends at once; the new one has the Doctor’s scope', async () => {
      const superadmin = request.agent(ctx.app);
      await superadmin.post(loginPath(ctx.config.SUPERADMIN_EMAIL)).send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
      const res = await superadmin
        .put(`/api/users/${secretaryId}/clinic-role`)
        .send({ subrole: 'doctor', authorizationNote: 'Authorized by the RHU head (synthetic) after screening training.' });
      expect(res.status).toBe(200);
      expect((await secretary.get('/api/appointments')).status).toBe(401);
      const asDoctor = await login('sec@test.local');
      expect((await asDoctor.post('/api/patients').send({ fullName: 'No Longer', dob: '1950-01-01', gender: 'male' })).status).toBe(403);
      expect((await asDoctor.get('/api/appointments')).body.scope).toBe('confirmed');
    });
  });
});
