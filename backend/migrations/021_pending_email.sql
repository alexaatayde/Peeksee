-- 021_pending_email.sql — patient email change waits for verification (audit M1).
--
-- A requested new address is kept here until its owner opens the emailed
-- link; until then users.email (the verified address) stays the sign-in and
-- password-recovery address. Uniqueness is enforced when the change is
-- confirmed, by the existing UNIQUE index on users.email. No data changes.

ALTER TABLE users ADD COLUMN pending_email TEXT;
