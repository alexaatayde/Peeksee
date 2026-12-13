import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Transporter } from 'nodemailer';
import { PRIVACY_NOTICE_VERSION } from '../src/services/consentService.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createEmailService } from '../src/services/emailService.js';
import { createTestContext, loginPath, type TestContext } from './helpers.js';

/**
 * P8: the whole clinic workflow in one run, by API (not a browser test):
 * SuperAdmin creates staff → Secretary registers a walk-in with an invitation
 * → the patient activates and signs in → Secretary books and confirms →
 * Doctor sees it, records consent, screens (mock camera + mock inference),
 * finishes, generates the development-only report and releases it → the
 * patient sees only their own released results, after the identity link.
 * Plus the independent route: self-registration and an online request made
 * outside clinic hours.
 *
 * Synthetic people, a temporary encrypted database, a fake SMTP transport
 * (nothing leaves the test), mock hardware (HARDWARE_MODE=mock, INFERENCE_MODE=mock).
 */

const TZ = 'Asia/Manila';
const SMTP_ENV = { SMTP_HOST: 'smtp.test', SMTP_PORT: 587, SMTP_USER: 'unit@test', SMTP_PASS: 'smtp-pass-SECRET', SMTP_FROM: 'PeekSee <unit@test>' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const NOTE = 'Authorized by the RHU head for the synthetic P8 run (no real people).';
type Agent = ReturnType<typeof request.agent>;

const sent: { to: string; subject: string; text: string }[] = [];
function fakeTransport(): Transporter {
  return {
    verify: async () => true,
    close: () => undefined,
    sendMail: async (msg: { to: string; subject: string; text: string }) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { accepted: [msg.to], rejected: [], response: '250 OK' };
    },
  } as unknown as Transporter;
}
function at(days: number, h: number, m = 0): string {
  const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
  return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
}
const tokenIn = (body: string) => /token=([A-Za-z0-9_-]+)/.exec(body)?.[1] ?? '';
let rid = 0;
const requestId = () => `00000000-0000-4000-8000-${String(++rid).padStart(12, '0')}`;

let ctx: TestContext;
beforeEach(async () => {
  sent.length = 0;
  ctx = await createTestContext(
    { ...SMTP_ENV, APP_BASE_URL: 'http://unit.test', CLINIC_TIMEZONE: TZ, CONSENT_REQUIRED: true },
    { smtpTransportFactory: () => fakeTransport() },
  );
  ctx.email = createEmailService(ctx.db, ctx.config, ctx.audit, () => undefined, { transportFactory: () => fakeTransport() });
});
afterEach(() => {
  vi.useRealTimers();
  ctx.cleanup();
});

async function staffLogin(email: string, password: string): Promise<Agent> {
  const a = request.agent(ctx.app);
  const res = await a.post(loginPath(email)).send({ email, password });
  expect(res.status, email).toBe(200);
  return a;
}
async function patientLogin(email: string, password: string): Promise<Agent> {
  const a = request.agent(ctx.app);
  const res = await a.post('/api/auth/patient/login').send({ email, password });
  expect(res.status, `${email}: ${JSON.stringify(res.body)}`).toBe(200);
  return a;
}
const actions = () => (ctx.db.prepare(`SELECT action, actor_id FROM audit_logs ORDER BY id`).all() as { action: string; actor_id: number | null }[]);

describe('P8 end-to-end clinic workflow (API, synthetic data, mock hardware)', () => {
  it('SuperAdmin → Secretary walk-in + invitation → activation → booking → Doctor screening → report → patient access', async () => {
    // 1–2. SuperAdmin creates the two clinic accounts.
    const superadmin = await staffLogin(ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD);
    const base = { role: 'healthworker', password: 'Staff-password-1', fullName: 'Synthetic Staff' };
    const sec = await superadmin.post('/api/users').send({ ...base, email: 'sec@e2e.local', fullName: 'Sam Secretary', subrole: 'secretary', professionalTitle: 'administrative_staff', authorizationNote: NOTE });
    expect(sec.status, JSON.stringify(sec.body)).toBe(201);
    expect(sec.body.user).toMatchObject({ subrole: 'secretary' });
    const doc = await superadmin.post('/api/users').send({ ...base, email: 'doc@e2e.local', fullName: 'Dana Doctor', subrole: 'doctor', professionalTitle: 'nurse', authorizationNote: NOTE });
    expect(doc.status, JSON.stringify(doc.body)).toBe(201);
    const secretaryId = sec.body.user.id as number;
    const doctorId = doc.body.user.id as number;
    const secretary = await staffLogin('sec@e2e.local', 'Staff-password-1');
    const doctor = await staffLogin('doc@e2e.local', 'Staff-password-1');

    // 3–4. The Secretary registers a walk-in; the invitation goes through the (fake) outbox.
    const reg = await secretary.post('/api/patients').send({
      fullName: 'Wanda Walkin', dob: '1957-07-07', gender: 'female', phone: '+63 917 555 0101', email: 'wanda@e2e.local', invite: true,
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(201);
    const recordId = reg.body.patient.id as string;
    expect(reg.body.invitation).toMatchObject({ account: 'awaiting_activation', delivery: { status: 'sent' } });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('wanda@e2e.local');
    // The email carries the link only: no password, no clinical details.
    expect(sent[0].text).not.toMatch(/password:|cataract|screening result|classification/i);

    // 5–7. The patient follows the simulated link, sets a password and signs in.
    const token = tokenIn(sent[0].text);
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect((await request(ctx.app).post('/api/auth/patient/invitation/check').send({ token })).status).toBe(200);
    const accepted = await request(ctx.app).post('/api/auth/patient/invitation/accept').send({ token, password: 'Wanda-chooses-9' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect((await request(ctx.app).post('/api/auth/patient/invitation/accept').send({ token, password: 'Again-chooses-9' })).status).not.toBe(200); // one-time
    const patient = await patientLogin('wanda@e2e.local', 'Wanda-chooses-9');

    // 8. The Secretary books the visit and confirms it.
    const booked = await secretary.post('/api/appointments').send({ patientId: recordId, start: at(1, 10) });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const apptId = booked.body.appointment.id as number;
    expect(booked.body.appointment.status).toBe('pending');
    expect((await secretary.patch(`/api/appointments/${apptId}`).send({ status: 'confirmed' })).status).toBe(200);
    // The patient sees it in their own history.
    expect((await patient.get('/api/appointments')).body.appointments).toEqual([expect.objectContaining({ id: apptId, status: 'confirmed' })]);

    // 9. The Doctor sees the Confirmed appointment (and nothing Pending).
    const docList = await doctor.get('/api/appointments');
    expect(docList.status).toBe(200);
    expect(docList.body.appointments.map((a: { id: number; status: string }) => [a.id, a.status])).toEqual([[apptId, 'confirmed']]);

    // 10–11. Screening Session from the appointment: consent is enforced first.
    const blocked = await doctor.post('/api/screenings').send({ patientId: recordId, laterality: 'od', appointmentId: apptId });
    expect(blocked.body.error.code).toBe('CONSENT_REQUIRED');
    const consent = await doctor
      .post(`/api/patients/${recordId}/consents/assisted`)
      .send({ requestId: requestId(), noticeVersion: PRIVACY_NOTICE_VERSION, care: 'granted', signaturePng: PNG, signedBy: 'Wanda Walkin', signerRelationship: 'self' });
    expect(consent.status).toBe(201);
    const session = await doctor.post('/api/screenings').send({ patientId: recordId, laterality: 'od', appointmentId: apptId });
    expect(session.status, JSON.stringify(session.body)).toBe(201);
    const sid = session.body.screening.id as number;
    // The Secretary cannot open it.
    expect((await secretary.get(`/api/screenings/${sid}`)).status).toBe(403);

    // 12. Mock camera capture + mock inference (no hardware, no model).
    expect((await doctor.post(`/api/screenings/${sid}/capture`).send({ eye: 'od' })).status).toBe(201);
    const analyzed = await doctor.post(`/api/screenings/${sid}/analyze`).send({ eye: 'od' });
    expect(analyzed.status, JSON.stringify(analyzed.body)).toBe(201);
    expect(analyzed.body.result.classification).toBeTruthy();
    expect((await doctor.post(`/api/screenings/${sid}/finish`)).status).toBe(200);

    // 13. The Doctor generates and reads the development-only report, then releases.
    const chart = await doctor.post(`/api/screenings/${sid}/reports/provider_chart/generate`);
    expect(chart.status).toBe(201);
    expect((await doctor.get(`/api/screenings/${sid}/reports/provider_chart/pdf`)).status).toBe(200);
    expect((await secretary.get(`/api/screenings/${sid}/reports/provider_chart/pdf`)).status).toBe(403);
    expect((await doctor.post(`/api/screenings/${sid}/reports/patient_sheet/generate`)).status).toBe(201);
    // Not released yet: the patient sees no result and no PDF.
    expect((await patient.get(`/api/screenings/${sid}/reports/patient_sheet/pdf`)).status).toBe(403);
    expect((await doctor.post(`/api/screenings/${sid}/release`)).status).toBe(200);
    expect((await doctor.patch(`/api/appointments/${apptId}`).send({ status: 'completed' })).status).toBe(200);

    // 14. The patient: a walk-in account sees results only after the identity link (P6 rule).
    const beforeLink = await patient.get(`/api/patients/${recordId}/screenings`);
    const resultBefore = beforeLink.status === 200 ? beforeLink.body.screenings[0]?.classification ?? null : null;
    expect(resultBefore).toBeNull();
    const code = await patient.post('/api/patients/me/link-code');
    expect(code.status).toBe(201);
    expect((await secretary.post(`/api/patients/${recordId}/link-account`).send({ code: code.body.code })).status).toBe(200);
    const own = await patient.get(`/api/patients/${recordId}/screenings`);
    expect(own.status).toBe(200);
    expect(own.body.screenings[0].classification).not.toBeNull();
    expect((await patient.get(`/api/screenings/${sid}/reports/patient_sheet/pdf`)).status).toBe(200);
    // Note (pre-existing, flagged in the P8 report, not changed here): the patient may also open the
    // provider chart of their own released screening; only the release and ownership gates apply.
    // Another patient's identifiers get nothing.
    const other = await secretary.post('/api/patients').send({ fullName: 'Otto Other', dob: '1961-01-01', gender: 'male' });
    expect([403, 404]).toContain((await patient.get(`/api/patients/${other.body.patient.id}`)).status);
    expect([403, 404]).toContain((await patient.get(`/api/patients/${other.body.patient.id}/screenings`)).status);

    // 15. Every step is in the audit trail, attributed to the right person.
    const log = actions();
    const by = (action: string) => log.filter((l) => l.action === action).map((l) => l.actor_id);
    const names = [...new Set(log.map((l) => l.action))];
    for (const expected of [
      'user.created',
      'user.clinic_role_assigned',
      'patient.created',
      'patient.account_created',
      'email.sent',
      'patient.invitation_sent',
      'patient.account_activated',
      'appointment.booked',
      'appointment.updated',
      'consent.recorded',
      'screening.started',
      'screening.image_captured',
      'ai.inference_completed',
      'screening.completed',
      'report.generated',
      'screening.released',
      'patient.link_code_issued',
      'patient.account_linked',
    ]) {
      expect(names, `audit action ${expected}; have: ${names.join(', ')}`).toContain(expected);
    }
    const superId = (ctx.db.prepare(`SELECT id FROM users WHERE email = ?`).get(ctx.config.SUPERADMIN_EMAIL) as { id: number }).id;
    expect(by('user.created')).toEqual([superId, superId]);
    for (const a of ['patient.created', 'patient.invitation_sent', 'appointment.booked', 'patient.account_linked']) expect(by(a), a).toContain(secretaryId);
    for (const a of ['consent.recorded', 'screening.started', 'ai.inference_completed', 'report.generated', 'screening.released']) {
      expect(by(a), a).toContain(doctorId);
      expect(by(a), a).not.toContain(secretaryId);
    }
    // The audit trail holds no invitation token or password.
    const all = JSON.stringify(ctx.db.prepare(`SELECT details FROM audit_logs`).all());
    expect(all).not.toContain(token);
    expect(all).not.toContain('Wanda-chooses-9');
    expect(all).not.toContain('Staff-password-1');
  });

  it('independent route: self-registration, email verification and an online request outside clinic hours (stays Pending)', async () => {
    const signup = await request(ctx.app)
      .post('/api/auth/patient/signup')
      .send({ fullName: 'Selma Self', email: 'selma@e2e.local', password: 'Selma-chooses-9', dob: '1962-02-02', gender: 'female', consent: { noticeVersion: PRIVACY_NOTICE_VERSION, care: true, research: false } });
    expect(signup.status, JSON.stringify(signup.body)).toBe(201);
    const mail = sent.find((m) => m.to === 'selma@e2e.local');
    expect(mail, 'verification email').toBeTruthy();
    expect((await request(ctx.app).post('/api/auth/patient/verify-email').send({ token: tokenIn(mail!.text) })).status).toBe(200);

    // 22:30 clinic time: the clinic is closed; the request is still accepted, as Pending.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(at(1, 22, 30)));
    const patient = await patientLogin('selma@e2e.local', 'Selma-chooses-9');
    const req = await patient.post('/api/appointments').send({ start: at(2, 8, 30) });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    expect(req.body.appointment.status).toBe('pending');
    vi.useRealTimers();
    // Patients cannot confirm their own request.
    expect((await patient.post('/api/appointments').send({ start: at(3, 10), confirm: true })).status).toBe(400);
  });
});
