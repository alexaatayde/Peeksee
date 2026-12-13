-- 029_appointment_no_show.sql — the 'no_show' appointment status (P7, decision D3).
--
-- SQLite cannot change a CHECK constraint in place, so appointments is
-- rebuilt with the same columns, defaults and foreign keys; only the status
-- list gains 'no_show'. Every row is copied with its id and timestamps, the
-- id counter is kept, and the three indexes are recreated exactly as in 014
-- (including the partial UNIQUE index that prevents double booking: a
-- No-Show holds no slot, like Completed / Declined / Cancelled).
--
-- screenings.appointment_id references appointments (id) by name. The
-- migration runner (db/index.ts migrate) turns foreign-key enforcement off
-- for the rebuild, runs this file in one transaction, and runs
-- PRAGMA foreign_key_check afterwards; the ids are unchanged, so every
-- screening keeps its appointment. No triggers or views use this table.

CREATE TABLE appointments_new (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id   INTEGER NOT NULL REFERENCES patients (id),
  scheduled_at TEXT NOT NULL,          -- ISO 8601 UTC (Date.toISOString)
  ends_at      TEXT,                   -- ISO 8601 UTC
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'confirmed', 'completed', 'declined', 'cancelled', 'no_show')),
  notes        TEXT,
  created_by   INTEGER REFERENCES users (id),
  handled_by   INTEGER REFERENCES users (id),  -- staff member who last confirmed/declined/completed/marked no-show
  client_uuid  TEXT UNIQUE,                    -- idempotency key: a resent booking returns the first one
  sync_state   TEXT NOT NULL DEFAULT 'local',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO appointments_new
  (id, patient_id, scheduled_at, ends_at, status, notes, created_by, handled_by, client_uuid, sync_state, created_at, updated_at)
SELECT id, patient_id, scheduled_at, ends_at, status, notes, created_by, handled_by, client_uuid, sync_state, created_at, updated_at
  FROM appointments;

-- Keep the id counter: ids of rows removed earlier are never handed out again.
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'appointments_new', seq FROM sqlite_sequence
   WHERE name = 'appointments' AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'appointments_new');
UPDATE sqlite_sequence
   SET seq = max(seq, coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'appointments'), 0))
 WHERE name = 'appointments_new';

DROP TABLE appointments;
ALTER TABLE appointments_new RENAME TO appointments;

CREATE INDEX idx_appointments_patient ON appointments (patient_id);
CREATE INDEX idx_appointments_scheduled ON appointments (scheduled_at);
CREATE UNIQUE INDEX idx_appointments_active_slot ON appointments (scheduled_at)
  WHERE status IN ('pending', 'confirmed');
