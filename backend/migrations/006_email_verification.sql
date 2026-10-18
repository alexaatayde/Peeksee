-- 006_email_verification.sql — patient email verification.
-- The Email Address field is the account-verification channel for patients:
-- registration sends a verification link (token stored hashed, single-use,
-- expiring); the account cannot sign in until it is verified.

ALTER TABLE users ADD COLUMN email_verified_at TEXT;  -- NULL = unverified

CREATE TABLE email_verification_tokens (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users (id),
  token_hash TEXT NOT NULL UNIQUE,          -- SHA-256; the raw token only ever appears in the email
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_email_tokens_user ON email_verification_tokens (user_id);

-- Mock email provider mailbox: EMAIL_MODE=mock stores the "sent" messages
-- here so tests and development can complete the verification flow. The
-- smtp provider sends real mail and never touches this table.
CREATE TABLE email_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient  TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
