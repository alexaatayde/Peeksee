import { createHash, randomInt } from 'node:crypto';
import type Database from 'better-sqlite3-multiple-ciphers';
import { ApiError } from '../lib/ApiError.js';
import type { AuditService } from './auditService.js';

/**
 * Short account-link codes (migration 012). The patient's portal shows the
 * code (or a QR of it); staff type/scan it on the Pi after checking ID.
 *  - 8 characters, Crockford base32 (no I, L, O, U), shown as XXXX-XXXX:
 *    ~40 bits, so guessing is impractical within the lifetime + rate limit;
 *  - single-use, LINK_CODE_TTL_MINUTES lifetime, one live code per account;
 *  - stored as a SHA-256 hash only; the code itself is never logged.
 */

export const LINK_CODE_TTL_MINUTES = 15;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const INVALID = 'This code is not valid. Check it with the patient, or ask them to open a new code in the portal.';
const EXPIRED = 'This code has expired (codes last 15 minutes). Ask the patient to open a new code in the portal.';
const USED = 'This code has already been used. Ask the patient to open a new code in the portal.';

/** Upper-case, drop spaces/dashes, map look-alikes (Crockford: I/L→1, O→0). */
export function normalizeLinkCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}

const hash = (normalized: string) => createHash('sha256').update(normalized).digest('hex');

export function issueLinkCode(db: Database.Database, audit: AuditService, userId: number): { code: string; expiresAt: string } {
  let raw = '';
  for (let i = 0; i < 8; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
  const expiresAt = new Date(Date.now() + LINK_CODE_TTL_MINUTES * 60_000).toISOString();
  db.transaction(() => {
    db.prepare(`DELETE FROM link_codes WHERE user_id = ?`).run(userId); // one live code per account
    db.prepare(`INSERT INTO link_codes (user_id, code_hash, expires_at) VALUES (?, ?, ?)`).run(userId, hash(raw), expiresAt);
  })();
  audit.log({ actorId: userId, action: 'patient.link_code_issued', entityType: 'user', entityId: userId, details: { expiresAt } });
  return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
}

/** Wrong-code attempts per staff member (in memory; resets on restart). */
const FAILED_WINDOW_MS = 15 * 60_000;
const MAX_FAILED = 10;
const failures = new Map<number, number[]>();

function assertNotThrottled(staffId: number): void {
  const recent = (failures.get(staffId) ?? []).filter((t) => Date.now() - t < FAILED_WINDOW_MS);
  failures.set(staffId, recent);
  if (recent.length >= MAX_FAILED) {
    throw new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong codes. Wait a few minutes and try again.');
  }
}

/** Staff side: returns the account (user id) the code belongs to and uses it up. */
export function redeemLinkCode(db: Database.Database, code: string, staffId: number): number {
  assertNotThrottled(staffId);
  const normalized = normalizeLinkCode(code);
  const row =
    /^[0-9A-Z]{8}$/.test(normalized)
      ? (db.prepare(`SELECT id, user_id, expires_at, used_at FROM link_codes WHERE code_hash = ?`).get(hash(normalized)) as
          | { id: number; user_id: number; expires_at: string; used_at: string | null }
          | undefined)
      : undefined;
  // Each refusal counts toward the per-staff limit. Expired/used are told
  // apart so staff know to ask for a new code (a replaced code no longer
  // exists, so it reads as invalid).
  if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) {
    failures.get(staffId)!.push(Date.now());
    if (!row) throw new ApiError(400, 'LINK_CODE_INVALID', INVALID);
    if (row.used_at) throw new ApiError(400, 'LINK_CODE_USED', USED);
    throw new ApiError(400, 'LINK_CODE_EXPIRED', EXPIRED);
  }
  db.prepare(`UPDATE link_codes SET used_at = datetime('now') WHERE id = ?`).run(row.id);
  return row.user_id;
}

/** Test hook: clear the in-memory attempt counters. */
export function resetLinkCodeThrottle(): void {
  failures.clear();
}
