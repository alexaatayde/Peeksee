-- 002_patient_registrations.sql — demographics captured at patient self-registration.
-- Patient accounts land in `users` (status='pending'). The registration payload is kept
-- here until Phase 2/P4 verification promotes it into the patients clinical table.

CREATE TABLE patient_registrations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL UNIQUE REFERENCES users (id),
  dob        TEXT NOT NULL,
  gender     TEXT NOT NULL CHECK (gender IN ('male', 'female', 'other', 'unspecified')),
  address    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
