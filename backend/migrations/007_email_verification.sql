-- 007_email_verification.sql — real email verification via SMTP (replaces 006's
-- mock-or-smtp design). No mock mode: every verification email goes through a
-- real SMTP relay with nodemailer, via the outbox + retry worker.
--
-- A patient may sign in only when BOTH checks pass:
--   1. email_verified = 1 (link in the verification email, or an Admin
--      override for offline units), and
--   2. the existing Admin verification (patient.status = 'active' — the
--      Admin issued the Patient ID).

ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0; -- 0 = unverified

-- Backfill: every existing account keeps signing in (patients included —
-- these accounts predate the email flow and were not gated on it).
UPDATE users SET email_verified = 1;

-- email_tokens: one-time tokens stored SHA-256 hashed; the raw token only
-- ever appears inside the email. purpose allows future token kinds
-- (e.g. password resets) without new tables.
DROP TABLE email_verification_tokens;
CREATE TABLE email_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users (id),
  purpose    TEXT NOT NULL DEFAULT 'email_verification',
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_email_tokens_user ON email_tokens (user_id);

-- email_outbox: every verification mail is written here first. Rows stay
-- 'pending' until the SMTP send succeeds (the worker retries with backoff
-- while the unit is offline); a row only becomes 'failed' after repeated
-- failed attempts. The raw verification link lives in the body — this table
-- is never exposed through any endpoint.
DROP TABLE email_outbox;
CREATE TABLE email_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER REFERENCES users (id),
  "to"       TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  sent_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_email_outbox_pending ON email_outbox (status, attempts);
