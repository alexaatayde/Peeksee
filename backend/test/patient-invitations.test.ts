import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import express from 'express';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Transporter } from 'nodemailer';
import { createRequestLogger } from '../src/lib/logRedaction.js';
import { addDays, clinicDate, clinicWallTimeToUtc } from '../src/lib/clinicTime.js';
import { createEmailService } from '../src/services/emailService.js';
import { INVITED_PASSWORD_HASH } from '../src/services/patientInvitations.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * P6: walk-in registration by the Secretary with a one-time account
 * invitation. Fake SMTP transport, synthetic people, temporary encrypted
 * databases; no email leaves the test.
 */

const SMTP_ENV = { SMTP_HOST: 'smtp.test', SMTP_PORT: 587, SMTP_USER: 'unit@test', SMTP_PASS: 'smtp-pass-SECRET', SMTP_FROM: 'PeekSee <unit@test>' };
const PW = 'password-123';
const NEW_PW = 'Chosen-by-patient-77';
const TZ = 'Asia/Manila';

type Mode = 'ok' | 'offline' | 'permanent';
const smtp = { mode: 'ok' as Mode, sent: [] as { to: string; subject: string; text: string }[] };
function fakeTransport(): Transporter {
  return {
    verify: async () => true,
    close: () => undefined,
    sendMail: async (msg: { to: string; subject: string; text: string }) => {
      if (smtp.mode === 'offline') throw Object.assign(new Error('getaddrinfo EAI_AGAIN smtp.test'), { code: 'EDNS' });
      if (smtp.mode === 'permanent') {
        throw Object.assign(new Error('550 5.1.1 no such user'), { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' });
      }
      smtp.sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { accepted: [msg.to], rejected: [], response: '250 OK' };
    },
  } as unknown as Transporter;
}

type Agent = ReturnType<typeof request.agent>;
let ctx: TestContext;
let secretary: Agent;
let secretaryId: number;
const serviceLogs: unknown[] = [];

async function agentFor(email: string): Promise<Agent> {
  const a = request.agent(ctx.app);
  const res = await a.post(loginPath(email)).send({ email, password: PW });
  expect(res.status, email).toBe(200);
  return a;
}

async function setup(overrides: Record<string, unknown> = {}) {
  smtp.mode = 'ok';
  smtp.sent = [];
  serviceLogs.length = 0;
  ctx = await createTestContext({ ...SMTP_ENV, APP_BASE_URL: 'http://unit.test', ...overrides }, { smtpTransportFactory: () => fakeTransport() });
  ctx.email = createEmailService(ctx.db, ctx.config, ctx.audit, (level, msg, extra) => serviceLogs.push({ level, msg, extra }), {
    transportFactory: () => fakeTransport(),
  });
  secretaryId = await insertActiveUser(ctx.db, 'healthworker', 'secretary@test.local', PW, { subrole: 'secretary' });
  secretary = await agentFor('secretary@test.local');
}
beforeEach(() => setup());
afterEach(() => {
  vi.useRealTimers();
  ctx.cleanup();
});

const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
const tokenIn = (body: string) => /#token=([A-Za-z0-9_-]+)/.exec(body)?.[1] ?? '';
type MailRow = { id: number; user_id: number; to: string; subject: string; body: string; purpose: string; token_hash: string; expires_at: string; status: string; last_error: string | null };
const invitationMail = () => ctx.db.prepare(`SELECT * FROM email_outbox WHERE purpose = 'patient_invitation' ORDER BY id`).all() as MailRow[];
const lastLink = () => tokenIn(invitationMail().at(-1)!.body);
const userByEmail = (email: string) =>
  ctx.db.prepare(`SELECT * FROM users WHERE email = ?`).get(email) as
    | { id: number; password_hash: string; status: string; email_verified: number; role: string }
    | undefined;
const audits = (action: string) =>
  ctx.db.prepare(`SELECT actor_id, details FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as { actor_id: number | null; details: string }[];
const flush = async () => {
  ctx.db.prepare(`UPDATE email_outbox SET updated_at = datetime('now', '-2 hours') WHERE status = 'pending'`).run();
  return ctx.email.flushDue();
};

const walkIn = (extra: Record<string, unknown> = {}) => ({
  fullName: 'Maria Santos',
  dob: '1958-04-12',
  gender: 'female',
  phone: '+63 917 000 1111',
  email: 'maria.santos@test.local',
  invite: true,
  ...extra,
});
async function registerInvited(extra: Record<string, unknown> = {}, by: Agent = secretary) {
  const res = await by.post('/api/patients').send(walkIn(extra));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { patient: { id: string }; invitation: Record<string, unknown> & { delivery: { status: string } | null } };
}
const check = (token: string) => request(ctx.app).post('/api/auth/patient/invitation/check').send({ token });
const accept = (token: string, password = NEW_PW) => request(ctx.app).post('/api/auth/patient/invitation/accept').send({ token, password });

describe('1–3: walk-in registration, invitation and activation', () => {
  it('the Secretary registers a walk-in; the record, a password-less account and its invitation are created', async () => {
    const { patient, invitation } = await registerInvited();
    const record = ctx.db.prepare(`SELECT * FROM patients WHERE uuid = ?`).get(patient.id) as Record<string, unknown>;
    expect(record).toMatchObject({ registration_source: 'walk_in', created_by: secretaryId, email: 'maria.santos@test.local', verified_at: null });
    const user = userByEmail('maria.santos@test.local')!;
    expect(user).toMatchObject({ role: 'patient', status: 'pending', email_verified: 0, password_hash: INVITED_PASSWORD_HASH });
    expect(record.user_id).toBe(user.id);
    // The Secretary sees states only: no token, no hash, no password.
    expect(invitation).toMatchObject({
      account: 'awaiting_activation',
      email: 'maria.santos@test.local',
      invitation: { state: 'active' },
      delivery: { status: 'sent' },
      canSend: true,
      canRevoke: true,
    });
    const mail = invitationMail();
    expect(mail).toHaveLength(1);
    expect(JSON.stringify(invitation)).not.toContain(tokenIn(mail[0].body));
    expect(JSON.stringify(invitation)).not.toContain(mail[0].token_hash);
    expect(audits('patient.account_created')).toHaveLength(1);
    expect(audits('patient.invitation_sent')[0].actor_id).toBe(secretaryId);
  });

  it('the invitation is a hashed, 24-hour, staff-issued token whose email carries only the link', async () => {
    await registerInvited();
    const [mail] = invitationMail();
    const raw = tokenIn(mail.body);
    expect(raw.length).toBeGreaterThanOrEqual(43); // 32 random bytes, base64url
    expect(mail.body).toContain(`http://unit.test/activate-account#token=${raw}`);
    const token = ctx.db.prepare(`SELECT * FROM email_tokens WHERE purpose = 'patient_invitation'`).get() as Record<string, unknown>;
    expect(token).toMatchObject({ token_hash: sha(raw), issued_by: secretaryId, used_at: null, revoked_at: null });
    expect(JSON.stringify(ctx.db.prepare(`SELECT * FROM email_tokens`).all())).not.toContain(raw);
    expect(mail).toMatchObject({ to: 'maria.santos@test.local', token_hash: sha(raw), expires_at: token.expires_at, status: 'sent' });
    const hours = (Date.parse(String(token.expires_at)) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    expect(smtp.sent).toHaveLength(1);
  });

  it('the patient sets their own password, the account activates, and the Patient Portal sign-in works', async () => {
    await registerInvited();
    const raw = lastLink();
    // Before activation no password works, with the generic answer (no enumeration).
    const early = await request(ctx.app).post(loginPath('maria.santos@test.local')).send({ email: 'maria.santos@test.local', password: INVITED_PASSWORD_HASH });
    expect(early.status).toBe(401);
    expect(early.body.error.code).toBe('INVALID_CREDENTIALS');

    expect((await check(raw)).body).toEqual({ ok: true, email: 'maria.santos@test.local' });
    const weak = await accept(raw, 'short');
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('VALIDATION');
    expect((await check(raw)).status).toBe(200); // a refused password does not use the link

    const ok = await accept(raw);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, email: 'maria.santos@test.local' });
    const user = userByEmail('maria.santos@test.local')!;
    expect(user).toMatchObject({ status: 'active', email_verified: 1 });
    expect(user.password_hash).toMatch(/^\$argon2/);

    const portal = request.agent(ctx.app);
    const login = await portal.post(loginPath('maria.santos@test.local')).send({ email: 'maria.santos@test.local', password: NEW_PW });
    expect(login.status).toBe(200);
    const record = ctx.db.prepare(`SELECT uuid FROM patients WHERE user_id = ?`).get(user.id) as { uuid: string };
    expect(login.body.patientId).toBe(record.uuid);
    expect((await portal.get('/api/patients/me')).status).toBe(200);
    // Existing linking rule kept: results stay hidden until staff confirm the ID at the screening.
    expect((ctx.db.prepare(`SELECT verified_at FROM patients WHERE user_id = ?`).get(user.id) as { verified_at: string | null }).verified_at).toBeNull();

    const status = await secretary.get(`/api/patients/${record.uuid}/invitation`);
    expect(status.body).toMatchObject({ account: 'active', invitation: { state: 'used' }, canSend: false, canRevoke: false });
    expect(audits('patient.account_activated')).toEqual([expect.objectContaining({ actor_id: user.id })]);
  });
});

describe('4–7: expired, used, revoked and replaced links', () => {
  it('an expired link is refused, and its queued email is never sent', async () => {
    smtp.mode = 'offline';
    await registerInvited();
    const raw = lastLink();
    ctx.db.prepare(`UPDATE email_tokens SET expires_at = ? WHERE purpose = 'patient_invitation'`).run(new Date(Date.now() - 1000).toISOString());
    ctx.db.prepare(`UPDATE email_outbox SET expires_at = ? WHERE purpose = 'patient_invitation'`).run(new Date(Date.now() - 1000).toISOString());
    expect((await check(raw)).body.error.code).toBe('TOKEN_EXPIRED');
    expect((await accept(raw)).body.error.code).toBe('TOKEN_EXPIRED');
    smtp.mode = 'ok';
    await flush();
    expect(invitationMail()[0].status).toBe('expired');
    expect(smtp.sent).toHaveLength(0);
    expect(userByEmail('maria.santos@test.local')!.password_hash).toBe(INVITED_PASSWORD_HASH);
  });

  it('a used link cannot be redeemed again', async () => {
    await registerInvited();
    const raw = lastLink();
    expect((await accept(raw)).status).toBe(200);
    const again = await accept(raw, 'Another-password-99');
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('TOKEN_USED');
    expect((await check(raw)).body.error.code).toBe('TOKEN_USED');
  });

  it('a withdrawn link stops working and its unsent email is cancelled', async () => {
    smtp.mode = 'offline';
    const { patient } = await registerInvited();
    const raw = lastLink();
    const revoked = await secretary.post(`/api/patients/${patient.id}/invitation/revoke`);
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({ invitation: { state: 'revoked' }, delivery: { status: 'cancelled' }, canSend: true, canRevoke: false });
    expect((await check(raw)).body.error.code).toBe('TOKEN_REVOKED');
    expect((await accept(raw)).body.error.code).toBe('TOKEN_REVOKED');
    smtp.mode = 'ok';
    await flush();
    expect(smtp.sent).toHaveLength(0);
    expect((await secretary.post(`/api/patients/${patient.id}/invitation/revoke`)).body.error.code).toBe('NO_ACTIVE_INVITATION');
  });

  it('a resend invalidates the previous link and cancels its unsent email; only the newest works', async () => {
    smtp.mode = 'offline';
    const { patient } = await registerInvited();
    const first = lastLink();
    smtp.mode = 'ok';
    const resent = await secretary.post(`/api/patients/${patient.id}/invitation`);
    expect(resent.status).toBe(200);
    expect(resent.body).toMatchObject({ invitation: { state: 'active' }, delivery: { status: 'sent' } });
    const second = lastLink();
    expect(second).not.toBe(first);
    expect(invitationMail().map((m) => m.status)).toEqual(['cancelled', 'sent']);
    await flush();
    expect(smtp.sent.map((m) => tokenIn(m.text))).toEqual([second]);
    expect((await accept(first)).body.error.code).toBe('TOKEN_REVOKED');
    expect((await accept(second)).status).toBe(200);
    expect(audits('patient.invitation_resent')).toHaveLength(1);
  });

  it('activation revokes every other outstanding invitation and cancels its queued email', async () => {
    const { patient } = await registerInvited();
    const raw = lastLink();
    // A stray second live token (e.g. issued concurrently) and a queued email for it.
    ctx.db.prepare(
      `INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) SELECT user_id, 'patient_invitation', ?, expires_at FROM email_tokens WHERE purpose = 'patient_invitation'`,
    ).run(sha('stray-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'));
    smtp.mode = 'offline';
    await secretary.post(`/api/patients/${patient.id}/invitation`); // queued, revokes both
    const newest = lastLink();
    expect((await accept(newest)).status).toBe(200);
    const left = ctx.db.prepare(`SELECT COUNT(*) AS n FROM email_tokens WHERE purpose = 'patient_invitation' AND used_at IS NULL AND revoked_at IS NULL`).get() as { n: number };
    expect(left.n).toBe(0);
    expect(invitationMail().at(-1)!.status).toBe('cancelled');
    expect((await accept(raw)).body.error.code).toBe('TOKEN_REVOKED');
    smtp.mode = 'ok';
    await flush();
    expect(smtp.sent).toHaveLength(1); // only the first, before the resend
  });
});

describe('the outbox re-checks the invitation immediately before sending', () => {
  // Token or account changed without the queued email being touched (another
  // process, a restore, a race): the pre-send check alone must stop it.
  it('a revoked token, an activated, disabled or re-addressed account, or a deleted record: never sent', async () => {
    const cases: [string, (userId: number) => void][] = [
      ['revoked', () => ctx.db.prepare(`UPDATE email_tokens SET revoked_at = datetime('now') WHERE purpose = 'patient_invitation'`).run()],
      ['activated', (id) => ctx.db.prepare(`UPDATE users SET password_hash = '$argon2id$x', email_verified = 1, status = 'active' WHERE id = ?`).run(id)],
      ['disabled', (id) => ctx.db.prepare(`UPDATE users SET status = 'disabled' WHERE id = ?`).run(id)],
      ['re-addressed', (id) => ctx.db.prepare(`UPDATE users SET email = 'elsewhere@test.local' WHERE id = ?`).run(id)],
      ['record deleted', (id) => ctx.db.prepare(`UPDATE patients SET deleted_at = datetime('now') WHERE user_id = ?`).run(id)],
    ];
    for (const [name, change] of cases) {
      ctx.cleanup();
      await setup();
      smtp.mode = 'offline';
      await registerInvited();
      change(userByEmail('maria.santos@test.local')?.id ?? (ctx.db.prepare(`SELECT id FROM users WHERE role = 'patient'`).get() as { id: number }).id);
      expect(invitationMail()[0].status, name).toBe('pending');
      smtp.mode = 'ok';
      await flush();
      expect(invitationMail()[0].status, name).toBe('cancelled');
      expect(smtp.sent, name).toHaveLength(0);
    }
  });
});

describe('8: SMTP unavailable or failing', () => {
  it('registration completes while SMTP is down; the invitation is queued, never reported as delivered', async () => {
    smtp.mode = 'offline';
    const { patient, invitation } = await registerInvited();
    expect(invitation).toMatchObject({ account: 'awaiting_activation', delivery: { status: 'queued' } });
    expect((invitation.delivery as { message: string }).message).toMatch(/Waiting to be sent/);
    smtp.mode = 'ok';
    expect(await flush()).toBe(1);
    const after = await secretary.get(`/api/patients/${patient.id}/invitation`);
    // "sent" is about the email only: the account is still waiting for the patient.
    expect(after.body).toMatchObject({ account: 'awaiting_activation', delivery: { status: 'sent' } });
    expect(after.body.delivery.message).toMatch(/does not mean the patient has activated/);
  });

  it('a refused address shows as failed; a resend after correcting it works', async () => {
    smtp.mode = 'permanent';
    const { patient, invitation } = await registerInvited();
    expect(invitation.delivery!.status).toBe('failed');
    smtp.mode = 'ok';
    const moved = await secretary.post(`/api/patients/${patient.id}/reassign-email`).send({ email: 'maria.fixed@test.local' });
    expect(moved.status).toBe(200);
    const mail = invitationMail();
    expect(mail.at(-1)).toMatchObject({ to: 'maria.fixed@test.local', status: 'sent' });
    expect(mail.filter((m) => m.purpose === 'patient_invitation' && m.to === 'maria.santos@test.local').map((m) => m.status)).toEqual(['cancelled']);
    // No verification email: the account activates only through its invitation.
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM email_outbox WHERE purpose = 'email_verification'`).get()).toEqual({ n: 0 });
    expect((await accept(lastLink())).status).toBe(200);
  });
});

describe('9: duplicate patients and emails', () => {
  it('possible duplicates (same name or phone, same birth date) need an explicit review; nothing is merged', async () => {
    await registerInvited();
    const again = await secretary.post('/api/patients').send(walkIn({ email: 'maria.other@test.local', fullName: '  maria   SANTOS ' }));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('POSSIBLE_DUPLICATE');
    expect(again.body.error.details.matches).toEqual([expect.objectContaining({ full_name: 'Maria Santos', reason: 'name_and_dob', account: 'not_linked' })]);
    const byPhone = await secretary.post('/api/patients/possible-duplicates').send({ fullName: 'M. Santos-Cruz', dob: '1958-04-12', phone: '0917-000-1111' });
    expect(byPhone.body.matches).toEqual([expect.objectContaining({ reason: 'phone_and_dob' })]);
    const otherDob = await secretary.post('/api/patients/possible-duplicates').send({ fullName: 'Maria Santos', dob: '1990-01-01' });
    expect(otherDob.body.matches).toEqual([]);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM patients`).get()).toEqual({ n: 1 });

    const confirmed = await secretary.post('/api/patients').send(walkIn({ email: 'maria.other@test.local', duplicatesReviewed: true }));
    expect(confirmed.status).toBe(201);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM patients WHERE deleted_at IS NULL`).get()).toEqual({ n: 2 });
    expect(audits('patient.duplicate_review_confirmed')).toHaveLength(1);
  });

  it('an email already used by an account or another record creates nothing and sends nothing', async () => {
    await insertActiveUser(ctx.db, 'patient', 'online@test.local');
    const taken = await secretary.post('/api/patients').send(walkIn({ email: 'online@test.local' }));
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('ACCOUNT_EXISTS');
    await registerInvited();
    const sameEmail = await secretary.post('/api/patients').send(walkIn({ fullName: 'Other Person', dob: '1970-01-01', phone: '', email: 'MARIA.SANTOS@test.local' }));
    expect(sameEmail.status).toBe(409);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM patients`).get()).toEqual({ n: 1 });
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'patient'`).get()).toEqual({ n: 2 });
    expect(invitationMail()).toHaveLength(1);
  });

  it('an activated account is never invited again', async () => {
    const { patient } = await registerInvited();
    await accept(lastLink());
    const again = await secretary.post(`/api/patients/${patient.id}/invitation`);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_ACTIVATED');
    expect(invitationMail()).toHaveLength(1);
  });

  it('a record without an email can be registered, but has no account to invite', async () => {
    const res = await secretary.post('/api/patients').send({ fullName: 'No Email', dob: '1940-01-01', gender: 'male' });
    expect(res.status).toBe(201);
    expect(res.body.invitation).toBeUndefined();
    expect((await secretary.post('/api/patients').send({ fullName: 'Also None', dob: '1941-01-01', gender: 'male', invite: true })).status).toBe(400);
    expect((await secretary.post(`/api/patients/${res.body.patient.id}/invitation`)).body.error.code).toBe('NO_ACCOUNT');
  });
});

describe('10: concurrency', () => {
  it('two simultaneous walk-in registrations with one email create one account', async () => {
    const [a, b] = await Promise.all([
      secretary.post('/api/patients').send(walkIn({ duplicatesReviewed: true })),
      secretary.post('/api/patients').send(walkIn({ duplicatesReviewed: true })),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE email = 'maria.santos@test.local'`).get()).toEqual({ n: 1 });
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM patients`).get()).toEqual({ n: 1 });
  });

  it('two simultaneous activations with one link: exactly one succeeds', async () => {
    await registerInvited();
    const raw = lastLink();
    const answers = await Promise.all([accept(raw, 'First-password-11'), accept(raw, 'Second-password-22')]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(answers.find((r) => r.status === 400)!.body.error.code).toBe('TOKEN_USED');
    const winner = answers.find((r) => r.status === 200)!;
    const pw = winner === answers[0] ? 'First-password-11' : 'Second-password-22';
    expect((await request(ctx.app).post(loginPath('maria.santos@test.local')).send({ email: 'maria.santos@test.local', password: pw })).status).toBe(200);
  });

  it('a resend racing an activation never leaves a usable second link', async () => {
    const { patient } = await registerInvited();
    const raw = lastLink();
    const [resend, activation] = await Promise.all([secretary.post(`/api/patients/${patient.id}/invitation`), accept(raw)]);
    const live = ctx.db.prepare(`SELECT COUNT(*) AS n FROM email_tokens WHERE purpose = 'patient_invitation' AND used_at IS NULL AND revoked_at IS NULL`).get() as { n: number };
    if (activation.status === 200) {
      // Activated first: the resend is refused, or its link is already dead.
      expect([409, 200]).toContain(resend.status);
      expect(live.n).toBe(0);
    } else {
      // Resend first: the old link was revoked before the activation read it.
      expect(activation.body.error.code).toBe('TOKEN_REVOKED');
      expect(live.n).toBe(1);
    }
  });
});

describe('11: wrong patient or account', () => {
  it("one patient's link never activates another account, and dies with its record or a new address", async () => {
    const a = await registerInvited();
    const linkA = lastLink();
    const b = await registerInvited({ fullName: 'Jose Reyes', dob: '1961-01-01', phone: '', email: 'jose.reyes@test.local' });
    const linkB = lastLink();
    expect((await accept(linkA)).body.email).toBe('maria.santos@test.local');
    expect(userByEmail('jose.reyes@test.local')!.password_hash).toBe(INVITED_PASSWORD_HASH);

    // Record deleted (Admin): its link is invalid, without saying why.
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const admin = await agentFor('admin@test.local');
    expect((await admin.delete(`/api/patients/${b.patient.id}`)).status).toBe(200);
    expect((await check(linkB)).body.error.code).toBe('INVALID_TOKEN');
    expect((await accept(linkB)).body.error.code).toBe('INVALID_TOKEN');
    expect((await check('x'.repeat(43))).body.error.code).toBe('INVALID_TOKEN');
    expect(a.patient.id).not.toBe(b.patient.id);
  });

  it('a re-addressed account: the old address link is revoked and its queued email cancelled', async () => {
    smtp.mode = 'offline';
    const { patient } = await registerInvited();
    const old = lastLink();
    await secretary.post(`/api/patients/${patient.id}/reassign-email`).send({ email: 'maria.new@test.local' });
    expect((await accept(old)).body.error.code).toBe('TOKEN_REVOKED');
    smtp.mode = 'ok';
    await flush();
    expect(smtp.sent.map((m) => m.to)).toEqual(['maria.new@test.local']);
  });

  it('the invitation endpoints only act on the record named, and only for staff who may invite', async () => {
    const { patient } = await registerInvited();
    await insertActiveUser(ctx.db, 'patient', 'someone@test.local');
    const pt = await agentFor('someone@test.local');
    for (const [method, url] of [
      ['get', `/api/patients/${patient.id}/invitation`],
      ['post', `/api/patients/${patient.id}/invitation`],
      ['post', `/api/patients/${patient.id}/invitation/revoke`],
    ] as const) {
      expect((await pt[method](url)).status, url).toBe(403);
    }
    expect((await secretary.get('/api/patients/00000000-0000-4000-8000-000000000000/invitation')).status).toBe(404);
  });
});

describe('12: rate limits and token confidentiality', () => {
  it('invitation sending is limited per staff account', async () => {
    await setup({ PATIENT_INVITE_RATE_LIMIT_MAX: 3 });
    const { patient } = await registerInvited(); // 1
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push((await secretary.post(`/api/patients/${patient.id}/invitation`)).status);
    expect(answers).toEqual([200, 200, 429, 429]);
    // Registering without an invitation is not counted.
    expect((await secretary.post('/api/patients').send({ fullName: 'Plain', dob: '1930-01-01', gender: 'male' })).status).toBe(201);
  });

  it('checking and redeeming links is limited per IP', async () => {
    await setup({ PASSWORD_RESET_RATE_LIMIT_MAX: 4 });
    const answers = [];
    for (let i = 0; i < 6; i++) answers.push((await check(`guess-${i}-${'y'.repeat(40)}`)).status);
    expect(answers.slice(0, 4)).toEqual([400, 400, 400, 400]);
    expect(answers.slice(4)).toEqual([429, 429]);
  });

  it('no response to staff ever carries the token or its hash', async () => {
    const created = await registerInvited();
    const raw = lastLink();
    const answers = [
      created,
      (await secretary.get(`/api/patients/${created.patient.id}/invitation`)).body,
      (await secretary.get(`/api/patients/${created.patient.id}`)).body,
      (await secretary.get('/api/patients')).body,
    ];
    for (const body of answers) {
      expect(JSON.stringify(body)).not.toContain(raw);
      expect(JSON.stringify(body)).not.toContain(sha(raw));
      expect(JSON.stringify(body)).not.toContain('!invited');
    }
  });
});

describe('13–14: roles', () => {
  it('a Doctor and an unassigned Health Worker can neither invite nor see or manage invitations', async () => {
    const { patient } = await registerInvited();
    await insertActiveUser(ctx.db, 'healthworker', 'doctor@test.local', PW, { subrole: 'doctor' });
    await insertActiveUser(ctx.db, 'healthworker', 'unassigned@test.local', PW, { subrole: null });
    for (const who of ['doctor@test.local', 'unassigned@test.local']) {
      const agent = await agentFor(who);
      for (const [method, url, body] of [
        ['post', '/api/patients', walkIn({ email: 'x@test.local', duplicatesReviewed: true })],
        ['get', `/api/patients/${patient.id}/invitation`, undefined],
        ['post', `/api/patients/${patient.id}/invitation`, undefined],
        ['post', `/api/patients/${patient.id}/invitation/revoke`, undefined],
        ['post', '/api/patients/possible-duplicates', { fullName: 'Maria Santos', dob: '1958-04-12' }],
      ] as const) {
        const res = await agent[method](url).send(body);
        expect(res.status, `${who} ${url}`).toBe(403);
      }
    }
    expect(invitationMail()).toHaveLength(1);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE email = 'x@test.local'`).get()).toEqual({ n: 0 });
  });

  it('Admin and SuperAdmin keep the front-desk override; Admin email override cannot activate an invited account', async () => {
    await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
    const admin = await agentFor('admin@test.local');
    const { patient } = await registerInvited({}, admin);
    expect((await admin.post(`/api/patients/${patient.id}/invitation`)).status).toBe(200);
    const sa = request.agent(ctx.app);
    expect((await sa.post(loginPath(ctx.config.SUPERADMIN_EMAIL)).send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD })).status).toBe(200);
    expect((await sa.get(`/api/patients/${patient.id}/invitation`)).status).toBe(200);
    const override = await admin.post(`/api/patients/${patient.id}/verify-email`).send({ reason: 'patient has no internet at home' });
    expect(override.status).toBe(409);
    expect(override.body.error.code).toBe('NOT_ACTIVATED');
    expect(userByEmail('maria.santos@test.local')).toMatchObject({ status: 'pending', email_verified: 0 });
  });
});

describe('15–16: online self-registration and requests are unchanged', () => {
  it('self-registration still works and is recorded as online; public paths never activate an invited account', async () => {
    const signup = await request(ctx.app).post('/api/auth/patient/signup').send({ fullName: 'Online Person', email: 'online.person@test.local', password: PW, dob: '1980-02-02', gender: 'male' });
    expect(signup.status).toBe(201);
    expect(ctx.db.prepare(`SELECT registration_source, created_by FROM patients WHERE email = 'online.person@test.local'`).get()).toEqual({ registration_source: 'online', created_by: null });
    expect(ctx.db.prepare(`SELECT purpose FROM email_outbox`).all()).toEqual([{ purpose: 'email_verification' }]);

    await registerInvited();
    const before = ctx.db.prepare(`SELECT COUNT(*) AS n FROM email_outbox`).get();
    const resend = await request(ctx.app).post('/api/auth/patient/resend-verification').send({ email: 'maria.santos@test.local' });
    const forgot = await request(ctx.app).post('/api/auth/patient/forgot-password').send({ email: 'maria.santos@test.local' });
    expect(resend.status).toBe(200);
    expect(forgot.status).toBe(200);
    // Same generic answers as for unknown addresses; nothing queued.
    const unknownResend = await request(ctx.app).post('/api/auth/patient/resend-verification').send({ email: 'nobody@test.local' });
    expect(resend.body.message).toBe(unknownResend.body.message);
    expect(ctx.db.prepare(`SELECT COUNT(*) AS n FROM email_outbox`).get()).toEqual(before);
    expect((await request(ctx.app).post('/api/auth/patient/signup').send({ fullName: 'Maria', email: 'maria.santos@test.local', password: PW, dob: '1958-04-12', gender: 'female' })).status).toBe(409);
  });

  it('an activated walk-in patient can request an appointment outside clinic hours; it stays Pending', async () => {
    await setup({ CLINIC_TIMEZONE: TZ });
    await registerInvited();
    await accept(lastLink());
    const at = (days: number, h: number, m = 0) => {
      const [y, mo, d] = addDays(clinicDate(TZ), days).split('-').map(Number);
      return clinicWallTimeToUtc(TZ, y, mo, d, h, m)!.toISOString();
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(at(1, 22, 30)));
    const pt = request.agent(ctx.app);
    expect((await pt.post(loginPath('maria.santos@test.local')).send({ email: 'maria.santos@test.local', password: NEW_PW })).status).toBe(200);
    const res = await pt.post('/api/appointments').send({ start: at(2, 8, 30) });
    expect(res.status).toBe(201);
    expect(res.body.appointment.status).toBe('pending');
  });
});

describe('18–19: email content, logs and audit', () => {
  it('the invitation email has no password, name, birth date or clinical words', async () => {
    await registerInvited();
    await accept(lastLink());
    const [mail] = invitationMail();
    const text = `${mail.subject}\n${mail.body}`.toLowerCase();
    for (const word of ['screening', 'cataract', 'fundus', 'finding', 'diagnos', 'result', 'referral', 'report', 'maria', 'santos', '1958', 'birth']) {
      expect(text, word).not.toContain(word);
    }
    expect(text).not.toContain(NEW_PW.toLowerCase());
    expect(text).not.toContain('password:');
  });

  it('no invitation token reaches the request logs, service logs or audit trail', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'info' }, new Writable({ write: (chunk, _e, cb) => (lines.push(String(chunk)), cb()) }));
    const logged = express();
    logged.use(createRequestLogger(logger));
    logged.use(ctx.app);
    const desk = request.agent(logged);
    expect((await desk.post(loginPath('secretary@test.local')).send({ email: 'secretary@test.local', password: PW })).status).toBe(200);
    smtp.mode = 'offline';
    const res = await desk.post('/api/patients').send(walkIn());
    expect(res.status).toBe(201);
    await desk.post(`/api/patients/${res.body.patient.id}/invitation`);
    smtp.mode = 'ok';
    await flush();
    const raws = invitationMail().map((m) => tokenIn(m.body));
    expect(raws).toHaveLength(2);
    await request(logged).post('/api/auth/patient/invitation/check').send({ token: raws[1] });
    await request(logged).get(`/activate-account?token=${raws[1]}`); // a mangled link pasted with ?token=
    await request(logged).post('/api/auth/patient/invitation/accept').send({ token: raws[1], password: NEW_PW });

    expect(lines.length).toBeGreaterThan(4);
    const trail = JSON.stringify({ lines, serviceLogs, audit: ctx.db.prepare(`SELECT action, details FROM audit_logs`).all() });
    for (const raw of raws) {
      expect(trail).not.toContain(raw);
      expect(trail).not.toContain(sha(raw));
    }
    expect(trail).not.toContain(NEW_PW);
    expect(trail).not.toContain(PW);
  });
});
