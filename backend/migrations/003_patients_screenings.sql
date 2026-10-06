-- 003_patients_screenings.sql — patients, screenings, screening_images.
-- Adds the FK users.patient_id -> patients(id) that was deferred from 001_init.sql
-- (SQLite cannot ALTER ADD CONSTRAINT, so users is rebuilt).

CREATE TABLE patients (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_code TEXT UNIQUE,                -- 'P001' — issued by Admin at verification; NULL while pending
  user_id      INTEGER UNIQUE REFERENCES users (id),  -- login account for self-registered patients
  full_name    TEXT NOT NULL,
  dob          TEXT NOT NULL,
  gender       TEXT NOT NULL CHECK (gender IN ('male', 'female', 'other', 'unspecified')),
  phone        TEXT,
  email        TEXT,
  address      TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'verified', 'active', 'archived')),
  verified_by  INTEGER REFERENCES users (id),
  verified_at  TEXT,
  created_by   INTEGER REFERENCES users (id),
  updated_by   INTEGER REFERENCES users (id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at   TEXT,                       -- soft delete
  client_uuid  TEXT UNIQUE                 -- offline idempotency (Phase 6)
);

CREATE INDEX idx_patients_status ON patients (status) WHERE deleted_at IS NULL;
CREATE INDEX idx_patients_code   ON patients (patient_code);
CREATE INDEX idx_patients_name   ON patients (full_name COLLATE NOCASE);
CREATE INDEX idx_patients_deleted ON patients (deleted_at);

CREATE TABLE screenings (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_code  TEXT UNIQUE,             -- 'P001_20261005_1030-1130' (Phase 2: generated at completion)
  patient_id      INTEGER NOT NULL REFERENCES patients (id),
  operator_id     INTEGER NOT NULL REFERENCES users (id),
  laterality      TEXT NOT NULL DEFAULT 'unspecified'
                    CHECK (laterality IN ('od', 'os', 'unspecified')),
  status          TEXT NOT NULL DEFAULT 'in_progress'
                    CHECK (status IN ('in_progress', 'captured', 'analyzed',
                                      'pending_review', 'completed', 'cancelled')),
  classification  TEXT CHECK (classification IN ('normal', 'referral', 'inconclusive')),
  confidence      REAL,
  findings_json   TEXT,                    -- per-eye structured findings (Phase 2+ inference)
  remarks         TEXT,
  report_pdf_path TEXT,
  reviewed_by     INTEGER REFERENCES users (id),
  reviewed_at     TEXT,
  timings         TEXT NOT NULL DEFAULT '{}',  -- JSON stage ms (policy)
  created_by      INTEGER REFERENCES users (id),
  updated_by      INTEGER REFERENCES users (id),
  started_at      TEXT,
  completed_at    TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  client_uuid     TEXT UNIQUE
);

CREATE INDEX idx_screenings_patient ON screenings (patient_id);
CREATE INDEX idx_screenings_status  ON screenings (status);
CREATE INDEX idx_screenings_created ON screenings (created_at);

CREATE TABLE screening_images (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_id INTEGER NOT NULL REFERENCES screenings (id),
  eye          TEXT NOT NULL CHECK (eye IN ('od', 'os')),
  image_path   TEXT NOT NULL,
  captured_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_screening_images_screening ON screening_images (screening_id);

-- Rebuild users with the FK that was deferred in 001_init.sql.
CREATE TABLE users_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  phone         TEXT,
  role          TEXT NOT NULL REFERENCES roles (code),
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'active', 'disabled')),
  facility_id   INTEGER REFERENCES facilities (id),
  patient_id    INTEGER REFERENCES patients (id),
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO users_new (id, email, password_hash, full_name, phone, role, status, facility_id, last_login_at, created_at, updated_at)
  SELECT id, email, password_hash, full_name, phone, role, status, facility_id, last_login_at, created_at, updated_at
  FROM users;

DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
