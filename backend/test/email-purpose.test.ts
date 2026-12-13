import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Transporter } from 'nodemailer';
import { createAuditService } from '../src/services/auditService.js';
import { redactRequest, redactUrl } from '../src/lib/logRedaction.js';
import {
  ALREADY_VERIFIED_ERROR,
  CHANGE_GONE_ERROR,
  EXPIRED_ERROR,
  PERMANENT_PREFIX,
  REVOKED_ERROR,
  SUPERSEDED_ERROR,
  createEmailService,
  requeueUndelivered,
  validateOutgoing,
  type OutgoingEmail,
} from '../src/services/emailService.js';
import { createTestContext, insertActiveUser, loginPath, type TestContext } from './helpers.js';

/**
 * P5: every outbox email is handled by its own purpose and its own link
 * token. Fake SMTP transport, synthetic accounts, temporary encrypted
 * databases; no email leaves the test.
 */

const SMTP_PASS = 'smtp-app-password-SECRET-42';
const SMTP_ENV = { SMTP_HOST: 'smtp.test', SMTP_PORT: 587, SMTP_USER: 'unit@test', SMTP_PASS, SMTP_FROM: 'PeekSee <unit@test>' };
const PW = 'password-123';

type Mode = 'ok' | 'offline' | 'temporary' | 'permanent' | 'hold';
const smtp = {
  mode: 'ok' as Mode,
  sent: [] as { to: string; subject: string; text: string }[],
  release: [] as (() => void)[],
};
function fakeTransport(): Transporter {
  return {
    verify: async () => true,
    close: () => undefined,
    sendMail: async (msg: { to: string; subject: string; text: string }) => {
      if (smtp.mode === 'offline') throw Object.assign(new Error('getaddrinfo EAI_AGAIN smtp.test'), { code: 'EDNS' });
      if (smtp.mode === 'temporary') {
        throw Object.assign(new Error('451 4.3.0 try again later'), { code: 'EMESSAGE', responseCode: 451, command: 'DATA' });
      }
      if (smtp.mode === 'permanent') {
        throw Object.assign(new Error('550 5.1.1 no such user'), { code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' });
      }
      if (smtp.mode === 'hold') await new Promise<void>((resolve) => smtp.release.push(resolve));
      smtp.sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { accepted: [msg.to], rejected: [], response: '250 OK' };
    },
  } as unknown as Transporter;
}

let ctx: TestContext;
const logs: unknown[] = [];

beforeEach(async () => {
  smtp.mode = 'ok';
  smtp.sent = [];
  smtp.release = [];
  logs.length = 0;
  ctx = await createTestContext({ ...SMTP_ENV, APP_BASE_URL: 'http://unit.test' }, { smtpTransportFactory: () => fakeTransport() });
  // The service under test logs into `logs` (the context's own logger is silent).
  ctx.email = createEmailService(ctx.db, ctx.config, ctx.audit, (level, msg, extra) => logs.push({ level, msg, extra }), {
    transportFactory: () => fakeTransport(),
  });
});
afterEach(() => ctx.cleanup());

const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
type Row = { id: number; user_id: number | null; to: string; subject: string; body: string; purpose: string; token_hash: string | null; expires_at: string | null; status: string; attempts: number; last_error: string | null };
const rows = (where = '1 = 1', ...args: unknown[]) => ctx.db.prepare(`SELECT * FROM email_outbox WHERE ${where} ORDER BY id`).all(...args) as Row[];
const row = (id: number) => rows('id = ?', id)[0];
const tokenIn = (body: string) => /token=([A-Za-z0-9_-]+)/.exec(body)?.[1] ?? '';
/** Make every pending row due for the worker now. */
const makeDue = () => ctx.db.prepare(`UPDATE email_outbox SET updated_at = datetime('now', '-2 hours') WHERE status = 'pending'`).run();
const flush = async () => {
  makeDue();
  return ctx.email.flushDue();
};

async function patientSignup(email: string) {
  const res = await request(ctx.app).post('/api/auth/patient/signup').send({ fullName: 'Synthetic Patient', email, password: PW, dob: '1960-01-01', gender: 'female' });
  expect(res.status).toBe(201);
  return (ctx.db.prepare(`SELECT id FROM users WHERE email = ?`).get(email) as { id: number }).id;
}
async function verifiedPatient(email: string) {
  const id = await insertActiveUser(ctx.db, 'patient', email);
  const agent = request.agent(ctx.app);
  expect((await agent.post(loginPath(email)).send({ email, password: PW })).status).toBe(200);
  return { id, agent };
}
const forgot = (email: string) => request(ctx.app).post('/api/auth/patient/forgot-password').send({ email });

describe('each flow records its purpose and its own link token', () => {
  it('verification, password reset, email change, change notice and test mail', async () => {
    const unverified = await patientSignup('new.patient@test.local');
    const { id, agent } = await verifiedPatient('pt@test.local');
    await forgot('pt@test.local');
    expect((await agent.post('/api/settings/email-change').send({ email: 'moved@test.local' })).status).toBe(202);
    const change = rows(`purpose = 'email_change'`)[0];
    expect((await request(ctx.app).post('/api/auth/patient/confirm-email-change').send({ token: tokenIn(change.body) })).status).toBe(200);

    const byPurpose = Object.fromEntries(rows().map((r) => [r.purpose, r]));
    expect(Object.keys(byPurpose).sort()).toEqual(['email_change', 'email_change_notice', 'email_verification', 'password_reset']);
    for (const purpose of ['email_verification', 'password_reset', 'email_change']) {
      const r = byPurpose[purpose];
      const token = ctx.db.prepare(`SELECT token_hash, expires_at FROM email_tokens WHERE token_hash = ?`).get(sha(tokenIn(r.body))) as { token_hash: string; expires_at: string } | undefined;
      expect(token, purpose).toBeDefined();
      // The row points at its own token (by hash, never the raw token) and carries that token's expiry.
      expect(r, purpose).toMatchObject({ token_hash: token!.token_hash, expires_at: token!.expires_at });
      expect(r.body).not.toContain(r.token_hash!);
    }
    expect(byPurpose.email_verification.user_id).toBe(unverified);
    expect(byPurpose.password_reset.user_id).toBe(id);
    // Each by its own lifetime: a reset link lives 30 minutes, a verification link 24 hours.
    const life = (r: Row) => (Date.parse(r.expires_at!) - Date.now()) / 60_000;
    expect(life(byPurpose.password_reset)).toBeLessThanOrEqual(30);
    expect(life(byPurpose.email_verification)).toBeGreaterThan(23 * 60);
    // The notice to the old address carries no link and no token.
    expect(byPurpose.email_change_notice).toMatchObject({ to: 'pt@test.local', token_hash: null, expires_at: null });
    expect(byPurpose.email_change_notice.body).not.toMatch(/token=/);

    const sa = request.agent(ctx.app);
    expect((await sa.post(loginPath(ctx.config.SUPERADMIN_EMAIL)).send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD })).status).toBe(200);
    expect((await sa.post('/api/system/smtp/test').send({ mode: 'email', to: 'sa-inbox@test.local' })).body.delivery).toBe('sent');
    expect(rows(`purpose = 'smtp_test'`)).toEqual([expect.objectContaining({ user_id: null, token_hash: null, status: 'sent' })]);
  });

  it('purpose metadata is validated on the server before anything is queued', async () => {
    const base = { to: 'a@test.local', subject: 's', text: 't' };
    const hash = sha('x');
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const bad: unknown[] = [
      { ...base },
      { ...base, purpose: 'screening_result' },
      { ...base, purpose: 'unclassified' },
      { ...base, purpose: 'email_verification' },
      { ...base, purpose: 'password_reset', token: { hash: 'raw-token-not-a-hash', expiresAt } },
      { ...base, purpose: 'patient_invitation', token: { hash, expiresAt: 'soon' } },
      { ...base, purpose: 'smtp_test', token: { hash, expiresAt } },
    ];
    for (const email of bad) {
      expect(() => validateOutgoing(email as OutgoingEmail), JSON.stringify(email)).toThrow();
      await expect(ctx.email.send(email as OutgoingEmail)).rejects.toThrow();
    }
    expect(rows()).toEqual([]);
  });
});

describe('purposes are independent', () => {
  it('a password reset does not cancel a queued email-change link, and a new change link does not cancel the reset', async () => {
    const { agent } = await verifiedPatient('pt@test.local');
    smtp.mode = 'offline';
    await agent.post('/api/settings/email-change').send({ email: 'moved@test.local' });
    await forgot('pt@test.local');
    expect(rows().map((r) => [r.purpose, r.status])).toEqual([
      ['email_change', 'pending'],
      ['password_reset', 'pending'],
    ]);
    // A second change link replaces only the first change email.
    await agent.post('/api/settings/email-change/resend').send({});
    expect(rows().map((r) => [r.purpose, r.status, r.last_error])).toEqual([
      ['email_change', 'cancelled', SUPERSEDED_ERROR],
      ['password_reset', 'pending', expect.anything()],
      ['email_change', 'pending', expect.anything()],
    ]);
    smtp.mode = 'ok';
    await flush();
    expect(smtp.sent.map((m) => m.subject).sort()).toEqual(['Confirm your new PeekSee email address', 'Reset your PeekSee password']);
  });

  it('a resent verification email replaces only the earlier verification email', async () => {
    smtp.mode = 'offline';
    const userId = await patientSignup('new.patient@test.local');
    const other = await ctx.email.send({ to: 'new.patient@test.local', subject: 'Notice', text: 'n', purpose: 'email_change_notice' }, userId);
    await request(ctx.app).post('/api/auth/patient/resend-verification').send({ email: 'new.patient@test.local' });
    const verification = rows(`purpose = 'email_verification'`);
    expect(verification.map((r) => r.status)).toEqual(['cancelled', 'pending']);
    expect(row(other.outboxId).status).toBe('pending');
  });
});

describe('expiry follows each email’s own link', () => {
  it('a queued reset email expires on the reset TTL, even though a verification link of the same age would still be valid', async () => {
    await verifiedPatient('pt@test.local');
    smtp.mode = 'offline';
    await forgot('pt@test.local');
    const [reset] = rows();
    // 31 minutes later: past the 30-minute reset TTL, far inside the 24-hour verification TTL.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });
    try {
      smtp.mode = 'ok';
      await flush();
    } finally {
      vi.useRealTimers();
    }
    expect(row(reset.id)).toMatchObject({ status: 'expired', last_error: EXPIRED_ERROR });
    expect(smtp.sent).toEqual([]);
  });

  it('a queued verification email is still sent after 31 minutes (its link lives 24 hours)', async () => {
    smtp.mode = 'offline';
    await patientSignup('new.patient@test.local');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 });
    try {
      smtp.mode = 'ok';
      await flush();
    } finally {
      vi.useRealTimers();
    }
    expect(rows().map((r) => r.status)).toEqual(['sent']);
    expect(smtp.sent).toHaveLength(1);
  });

  it('mail without a link has no expiry of its own: sent within 7 days, expired after', async () => {
    smtp.mode = 'offline';
    const fresh = await ctx.email.send({ to: 'a@test.local', subject: 'Notice', text: 'n', purpose: 'email_change_notice' }, 1);
    const stale = await ctx.email.send({ to: 'b@test.local', subject: 'Notice', text: 'n', purpose: 'email_change_notice' }, 1);
    ctx.db.prepare(`UPDATE email_outbox SET created_at = datetime('now', '-6 days') WHERE id = ?`).run(fresh.outboxId);
    ctx.db.prepare(`UPDATE email_outbox SET created_at = datetime('now', '-8 days') WHERE id = ?`).run(stale.outboxId);
    smtp.mode = 'ok';
    await flush();
    expect(row(fresh.outboxId).status).toBe('sent');
    expect(row(stale.outboxId)).toMatchObject({ status: 'expired', last_error: EXPIRED_ERROR });
  });

  it('an expired link is retired by the worker even while SMTP is down, and never re-armed', async () => {
    smtp.mode = 'offline';
    await patientSignup('new.patient@test.local');
    const past = new Date(Date.now() - 1000).toISOString();
    ctx.db.prepare(`UPDATE email_tokens SET expires_at = ?`).run(past);
    ctx.db.prepare(`UPDATE email_outbox SET expires_at = ?`).run(past);
    await flush();
    expect(rows()[0].status).toBe('expired');
    expect(requeueUndelivered(ctx.db)).toBe(0);
    // And the link itself is refused (unchanged behaviour).
    expect((await request(ctx.app).post('/api/auth/patient/verify-email').send({ token: tokenIn(rows()[0].body) })).body.error.code).toBe('TOKEN_EXPIRED');
  });
});

describe('revoked links are never sent', () => {
  it('a cancelled email change stops its queued confirmation email', async () => {
    const { agent } = await verifiedPatient('pt@test.local');
    smtp.mode = 'offline';
    await agent.post('/api/settings/email-change').send({ email: 'moved@test.local' });
    expect((await agent.delete('/api/settings/email-change')).status).toBeLessThan(300);
    smtp.mode = 'ok';
    await flush();
    expect(rows()[0]).toMatchObject({ status: 'cancelled' });
    expect(smtp.sent).toEqual([]);
  });

  it('a used reset link stops a duplicate queued email carrying it', async () => {
    await verifiedPatient('pt@test.local');
    smtp.mode = 'offline';
    await forgot('pt@test.local');
    const [queued] = rows();
    const reset = await request(ctx.app).post('/api/auth/patient/reset-password').send({ token: tokenIn(queued.body), password: 'brand-new-password-9' });
    expect(reset.status).toBe(200);
    smtp.mode = 'ok';
    await flush();
    expect(row(queued.id)).toMatchObject({ status: 'cancelled', last_error: REVOKED_ERROR });
    expect(smtp.sent).toEqual([]);
  });

  it('a verification email to an account verified meanwhile (e.g. by an Admin) is not sent', async () => {
    smtp.mode = 'offline';
    const userId = await patientSignup('new.patient@test.local');
    ctx.db.prepare(`UPDATE users SET email_verified = 1 WHERE id = ?`).run(userId);
    smtp.mode = 'ok';
    await flush();
    expect(rows()[0]).toMatchObject({ status: 'cancelled', last_error: ALREADY_VERIFIED_ERROR });
    expect(smtp.sent).toEqual([]);
  });

  it('an email-change link whose change was already confirmed elsewhere is not sent', async () => {
    const { id, agent } = await verifiedPatient('pt@test.local');
    smtp.mode = 'offline';
    await agent.post('/api/settings/email-change').send({ email: 'moved@test.local' });
    ctx.db.prepare(`UPDATE users SET pending_email = NULL WHERE id = ?`).run(id);
    smtp.mode = 'ok';
    await flush();
    expect(rows()[0]).toMatchObject({ status: 'cancelled', last_error: CHANGE_GONE_ERROR });
  });

  it('the SuperAdmin cannot retry an email whose link was revoked', async () => {
    await verifiedPatient('pt@test.local');
    smtp.mode = 'permanent';
    await forgot('pt@test.local');
    const [failed] = rows();
    expect(failed.status).toBe('failed');
    ctx.db.prepare(`DELETE FROM email_tokens`).run(); // e.g. replaced or cancelled
    const sa = request.agent(ctx.app);
    await sa.post(loginPath(ctx.config.SUPERADMIN_EMAIL)).send({ email: ctx.config.SUPERADMIN_EMAIL, password: ctx.config.SUPERADMIN_PASSWORD });
    const list = await sa.get('/api/email-outbox');
    expect(list.body.emails[0]).toMatchObject({ type: 'Password reset', canRetry: false });
    expect((await sa.post(`/api/email-outbox/${failed.id}/retry`)).status).toBe(409);
    smtp.mode = 'ok';
    expect((await ctx.email.retry(failed.id)).delivery).toBe('queued');
    expect(row(failed.id).status).toBe('cancelled');
    expect(smtp.sent).toEqual([]);
  });
});

describe('retries and SMTP failures', () => {
  it('a temporary SMTP error is retried with backoff, never reported as sent, and sends once it clears', async () => {
    smtp.mode = 'temporary';
    const res = await ctx.email.send({ to: 'a@test.local', subject: 'Notice', text: 'n', purpose: 'email_change_notice' }, 1);
    expect(res.delivery).toBe('queued');
    expect(row(res.outboxId)).toMatchObject({ status: 'pending', attempts: 1 });
    // Not due yet: the backoff holds it.
    expect(await ctx.email.flushDue()).toBe(0);
    expect(row(res.outboxId).attempts).toBe(1);
    smtp.mode = 'ok';
    expect(await flush()).toBe(1);
    expect(row(res.outboxId)).toMatchObject({ status: 'sent', last_error: null });
  });

  it('retries are bounded: 10 failed attempts and the email is failed', async () => {
    smtp.mode = 'temporary';
    const res = await ctx.email.send({ to: 'a@test.local', subject: 'Notice', text: 'n', purpose: 'email_change_notice' }, 1);
    for (let i = 0; i < 12; i++) await flush();
    expect(row(res.outboxId)).toMatchObject({ status: 'failed', attempts: 10 });
  });

  it('a permanent refusal (5xx on the recipient) fails at once and is not re-armed on restart', async () => {
    smtp.mode = 'permanent';
    const res = await ctx.email.send({ to: 'nobody@test.local', subject: 'Notice', text: 'n', purpose: 'email_change_notice' }, 1);
    expect(res.delivery).toBe('queued');
    expect(row(res.outboxId)).toMatchObject({ status: 'failed', attempts: 1 });
    expect(row(res.outboxId).last_error!.startsWith(PERMANENT_PREFIX)).toBe(true);
    expect(requeueUndelivered(ctx.db)).toBe(0);
  });

  it('a rejected recipient is not a success', async () => {
    const svc = createEmailService(ctx.db, ctx.config, ctx.audit, () => undefined, {
      transport: { sendMail: async () => ({ accepted: [], rejected: ['a@test.local'], response: '250 OK' }), verify: async () => true } as unknown as Transporter,
    });
    const res = await svc.send({ to: 'a@test.local', subject: 'Notice', text: 'n', purpose: 'email_change_notice' }, 1);
    expect(res.delivery).toBe('queued');
    expect(row(res.outboxId).status).not.toBe('sent');
  });

  it('a retry never issues a new token, and a verification retry touches no other email', async () => {
    smtp.mode = 'offline';
    await patientSignup('new.patient@test.local');
    const tokensBefore = ctx.db.prepare(`SELECT * FROM email_tokens ORDER BY id`).all();
    smtp.mode = 'ok';
    await flush();
    expect(ctx.db.prepare(`SELECT * FROM email_tokens ORDER BY id`).all()).toEqual(tokensBefore);
    expect(smtp.sent).toHaveLength(1);
    expect(tokenIn(smtp.sent[0].text)).toBe(tokenIn(rows()[0].body)); // the same link, not a new one
  });
});

describe('duplicate delivery and concurrency', () => {
  it('overlapping worker ticks and a racing immediate send deliver each email once', async () => {
    smtp.mode = 'offline';
    const a = await ctx.email.send({ to: 'a@test.local', subject: 'A', text: 'a', purpose: 'email_change_notice' }, 1);
    const b = await ctx.email.send({ to: 'b@test.local', subject: 'B', text: 'b', purpose: 'email_change_notice' }, 1);
    smtp.mode = 'hold';
    makeDue();
    const first = ctx.email.flushDue();
    const second = ctx.email.flushDue(); // overlapping tick: refused while the first runs
    expect(await second).toBe(0);
    while (smtp.release.length === 0) await new Promise((r) => setTimeout(r, 1));
    // While A is in flight, an admin retry of A finds nothing to send.
    expect((await ctx.email.retry(a.outboxId)).delivery).toBe('queued');
    while (smtp.release.length > 0 || smtp.sent.length < 2) {
      smtp.release.shift()?.();
      await new Promise((r) => setTimeout(r, 1));
    }
    expect(await first).toBe(2);
    expect(smtp.sent.map((m) => m.to)).toEqual(['a@test.local', 'b@test.local']);
    // Sent rows are final: a later tick, retry or restart re-queue sends nothing again.
    smtp.mode = 'ok';
    await flush();
    await ctx.email.retry(b.outboxId);
    expect(requeueUndelivered(ctx.db)).toBe(0);
    expect(smtp.sent).toHaveLength(2);
  });

  it('a link revoked while an earlier email is being sent is checked again right before its own send', async () => {
    const { agent } = await verifiedPatient('pt@test.local');
    smtp.mode = 'offline';
    await ctx.email.send({ to: 'x@test.local', subject: 'First', text: 'x', purpose: 'email_change_notice' }, 1);
    await agent.post('/api/settings/email-change').send({ email: 'moved@test.local' });
    smtp.mode = 'hold';
    makeDue();
    const tick = ctx.email.flushDue(); // selected both rows; the first is now in flight
    while (smtp.release.length === 0) await new Promise((r) => setTimeout(r, 1));
    expect((await agent.delete('/api/settings/email-change')).status).toBeLessThan(300); // revokes the second row's link
    smtp.release.shift()!();
    await tick;
    expect(smtp.sent.map((m) => m.subject)).toEqual(['First']);
    expect(rows(`purpose = 'email_change'`)[0].status).toBe('cancelled');
  });
});

describe('secrets and clinical data', () => {
  it('no raw token, link or SMTP password reaches the logs or the audit trail, even on failures', async () => {
    const { agent } = await verifiedPatient('pt@test.local');
    smtp.mode = 'temporary';
    await patientSignup('new.patient@test.local');
    await forgot('pt@test.local');
    await agent.post('/api/settings/email-change').send({ email: 'moved@test.local' });
    smtp.mode = 'permanent';
    await flush();
    smtp.mode = 'ok';
    await flush();
    const raws = rows().map((r) => tokenIn(r.body)).filter(Boolean);
    expect(raws.length).toBe(3);
    const trail = JSON.stringify({ logs, audit: ctx.db.prepare(`SELECT action, details FROM audit_logs`).all() });
    for (const secret of [...raws, SMTP_PASS]) expect(trail).not.toContain(secret);
    expect(trail).not.toMatch(/token=/);
  });

  it('request logs redact token query values and drop credential headers', () => {
    expect(redactUrl('/verify-email?token=abc123&lang=en')).toBe('/verify-email?token=[redacted]&lang=en');
    expect(redactUrl('/api/x?Token=a&code=b&page=2')).toBe('/api/x?Token=[redacted]&code=[redacted]&page=2');
    expect(redactUrl('/reset-password#token=abc')).toBe('/reset-password');
    const logged = redactRequest({
      method: 'GET',
      url: '/verify-email?token=SECRET',
      headers: { cookie: 'peeksee_session=SESSION', referer: 'http://unit/verify-email?token=SECRET', authorization: 'Bearer X', 'user-agent': 'ua' },
    });
    expect(JSON.stringify(logged)).not.toMatch(/SECRET|SESSION|Bearer/);
    expect(logged.headers).toEqual({ referer: 'http://unit/verify-email?token=[redacted]', 'user-agent': 'ua' });
  });

  it('no email carries clinical information', async () => {
    const { agent } = await verifiedPatient('pt@test.local');
    await patientSignup('new.patient@test.local');
    await forgot('pt@test.local');
    await agent.post('/api/settings/email-change').send({ email: 'moved@test.local' });
    const text = JSON.stringify(rows().map((r) => ({ subject: r.subject, body: r.body }))).toLowerCase();
    for (const word of ['screening', 'cataract', 'fundus', 'finding', 'diagnos', 'result', 'referral', 'report', 'patient id', 'dob', 'birth']) {
      expect(text, word).not.toContain(word);
    }
  });

  it('the patient routes keep their rate limits and same-origin (CSRF) guard', async () => {
    const crossSite = await request(ctx.app).post('/api/auth/patient/forgot-password').set('Origin', 'https://evil.example').send({ email: 'pt@test.local' });
    expect(crossSite.status).toBe(403);
    await verifiedPatient('pt@test.local');
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push((await forgot('pt@test.local')).status);
    expect(answers.slice(0, 3)).toEqual([200, 200, 200]);
    expect(answers).toContain(429); // per-address limit (3 / 15 min)
  });
});

describe('the outbox needs no audit service change', () => {
  it('a separate service instance on the same database sees the same rules', async () => {
    smtp.mode = 'offline';
    await patientSignup('new.patient@test.local');
    const other = createEmailService(ctx.db, ctx.config, createAuditService(ctx.db), () => undefined, { transportFactory: () => fakeTransport() });
    smtp.mode = 'ok';
    makeDue();
    expect(await other.flushDue()).toBe(1);
    expect(rows()[0].status).toBe('sent');
  });
});
