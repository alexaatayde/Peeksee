-- 015_password_reset.sql — SuperAdmin password reset (Users → Reset password).
-- A reset stores an argon2id hash of a one-time temporary password in
-- password_hash and sets temp_password_expires_at (24 h). The temporary
-- password stops working when it expires or after its first successful
-- sign-in (the column is cleared then). must_change_password = 1 makes the
-- next sign-in go straight to "set a new password"; the server refuses
-- every other operator API call until the user does.
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0
  CHECK (must_change_password IN (0, 1));
ALTER TABLE users ADD COLUMN temp_password_expires_at TEXT;  -- ISO 8601 UTC; NULL = no temp password
