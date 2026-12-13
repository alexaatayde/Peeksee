import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Transporter } from 'nodemailer';
import type { SmtpSettings } from '../src/services/emailService.js';
import { applyStoredSmtpSettings, maskEmail } from '../src/services/smtpSettings.js';
import { createTestContext, insertActiveUser, type TestContext, loginPath, deskAgent } from './helpers.js';

type Agent = ReturnType<typeof request.agent>;

const SECRET = 'app-pass-SECRET-1234';
const NEW_SECRET = 'new-pass-SECRET-5678';

/* -------------------------------------------------- fake SMTP transport --- */

interface FakeSmtp {
  /** Passwords the fake relay accepts. */
  goodPasswords: Set<string>;
  sent: { to: string; subject: string }[];
  /** Simulate the network being down. */
  offline: boolean;
  verified: SmtpSettings[];
  factory: (smtp: SmtpSettings) => Transporter;
}

function fakeSmtp(): FakeSmtp {
  const state: FakeSmtp = {
    goodPasswords: new Set([SECRET, NEW_SECRET]),
    sent: [],
    offline: false,
    verified: [],
    factory: (smtp) =>
      ({
        verify: async () => {
          state.verified.push(smtp);
          if (state.offline) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', command: 'CONN' });
          if (!state.goodPasswords.has(smtp.pass)) {
            throw Object.assign(new Error('Invalid login: 535 5.7.8 Username and Password not accepted'), { code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN' });
          }
          return true;
        },
        sendMail: async (msg: { to: string; subject: string }) => {
          if (state.offline) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', command: 'CONN' });
          if (!state.goodPasswords.has(smtp.pass)) throw Object.assign(new Error('535 auth'), { code: 'EAUTH', command: 'AUTH PLAIN' });
          state.sent.push({ to: msg.to, subject: msg.subject });
          return { accepted: [msg.to], rejected: [], response: '250 2.0.0 OK' };
        },
        close: () => undefined,
      }) as unknown as Transporter,
  };
  return state;
}

async function signedIn(ctx: TestContext, email: string, password: string): Promise<Agent> {
  const agent = request.agent(ctx.app);
  expect((await agent.post(loginPath(email)).send({ email, password })).status).toBe(200);
  return agent;
}

function audits(ctx: TestContext, action: string) {
  return ctx.db.prepare(`SELECT * FROM audit_logs WHERE action = ? ORDER BY id`).all(action) as { actor_id: number; details: string | null }[];
}

const SMTP_ENV = { SMTP_HOST: 'smtp.example.org', SMTP_PORT: 587, SMTP_USER: 'unit@example.org', SMTP_PASS: SECRET, SMTP_FROM: 'PeekSee <unit@example.org>' };

async function setup(overrides: Parameters<typeof createTestContext>[0] = {}) {
  const smtp = fakeSmtp();
  const ctx = await createTestContext(overrides, { smtpTransportFactory: smtp.factory });
  await insertActiveUser(ctx.db, 'admin', 'admin@test.local');
  await insertActiveUser(ctx.db, 'healthworker', 'hw@test.local');
  return {
    ctx,
    smtp,
    sa: await signedIn(ctx, ctx.config.SUPERADMIN_EMAIL, ctx.config.SUPERADMIN_PASSWORD),
    admin: await signedIn(ctx, 'admin@test.local', 'password-123'),
    hw: await signedIn(ctx, 'hw@test.local', 'password-123'),
  };
}

/* --------------------------------------------------------------- consent --- */

const NOTICE = {
  care: { title: 'Consent to Eye Screening and Care', body: 'We collect your eye images and details to screen for cataract. Only your health center sees them; they are kept as medical records.' },
  research: { title: 'Consent to Use Images for Research', body: 'With your permission, de-identified eye images may be used to improve the AI. You can withdraw at any time from the patient portal.' },
};

describe('Consent Notice (/api/system/consent)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup({ CONSENT_REQUIRED: true });
  });
  afterEach(() => t.ctx.cleanup());

  const signup = (email: string, noticeVersion: string) =>
    request(t.ctx.app).post('/api/auth/patient/signup').send({
      fullName: 'Online Patient', email, password: 'password-123', dob: '1970-01-01', gender: 'female',
      consent: { noticeVersion, care: true, research: true },
    });

  it('v1 is the pre-existing notice (no stored text); agreed counts come from real consent records', async () => {
    expect((await signup('p1@test.local', '2026-10-30')).status).toBe(201);
    const res = await t.sa.get('/api/system/consent');
    expect(res.status).toBe(200);
    expect(res.body.current).toMatchObject({ seq: 1, version: '2026-10-30', label: 'v1' });
    expect(res.body.nextLabel).toBe('v2');
    expect(res.body.versions).toEqual([
      expect.objectContaining({ label: 'v1', textStored: false, current: true, agreed: { care: 1, research: 1 } }),
    ]);
    expect(res.body.draft).toBeNull();
  });

  it('draft: saved for the SuperAdmin only, not shown to patients', async () => {
    const res = await t.sa.put('/api/system/consent/draft').send({ care: { title: 'Draft', body: 'half' }, research: { title: '', body: '' } });
    expect(res.status).toBe(200);
    expect(res.body.draft).toMatchObject({ care: { title: 'Draft', body: 'half' }, savedBy: 'Super Admin' });
    expect((await request(t.ctx.app).get('/api/consents/notice')).body.version).toBe('2026-10-30');
    expect(audits(t.ctx, 'consent.notice_draft_saved')).toHaveLength(1);
  });

  it('publish appends v2: patients see the new text, new consents must use it, old consents keep v1', async () => {
    expect((await signup('old@test.local', '2026-10-30')).status).toBe(201);
    await t.sa.put('/api/system/consent/draft').send({ care: { title: 'x', body: 'y' }, research: { title: '', body: '' } });

    const pub = await t.sa.post('/api/system/consent/publish').send(NOTICE);
    expect(pub.status).toBe(201);
    expect(pub.body.current).toMatchObject({ seq: 2, version: 'v2', label: 'v2', care: NOTICE.care, research: NOTICE.research });
    expect(pub.body.draft).toBeNull();
    expect(pub.body.versions.map((v: { label: string; current: boolean }) => [v.label, v.current])).toEqual([['v2', true], ['v1', false]]);
    expect(JSON.parse(audits(t.ctx, 'consent.notice_published')[0].details!)).toEqual({ version: 'v2', seq: 2 });

    // Patient-facing notice.
    const notice = (await request(t.ctx.app).get('/api/consents/notice')).body;
    expect(notice).toMatchObject({ version: 'v2', seq: 2 });
    expect(notice.consents[0]).toMatchObject({ type: 'care', required: true, title: NOTICE.care.title, body: NOTICE.care.body });
    expect(notice.consents[1]).toMatchObject({ type: 'research', required: false, body: NOTICE.research.body });

    // Backend enforcement: the old version is refused, the new one accepted.
    const stale = await signup('late@test.local', '2026-10-30');
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('NOTICE_OUTDATED');
    expect((await signup('new@test.local', 'v2')).status).toBe(201);

    // Past consents keep their version; nothing was rewritten.
    const versions = t.ctx.db.prepare(`SELECT DISTINCT notice_version AS v FROM consents ORDER BY id`).all();
    expect(versions).toEqual([{ v: '2026-10-30' }, { v: 'v2' }]);
    const counts = (await t.sa.get('/api/system/consent')).body.versions;
    expect(counts.find((v: { label: string }) => v.label === 'v1').agreed.care).toBe(1);
    expect(counts.find((v: { label: string }) => v.label === 'v2').agreed.care).toBe(1);
  });

  it('published notices and consents are append-only in the database', async () => {
    await t.sa.post('/api/system/consent/publish').send(NOTICE);
    expect(() => t.ctx.db.prepare(`UPDATE consent_notices SET care_body = 'changed' WHERE seq = 2`).run()).toThrow(/append-only/);
    expect(() => t.ctx.db.prepare(`DELETE FROM consent_notices WHERE seq = 1`).run()).toThrow(/append-only/);
  });

  it('screening still needs care consent (backend rule unchanged)', async () => {
    const patient = (await (await deskAgent(t.ctx)).post('/api/patients').send({ fullName: 'Walk In', dob: '1950-01-01', gender: 'male' })).body.patient;
    const res = await t.hw.post('/api/screenings').send({ patientId: patient.id, laterality: 'od' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONSENT_REQUIRED');
  });

  it('validates the notice text with zod', async () => {
    expect((await t.sa.post('/api/system/consent/publish').send({ care: NOTICE.care })).status).toBe(400);
    expect((await t.sa.post('/api/system/consent/publish').send({ ...NOTICE, care: { title: 'Care', body: 'too short' } })).status).toBe(400);
    expect((await t.sa.post('/api/system/consent/publish').send({ ...NOTICE, version: 'v9' })).status).toBe(400);
    expect((await request(t.ctx.app).get('/api/consents/notice')).body.version).toBe('2026-10-30');
  });

  it('rejects cross-origin publishing (CSRF guard)', async () => {
    expect((await t.sa.post('/api/system/consent/publish').set('Origin', 'https://evil.example').send(NOTICE)).status).toBe(403);
    expect(audits(t.ctx, 'consent.notice_published')).toHaveLength(0);
  });

  it('403 for admin and healthworker, 401 signed out', async () => {
    for (const agent of [t.admin, t.hw]) {
      expect((await agent.get('/api/system/consent')).status).toBe(403);
      expect((await agent.put('/api/system/consent/draft').send({ care: { title: '', body: '' }, research: { title: '', body: '' } })).status).toBe(403);
      expect((await agent.post('/api/system/consent/publish').send(NOTICE)).status).toBe(403);
    }
    expect((await request(t.ctx.app).get('/api/system/consent')).status).toBe(401);
    expect((await request(t.ctx.app).get('/api/consents/notice')).body.version).toBe('2026-10-30');
  });
});

/* ------------------------------------------------------------------ SMTP --- */

describe('Email / SMTP (/api/system/smtp, /api/email-outbox)', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    t = await setup(SMTP_ENV);
  });
  afterEach(() => t.ctx.cleanup());

  const settings = (extra: Record<string, unknown> = {}) => ({
    host: 'smtp.gmail.com', port: 465, user: 'peeksee.unit@gmail.com', from: 'PeekSee <peeksee.unit@gmail.com>', appBaseUrl: 'http://192.168.1.50:3000', ...extra,
  });

  it('GET reports the settings without ever returning the password', async () => {
    const res = await t.sa.get('/api/system/smtp');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ source: 'env', configured: true, host: 'smtp.example.org', port: 587, secure: false, user: 'unit@example.org', passwordSet: true, lastCheck: null });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it('save: the new settings must log in first; on success they are stored encrypted and used at once', async () => {
    const res = await t.sa.put('/api/system/smtp').send(settings({ password: NEW_SECRET }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ source: 'settings', host: 'smtp.gmail.com', port: 465, secure: true, appBaseUrl: 'http://192.168.1.50:3000', lastCheck: { ok: true } });
    expect(JSON.stringify(res.body)).not.toContain(NEW_SECRET);
    expect(t.smtp.verified.at(-1)).toMatchObject({ host: 'smtp.gmail.com', port: 465, secure: true, pass: NEW_SECRET });

    // At rest: encrypted inside system_settings (which sits in the encrypted DB).
    const raw = (t.ctx.db.prepare(`SELECT value FROM system_settings WHERE key = 'smtp'`).get() as { value: string }).value;
    expect(raw).not.toContain(NEW_SECRET);
    // Audit: no password, only whether it changed.
    const logged = audits(t.ctx, 'smtp.settings_updated')[0];
    expect(logged.details).not.toContain(NEW_SECRET);
    expect(JSON.parse(logged.details!)).toMatchObject({ host: 'smtp.gmail.com', passwordChanged: true, verified: true });

    // The live service uses the new relay right away.
    const sent = await t.sa.post('/api/system/smtp/test').send({ mode: 'email', to: 'someone@example.com' });
    expect(sent.body.delivery).toBe('sent');
    expect(t.ctx.config.SMTP_HOST).toBe('smtp.gmail.com');
    // Links in verification emails use the saved APP_BASE_URL.
    expect(t.ctx.config.APP_BASE_URL).toBe('http://192.168.1.50:3000');
  });

  it('a blank password keeps the saved one', async () => {
    expect((await t.sa.put('/api/system/smtp').send(settings())).status).toBe(200);
    expect(t.smtp.verified.at(-1)!.pass).toBe(SECRET);
    expect(JSON.parse(audits(t.ctx, 'smtp.settings_updated')[0].details!).passwordChanged).toBe(false);
  });

  it('safeguard: settings that fail the login test are NOT saved; the working relay stays in use', async () => {
    const res = await t.sa.put('/api/system/smtp').send(settings({ password: 'wrong-password' }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('SMTP_TEST_FAILED');
    expect(res.body.error.details).toEqual({ stage: 'auth' });
    expect(JSON.stringify(res.body)).not.toContain('wrong-password');
    expect(t.ctx.config.SMTP_HOST).toBe('smtp.example.org');
    expect(t.ctx.db.prepare(`SELECT 1 FROM system_settings WHERE key = 'smtp'`).get()).toBeUndefined();
    expect((await t.sa.get('/api/system/smtp')).body.lastCheck).toMatchObject({ ok: false, stage: 'auth' });
    expect(audits(t.ctx, 'smtp.settings_rejected')[0].details).not.toContain('wrong-password');
  });

  it('saveWithoutTest saves while offline (explicit), recorded as unverified', async () => {
    t.smtp.offline = true;
    expect((await t.sa.put('/api/system/smtp').send(settings())).status).toBe(422);
    const res = await t.sa.put('/api/system/smtp').send(settings({ saveWithoutTest: true }));
    expect(res.status).toBe(200);
    expect(JSON.parse(audits(t.ctx, 'smtp.settings_updated')[0].details!).verified).toBe(false);
  });

  it('saved settings win over SMTP_* on the next start', async () => {
    await t.sa.put('/api/system/smtp').send(settings({ password: NEW_SECRET }));
    const cfg = { ...SMTP_ENV, APP_BASE_URL: undefined as string | undefined, DB_KEY: t.ctx.config.DB_KEY };
    expect(applyStoredSmtpSettings(t.ctx.db, cfg)).toBe('settings');
    expect(cfg).toMatchObject({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 465, SMTP_PASS: NEW_SECRET, APP_BASE_URL: 'http://192.168.1.50:3000' });
    // With a different key the stored password can't be read: fall back to the environment.
    const other = { ...SMTP_ENV, APP_BASE_URL: undefined as string | undefined, DB_KEY: 'another-key-0123456789' };
    expect(applyStoredSmtpSettings(t.ctx.db, other)).toBe('env');
    expect(other.SMTP_HOST).toBe('smtp.example.org');
  });

  it('validates the settings with zod', async () => {
    expect((await t.sa.put('/api/system/smtp').send(settings({ port: 70000 }))).status).toBe(400);
    expect((await t.sa.put('/api/system/smtp').send(settings({ host: 'smtp gmail com' }))).status).toBe(400);
    expect((await t.sa.put('/api/system/smtp').send(settings({ from: 'nobody' }))).status).toBe(400);
    expect((await t.sa.put('/api/system/smtp').send(settings({ appBaseUrl: 'ftp://x' }))).status).toBe(400);
    expect((await t.sa.put('/api/system/smtp').send(settings({ extra: 1 }))).status).toBe(400);
  });

  it('connection test: connects and logs in, sends nothing', async () => {
    const res = await t.sa.post('/api/system/smtp/test').send({ mode: 'connection' });
    expect(res.body).toEqual({ mode: 'connection', ok: true, stage: null, hint: null });
    expect(t.smtp.sent).toHaveLength(0);
    expect(t.ctx.db.prepare(`SELECT count(*) AS n FROM email_outbox`).get()).toEqual({ n: 0 });
    t.smtp.offline = true;
    const down = await t.sa.post('/api/system/smtp/test').send({ mode: 'connection' });
    expect(down.body).toMatchObject({ ok: false, stage: 'connect' });
  });

  it('test email: "sent" only when the server accepted it; offline = queued, never sent', async () => {
    const ok = await t.sa.post('/api/system/smtp/test').send({ mode: 'email' });
    expect(ok.body).toMatchObject({ mode: 'email', delivery: 'sent', to: maskEmail(t.ctx.config.SUPERADMIN_EMAIL) });
    expect(t.smtp.sent).toEqual([{ to: t.ctx.config.SUPERADMIN_EMAIL, subject: 'PeekSee test email' }]);

    t.smtp.offline = true;
    const queued = await t.sa.post('/api/system/smtp/test').send({ mode: 'email', to: 'x@example.com' });
    expect(queued.body).toMatchObject({ delivery: 'queued', stage: 'connect' });
    const outbox = (await t.sa.get('/api/email-outbox')).body.emails;
    expect(outbox[0]).toMatchObject({ to: 'x***@example.com', type: 'Test email', status: 'queued', reason: 'Waiting for the network' });
    expect(outbox[1]).toMatchObject({ type: 'Test email', status: 'sent' });
  });

  it('unconfigured unit: test email is "unavailable", never sent', async () => {
    const bare = await setup();
    const res = await bare.sa.post('/api/system/smtp/test').send({ mode: 'email' });
    expect(res.body.delivery).toBe('unavailable');
    expect((await bare.sa.post('/api/system/smtp/test').send({ mode: 'connection' })).body.error.code).toBe('SMTP_NOT_CONFIGURED');
    expect((await bare.sa.get('/api/system/smtp')).body).toMatchObject({ source: 'none', configured: false, passwordSet: false });
    bare.ctx.cleanup();
  });

  it('outbox: masked recipients, no bodies or links; retry only where the link still works', async () => {
    const userId = await insertActiveUser(t.ctx.db, 'patient', 'maria.santos@yahoo.com');
    t.ctx.db.prepare(`UPDATE users SET email_verified = 0 WHERE id = ?`).run(userId);
    // P5: rows record their purpose and link token; retry checks that token is still live.
    const add = t.ctx.db.prepare(
      `INSERT INTO email_outbox (user_id, "to", subject, body, purpose, token_hash, expires_at, status, attempts, last_error, created_at) VALUES (?, ?, ?, ?, 'email_verification', ?, ?, ?, ?, ?, ?)`,
    );
    const token = (raw: string, expiresAt: string) => {
      const hash = createHash('sha256').update(raw).digest('hex');
      t.ctx.db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES (?, 'email_verification', ?, ?)`).run(userId, hash, expiresAt);
      return hash;
    };
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const later = new Date(Date.now() + 3600_000).toISOString();
    const freshRaw = 'SECRET-TOKEN-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const fresh = add.run(userId, 'maria.santos@yahoo.com', 'Verify your PeekSee account', `Open http://unit/verify-email?token=${freshRaw}`, token(freshRaw, later), later, 'failed', 10, 'stage=auth | code=EAUTH', now).lastInsertRowid;
    const superseded = add.run(userId, 'maria.santos@yahoo.com', 'Verify your PeekSee account', 'token=OLD', null, null, 'cancelled', 0, 'superseded: a newer email of the same kind replaced this one', now).lastInsertRowid;
    const past = '2020-01-02T00:00:00.000Z';
    const expired = add.run(userId, 'maria.santos@yahoo.com', 'Verify your PeekSee account', 'token=EXPIRED', token('EXPIRED-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', past), past, 'failed', 3, 'stage=auth', '2020-01-01 00:00:00').lastInsertRowid;

    const res = await t.sa.get('/api/email-outbox');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/maria\.santos|TOKEN|token=|verify-email/);
    const byId = (id: number | bigint) => res.body.emails.find((e: { id: number }) => e.id === Number(id));
    expect(byId(fresh)).toMatchObject({ to: 'ma***@yahoo.com', type: 'Email verification', status: 'failed', tries: 10, reason: 'SMTP auth error', canRetry: true });
    expect(byId(superseded)).toMatchObject({ status: 'cancelled', canRetry: false, reason: 'Replaced by a newer email of the same kind' });
    expect(byId(expired).canRetry).toBe(false);
    expect(res.body.failed).toBe(2);

    expect((await t.sa.post(`/api/email-outbox/${superseded}/retry`)).status).toBe(409);
    expect((await t.sa.post(`/api/email-outbox/${expired}/retry`)).body.error.message).toContain('expired');
    const retry = await t.sa.post(`/api/email-outbox/${fresh}/retry`);
    expect(retry.status).toBe(200);
    expect(retry.body.delivery).toBe('sent');
    expect(t.ctx.db.prepare(`SELECT status, attempts FROM email_outbox WHERE id = ?`).get(fresh)).toEqual({ status: 'sent', attempts: 0 });
    expect(JSON.parse(audits(t.ctx, 'email.retry_requested')[0].details!)).toEqual({ to: 'ma***@yahoo.com', delivery: 'sent' });
    expect((await t.sa.post(`/api/email-outbox/${fresh}/retry`)).status).toBe(409); // already sent
    expect((await t.sa.post('/api/email-outbox/99999/retry')).status).toBe(404);
  });

  it('rejects cross-origin writes (CSRF guard)', async () => {
    expect((await t.sa.put('/api/system/smtp').set('Origin', 'https://evil.example').send(settings())).status).toBe(403);
    expect((await t.sa.post('/api/system/smtp/test').set('Origin', 'https://evil.example').send({ mode: 'email' })).status).toBe(403);
    expect(t.smtp.sent).toHaveLength(0);
  });

  it('403 for admin and healthworker, 401 signed out', async () => {
    for (const agent of [t.admin, t.hw]) {
      expect((await agent.get('/api/system/smtp')).status).toBe(403);
      expect((await agent.put('/api/system/smtp').send(settings())).status).toBe(403);
      expect((await agent.post('/api/system/smtp/test').send({ mode: 'email' })).status).toBe(403);
      expect((await agent.get('/api/email-outbox')).status).toBe(403);
      expect((await agent.post('/api/email-outbox/1/retry')).status).toBe(403);
    }
    expect((await request(t.ctx.app).get('/api/system/smtp')).status).toBe(401);
    expect(t.smtp.sent).toHaveLength(0);
  });

  it('masks addresses', () => {
    expect(maskEmail('p0123@gmail.com')).toBe('p0***@gmail.com');
    expect(maskEmail('a@x.org')).toBe('a***@x.org');
    expect(maskEmail('not-an-address')).toBe('***');
  });
});
