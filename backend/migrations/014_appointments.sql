-- 014_appointments.sql — appointment bookings (docs/architecture.md §3).
-- Patients book from the portal; staff confirm, decline, complete, cancel or
-- reschedule from the Appointments page. Both portals read this table.
CREATE TABLE appointments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id   INTEGER NOT NULL REFERENCES patients (id),
  scheduled_at TEXT NOT NULL,          -- ISO 8601 UTC (Date.toISOString)
  ends_at      TEXT,                   -- ISO 8601 UTC
  status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'confirmed', 'completed', 'declined', 'cancelled')),
  notes        TEXT,
  created_by   INTEGER REFERENCES users (id),
  handled_by   INTEGER REFERENCES users (id),  -- staff member who last confirmed/declined/completed
  client_uuid  TEXT UNIQUE,                    -- idempotency key: a resent booking returns the first one
  sync_state   TEXT NOT NULL DEFAULT 'local',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_appointments_patient ON appointments (patient_id);
CREATE INDEX idx_appointments_scheduled ON appointments (scheduled_at);
-- One station: a time slot holds at most one active booking. This also stops
-- two simultaneous requests from double-booking the same slot.
CREATE UNIQUE INDEX idx_appointments_active_slot ON appointments (scheduled_at)
  WHERE status IN ('pending', 'confirmed');
