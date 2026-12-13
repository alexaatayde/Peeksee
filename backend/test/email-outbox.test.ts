import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Transporter } from 'nodemailer';
import { openDatabase } from '../src/db/index.js';
import { createAuditService } from '../src/services/auditService.js';
import { createEmailService, EXPIRED_ERROR, OFFLINE_PREFIX, OFFLINE_RETRY_MS } from '../src/services/emailService.js';
import { makeTestConfig } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';

/** Outbox behaviour on an offline Pi: queue, wait for the network, send. */

const SMTP = { SMTP_HOST: 'smtp.test', SMTP_PORT: 587, SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_FROM: 'PeekSee <a@b.c>' };
/** Transport behaviour is purpose-independent: a notice (no link token) keeps these tests about SMTP. */
const MAIL = { to: 'pt@test.local', subject: 'Notice', text: 'no link', purpose: 'email_change_notice' as const };

let db: ReturnType<typeof openDatabase>;
let config: ReturnType<typeof makeTestConfig>;
let userId: number;

beforeEach(() => {
  config = { ...makeTestConfig(), ...SMTP };
  db = openDatabase(config);
  userId = Number(
    db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status) VALUES ('pt@test.local', 'h', 'P', 'patient', 'active')`).run()
      .lastInsertRowid,
  );
});
afterEach(() => {
  db.close();
  fs.rmSync(path.dirname(config.DB_PATH), { recursive: true, force: true });
});

const offlineError = () => Object.assign(new Error('getaddrinfo EAI_AGAIN smtp.test'), { code: 'EDNS' });
const accepted = () => Promise.resolve({ accepted: [MAIL.to], rejected: [], response: '250 OK' });
const row = (id: number) =>
  db.prepare(`SELECT status, attempts, last_error FROM email_outbox WHERE id = ?`).get(id) as {
    status: string;
    attempts: number;
    last_error: string | null;
  };
/** Pretend the row was last tried long enough ago to be due again. */
const makeDue = (id: number) =>
  db.prepare(`UPDATE email_outbox SET updated_at = datetime('now', ?) WHERE id = ?`).run(`-${OFFLINE_RETRY_MS / 1000 + 5} seconds`, id);

function service(sendMail: ReturnType<typeof vi.fn>) {
  return createEmailService(db, config, createAuditService(db), () => undefined, {
    transport: { sendMail, verify: vi.fn() } as unknown as Transporter,
  });
}

describe('email outbox — offline-first', () => {
  it('no network: stays queued without using attempts, then sends when the network returns', async () => {
    const sendMail = vi.fn().mockRejectedValue(offlineError());
    const email = service(sendMail);

    const first = await email.send(MAIL, userId);
    expect(first.delivery).toBe('queued');
    expect(row(first.outboxId)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(row(first.outboxId).last_error?.startsWith(OFFLINE_PREFIX)).toBe(true);

    // Many offline retries later: still pending, still no attempts used
    // (the old behaviour gave up after 10 and never sent).
    for (let i = 0; i < 15; i++) {
      makeDue(first.outboxId);
      await email.flushDue();
    }
    expect(row(first.outboxId)).toMatchObject({ status: 'pending', attempts: 0 });
    // Audited once per outage, not on every retry.
    const offlineAudits = db.prepare(`SELECT count(*) AS n FROM audit_logs WHERE action = 'email.queued_offline'`).get();
    expect(offlineAudits).toEqual({ n: 1 });

    // Back online.
    sendMail.mockImplementation(accepted);
    makeDue(first.outboxId);
    expect(await email.flushDue()).toBe(1);
    expect(row(first.outboxId)).toMatchObject({ status: 'sent', last_error: null });
  });

  it('is not retried before OFFLINE_RETRY_MS has passed', async () => {
    const sendMail = vi.fn().mockRejectedValue(offlineError());
    const email = service(sendMail);
    await email.send(MAIL, userId);
    sendMail.mockClear();
    await email.flushDue();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('stops the tick at the first offline failure instead of trying every queued email', async () => {
    const sendMail = vi.fn().mockRejectedValue(offlineError());
    const email = service(sendMail);
    const a = await email.send(MAIL, userId);
    const b = await email.send(MAIL, userId);
    makeDue(a.outboxId);
    makeDue(b.outboxId);
    sendMail.mockClear();
    await email.flushDue();
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('a real SMTP error (e.g. bad credentials) still counts attempts', async () => {
    const sendMail = vi.fn().mockRejectedValue(Object.assign(new Error('535 auth failed'), { code: 'EAUTH', responseCode: 535 }));
    const email = service(sendMail);
    const res = await email.send(MAIL, userId);
    expect(row(res.outboxId)).toMatchObject({ status: 'pending', attempts: 1 });
    expect(row(res.outboxId).last_error?.startsWith(OFFLINE_PREFIX)).toBe(false);
  });

  it('drops a queued verification email whose link expired while offline', async () => {
    const sendMail = vi.fn().mockRejectedValue(offlineError());
    const email = service(sendMail);
    const hash = createHash('sha256').update('offline-verification-token-xxxxxxxx').digest('hex');
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    db.prepare(`UPDATE users SET email_verified = 0 WHERE id = ?`).run(userId);
    db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at) VALUES (?, 'email_verification', ?, ?)`).run(userId, hash, expiresAt);
    const res = await email.send({ ...MAIL, subject: 'Verify', purpose: 'email_verification', token: { hash, expiresAt } }, userId);
    // The link's own expiry passes while the unit is offline.
    const past = new Date(Date.now() - 1000).toISOString();
    db.prepare(`UPDATE email_tokens SET expires_at = ?`).run(past);
    db.prepare(`UPDATE email_outbox SET expires_at = ? WHERE id = ?`).run(past, res.outboxId);
    makeDue(res.outboxId);
    sendMail.mockReset().mockImplementation(accepted);
    await email.flushDue();
    expect(sendMail).not.toHaveBeenCalled();
    expect(row(res.outboxId)).toMatchObject({ status: 'expired', last_error: EXPIRED_ERROR });
  });

  it('with no SMTP configured, emails are queued (unavailable) and nothing is attempted', async () => {
    const bare = { ...config, SMTP_HOST: undefined, SMTP_PORT: undefined, SMTP_USER: undefined, SMTP_PASS: undefined, SMTP_FROM: undefined };
    const email = createEmailService(db, bare, createAuditService(db), () => undefined);
    expect(email.configured).toBe(false);
    const res = await email.send(MAIL, userId);
    expect(res.delivery).toBe('unavailable');
    expect(row(res.outboxId).status).toBe('pending');
    expect(await email.flushDue()).toBe(0);
  });
});
