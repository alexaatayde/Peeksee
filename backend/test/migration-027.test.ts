import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, openKeyed, SQLCIPHER_4 } from '../src/db/index.js';
import { createAuditService } from '../src/services/auditService.js';
import { createEmailService, outboxBlocker, requeueUndelivered, type OutboxRow } from '../src/services/emailService.js';
import { makeTestConfig } from './helpers.js';
import type { Transporter } from 'nodemailer';

/**
 * Migration 027 (P5): email_outbox gains purpose / token_hash / expires_at and
 * the 'expired' / 'cancelled' statuses. Run against an ENCRYPTED file database
 * at schema 026 holding synthetic queued, sent and failed mail of every kind.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, '../migrations');
const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
const LIVE = 'live-verification-token-aaaaaaaaaaaaaaaaaaaa';
const USED = 'used-reset-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CHANGE = 'live-change-token-ccccccccccccccccccccccccccc';

let configs: ReturnType<typeof makeTestConfig>[] = [];
afterEach(() => {
  for (const c of configs) fs.rmSync(path.dirname(c.DB_PATH), { recursive: true, force: true });
  configs = [];
});

/** An encrypted database at schema 026 (recorded in schema_migrations, as on a unit). */
function encryptedPre027() {
  const config = makeTestConfig();
  configs.push(config);
  fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });
  const db = openKeyed(config.DB_PATH, config.DB_KEY, false, SQLCIPHER_4)!;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.pragma('foreign_keys = OFF');
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    if (file >= '027') break;
    db.exec(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
    db.prepare(`INSERT INTO schema_migrations (name) VALUES (?)`).run(file);
  }
  db.pragma('foreign_keys = ON');
  const user = db.prepare(`INSERT INTO users (email, password_hash, full_name, role, status, email_verified, pending_email) VALUES (?, 'h', ?, 'patient', 'active', ?, ?)`);
  user.run('unverified@x', 'Unverified', 0, null); // 1
  user.run('verified@x', 'Verified', 1, 'new@x'); // 2
  const future = new Date(Date.now() + 3600_000).toISOString();
  const token = db.prepare(`INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at, used_at) VALUES (?, ?, ?, ?, ?)`);
  token.run(1, 'email_verification', sha(LIVE), future, null);
  token.run(2, 'password_reset', sha(USED), future, '2026-12-01 00:00:00');
  token.run(2, 'email_change', sha(CHANGE), future, null);
  const mail = db.prepare(`INSERT INTO email_outbox (user_id, "to", subject, body, status, attempts, last_error, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  mail.run(1, 'unverified@x', 'Verify your PeekSee account', `http://u/verify-email?token=${LIVE}`, 'pending', 2, 'stage=auth', null); // 1
  mail.run(2, 'verified@x', 'Reset your PeekSee password', `http://u/reset-password#token=${USED}`, 'pending', 0, null, null); // 2
  mail.run(2, 'new@x', 'Confirm your new PeekSee email address', `http://u/confirm-email#token=${CHANGE}`, 'pending', 0, null, null); // 3
  mail.run(2, 'verified@x', 'Your PeekSee email address was changed', 'notice', 'sent', 0, null, '2026-12-01 00:00:00'); // 4
  mail.run(null, 'sa@x', 'PeekSee test email', 'test', 'failed', 10, 'stage=auth', null); // 5
  mail.run(1, 'unverified@x', 'Verify your PeekSee account', 'token=OLD', 'failed', 0, 'superseded: a newer verification email replaced this one', null); // 6
  mail.run(1, 'unverified@x', 'Verify your PeekSee account', 'token=OLDER', 'failed', 0, 'expired: the verification link expired before the email could be sent', null); // 7
  mail.run(1, 'unverified@x', 'Something we never sent', 'http://u/?token=zzzzzzzzzzzzzzzzzzzzzzzzzz', 'pending', 0, null, null); // 8
  db.prepare(`DELETE FROM email_outbox WHERE id = 8`).run();
  mail.run(1, 'unverified@x', 'Something we never sent', 'http://u/?token=zzzzzzzzzzzzzzzzzzzzzzzzzz', 'pending', 0, null, null); // 9 (8 was removed)
  db.close();
  return config;
}

const outbox = (db: Database.Database) =>
  db.prepare(`SELECT * FROM email_outbox ORDER BY id`).all() as (OutboxRow & { sent_at: string | null })[];

describe('migration 027 — email outbox purpose', () => {
  it('keeps every row and its meaning, classifies by the fixed subjects, and fails conservatively otherwise', () => {
    const config = encryptedPre027();
    const db = openDatabase(config);
    const rows = outbox(db);
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 9]);
    expect(rows.map((r) => [r.id, r.purpose, r.status])).toEqual([
      [1, 'email_verification', 'pending'],
      [2, 'password_reset', 'pending'],
      [3, 'email_change', 'pending'],
      [4, 'email_change_notice', 'sent'],
      [5, 'smtp_test', 'failed'],
      [6, 'email_verification', 'cancelled'], // superseded: never sent
      [7, 'email_verification', 'expired'], // dropped as expired: never sent
      [9, 'unclassified', 'cancelled'], // unknown purpose: not sent on a guess
    ]);
    // Bodies, recipients, attempts, errors and sent times are untouched.
    expect(rows[0]).toMatchObject({ body: `http://u/verify-email?token=${LIVE}`, attempts: 2, last_error: 'stage=auth', token_hash: null, expires_at: null });
    expect(rows[3].sent_at).toBe('2026-12-01 00:00:00');
    expect(rows[7].last_error).toMatch(/^unclassified:/);
    // The id counter survives the rebuild: removed id 8 (and 9) are never reused.
    const next = Number(db.prepare(`INSERT INTO email_outbox ("to", subject, body, purpose) VALUES ('a@x', 's', 'b', 'smtp_test')`).run().lastInsertRowid);
    expect(next).toBe(10);
    db.close();
  });

  it('constrains the new columns', () => {
    const db = openDatabase(encryptedPre027());
    const insert = (purpose: string, status = 'pending', tokenHash: string | null = null) =>
      db.prepare(`INSERT INTO email_outbox ("to", subject, body, purpose, status, token_hash) VALUES ('a@x', 's', 'b', ?, ?, ?)`).run(purpose, status, tokenHash);
    expect(() => insert('screening_result')).toThrow(/CHECK/);
    expect(() => insert('smtp_test', 'delivered')).toThrow(/CHECK/);
    expect(() => insert('email_verification', 'pending', 'not-a-hash')).toThrow(/CHECK/);
    expect(() => insert('smtp_test', 'pending', sha('x'))).toThrow(/CHECK/); // no token on non-link mail
    expect(() => insert('password_reset', 'expired', sha('x'))).not.toThrow();
    expect(() => db.prepare(`UPDATE email_outbox SET attempts = -1 WHERE id = 1`).run()).toThrow(/CHECK/);
    db.close();
  });

  it('is applied exactly once, and the file stays encrypted', () => {
    const config = encryptedPre027();
    openDatabase(config).close();
    const db = openDatabase(config); // second start: nothing re-applied, nothing lost
    expect(db.prepare(`SELECT count(*) AS n FROM schema_migrations WHERE name = '027_email_outbox_purpose.sql'`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT count(*) AS n FROM email_outbox`).get()).toEqual({ n: 8 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
    expect(fs.readFileSync(config.DB_PATH).subarray(0, 15).toString('latin1')).not.toBe('SQLite format 3');
    expect(openKeyed(config.DB_PATH, 'wrong-key', true, SQLCIPHER_4)).toBeNull();
    expect(() => new Database(config.DB_PATH, { readonly: true }).prepare('SELECT count(*) FROM email_outbox').get()).toThrow();
  });

  it('pre-027 queued mail is matched to its token: live links still go out, used ones never do', async () => {
    const config = { ...encryptedPre027(), SMTP_HOST: 'smtp.test', SMTP_PORT: 587, SMTP_USER: 'u', SMTP_PASS: 'p', SMTP_FROM: 'PeekSee <a@b.c>' };
    const db = openDatabase(config);
    const sendMail = vi.fn((m: { to: string }) => Promise.resolve({ accepted: [m.to], rejected: [], response: '250 OK' }));
    const email = createEmailService(db, config, createAuditService(db), () => undefined, {
      transport: { sendMail, verify: vi.fn() } as unknown as Transporter,
    });
    expect(requeueUndelivered(db)).toBeGreaterThan(0);
    await email.flushDue();
    const rows = outbox(db);
    const byId = (id: number) => rows.find((r) => r.id === id)!;
    expect(byId(1)).toMatchObject({ status: 'sent', token_hash: sha(LIVE) }); // live verification link
    expect(byId(1).expires_at).not.toBeNull();
    expect(byId(2)).toMatchObject({ status: 'cancelled', last_error: expect.stringMatching(/^revoked:/) }); // its reset token was used
    expect(byId(3)).toMatchObject({ status: 'sent', token_hash: sha(CHANGE) });
    expect(byId(9).status).toBe('cancelled');
    expect(sendMail.mock.calls.map(([m]) => (m as { to: string }).to).sort()).toEqual(['new@x', 'unverified@x']);
    // Superseded, expired and unclassified rows are never re-armed.
    expect(requeueUndelivered(db)).toBe(0);
    expect(outboxBlocker(db, byId(5))).toBeNull(); // the failed test email may still be retried by hand
    db.close();
  });
});
