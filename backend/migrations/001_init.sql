-- 001_init.sql — roles, users, facilities, audit_logs, system_settings
-- Runs inside the SQLCipher-encrypted database (key applied before migrations).

CREATE TABLE roles (
  code  TEXT PRIMARY KEY,
  label TEXT NOT NULL
);

INSERT INTO roles (code, label) VALUES
  ('superadmin',   'Super Admin'),
  ('admin',        'Administrator'),
  ('healthworker', 'Health Worker'),
  ('patient',      'Patient');

CREATE TABLE facilities (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  code    TEXT NOT NULL UNIQUE,           -- e.g. 'RHU-BATANGAS-02'
  name    TEXT NOT NULL,
  type    TEXT NOT NULL CHECK (type IN ('rhu', 'bhs')),
  address TEXT
);

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,            -- argon2id
  full_name     TEXT NOT NULL,
  phone         TEXT,
  role          TEXT NOT NULL REFERENCES roles (code),
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'active', 'disabled')),
  facility_id   INTEGER REFERENCES facilities (id),
  -- Linked patient clinical record. Column exists now; FK is added in the
  -- Phase 2 migration that creates the patients table.
  patient_id    INTEGER,
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE audit_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER REFERENCES users (id),
  action      TEXT NOT NULL,              -- e.g. 'auth.login', 'camera.capture'
  entity_type TEXT,
  entity_id   INTEGER,
  details     TEXT,                       -- JSON; no PHI beyond identifiers shown in the UI
  client_uuid TEXT UNIQUE,                -- offline idempotency (Phase 6)
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Append-only enforcement: no UPDATE/DELETE on audit rows, ever.
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only');
END;

CREATE TRIGGER audit_logs_no_delete BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'audit_logs is append-only');
END;

CREATE TABLE system_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
