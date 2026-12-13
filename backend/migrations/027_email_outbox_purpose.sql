-- 027_email_outbox_purpose.sql — every outbox email says what it is for (P5).
--
-- Until now the outbox worker treated every email tied to an account as a
-- verification email: it expired password-reset and email-change mail on the
-- verification TTL, and a new verification link cancelled the user's other,
-- unrelated mail. Each row now carries:
--   purpose     what the email is for (CHECKed list; validated in code too);
--   token_hash  SHA-256 of the one-time token its link carries (the same
--               value email_tokens stores; never the raw token). The worker
--               sends an actionable email only while that token is still
--               live: present, unused, unexpired. A used, replaced or
--               cancelled token stops the email.
--   expires_at  when the email stops being worth sending (ISO 8601 UTC):
--               the token's own expiry for actionable mail.
-- Statuses gain 'expired' (never sent: its link or time ran out) and
-- 'cancelled' (never sent: replaced, revoked or unclassifiable).
--
-- Existing rows are kept. Their purpose is taken from the fixed subjects
-- PeekSee has always used; their token is matched later, from the link in
-- the body, by the email service (SQL cannot hash). A row whose purpose
-- cannot be recognised becomes 'unclassified' and, if it was still waiting,
-- 'cancelled': it is never sent on a guessed workflow.

CREATE TABLE email_outbox_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER REFERENCES users (id),
  "to"       TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  purpose    TEXT NOT NULL DEFAULT 'unclassified'
               CHECK (purpose IN ('email_verification', 'email_change', 'email_change_notice', 'password_reset',
                                  'patient_invitation', 'smtp_test', 'unclassified')),
  token_hash TEXT CHECK (token_hash IS NULL OR (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*')),
  expires_at TEXT,
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'expired', 'cancelled')),
  attempts   INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  sent_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Only PeekSee's own non-link mail may be pending without a token; the
  -- service enforces the rest (actionable mail always records its token).
  CHECK (purpose NOT IN ('smtp_test', 'email_change_notice') OR token_hash IS NULL)
);

INSERT INTO email_outbox_new (id, user_id, "to", subject, body, purpose, status, attempts, last_error, sent_at, created_at, updated_at)
SELECT
  id, user_id, "to", subject, body,
  CASE subject
    WHEN 'Verify your PeekSee account' THEN 'email_verification'
    WHEN 'Reset your PeekSee password' THEN 'password_reset'
    WHEN 'Confirm your new PeekSee email address' THEN 'email_change'
    WHEN 'Your PeekSee email address was changed' THEN 'email_change_notice'
    WHEN 'PeekSee test email' THEN 'smtp_test'
    ELSE 'unclassified'
  END,
  CASE
    WHEN status = 'failed' AND last_error = 'superseded: a newer verification email replaced this one' THEN 'cancelled'
    WHEN status = 'failed' AND last_error = 'expired: the verification link expired before the email could be sent' THEN 'expired'
    WHEN status = 'pending' AND subject NOT IN (
      'Verify your PeekSee account', 'Reset your PeekSee password', 'Confirm your new PeekSee email address',
      'Your PeekSee email address was changed', 'PeekSee test email'
    ) THEN 'cancelled'
    ELSE status
  END,
  attempts,
  CASE
    WHEN status = 'pending' AND subject NOT IN (
      'Verify your PeekSee account', 'Reset your PeekSee password', 'Confirm your new PeekSee email address',
      'Your PeekSee email address was changed', 'PeekSee test email'
    ) THEN 'unclassified: purpose could not be determined during the 027 upgrade; not sent'
    ELSE last_error
  END,
  sent_at, created_at, updated_at
FROM email_outbox;

-- Keep the id counter: ids of rows removed earlier are never handed out again.
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'email_outbox_new', seq FROM sqlite_sequence
   WHERE name = 'email_outbox' AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'email_outbox_new');
UPDATE sqlite_sequence
   SET seq = max(seq, coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'email_outbox'), 0))
 WHERE name = 'email_outbox_new';

DROP TABLE email_outbox;
ALTER TABLE email_outbox_new RENAME TO email_outbox;

CREATE INDEX idx_email_outbox_pending ON email_outbox (status, attempts);
CREATE INDEX idx_email_outbox_user_purpose ON email_outbox (user_id, purpose, status);
