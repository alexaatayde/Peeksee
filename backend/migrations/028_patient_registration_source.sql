-- 028_patient_registration_source.sql — walk-in registration and account invitations (P6).
--
-- patients.registration_source: how the record came to exist.
--   'walk_in' = registered by clinic staff (online or by offline sync);
--               patients.created_by is the registering staff account.
--   'online'  = the patient's own sign-up from the Patient Portal.
--   'unknown' = not recorded (no code path writes it; rows inserted directly).
-- Existing rows are classified by created_by, which only staff registration
-- has ever set (self-registration inserts without it).
--
-- email_tokens gains the lifecycle a staff-issued invitation needs, using the
-- existing token table rather than a new one:
--   issued_by  = the staff account that issued the token (NULL for tokens a
--                user requested for themselves);
--   revoked_at = staff withdrew it, or a newer invitation / activation
--                replaced it. A revoked token is never valid again.
-- Tokens stay hashed (SHA-256); no plaintext token is stored.
--
-- No patient, appointment, screening, consent or audit row changes beyond
-- the new column's value, and the record version (migration 022) is left
-- alone: the backfill must not look like an edit to offline devices.

ALTER TABLE patients ADD COLUMN registration_source TEXT NOT NULL DEFAULT 'unknown'
  CHECK (registration_source IN ('walk_in', 'online', 'unknown'));

DROP TRIGGER patients_bump_version;
UPDATE patients SET registration_source = CASE WHEN created_by IS NULL THEN 'online' ELSE 'walk_in' END;
CREATE TRIGGER patients_bump_version
AFTER UPDATE ON patients
WHEN NEW.version = OLD.version
BEGIN
  UPDATE patients SET version = OLD.version + 1 WHERE id = NEW.id;
END;

ALTER TABLE email_tokens ADD COLUMN issued_by INTEGER REFERENCES users (id);
ALTER TABLE email_tokens ADD COLUMN revoked_at TEXT;
CREATE INDEX idx_email_tokens_user_purpose ON email_tokens (user_id, purpose);
