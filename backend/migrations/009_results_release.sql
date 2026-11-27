-- 009_results_release.sql — results are reviewed before patients see them.
--
-- Workflow: finishing a session sets status 'pending_review'; a staff member
-- releases it (POST /api/screenings/:id/release) → 'released'. Patients can
-- only read released results and PDFs. 'completed' is no longer a status:
-- any existing completed screening goes back to 'pending_review' so nothing
-- reaches a patient without a review.
--
-- The release is recorded in reviewed_by / reviewed_at (existing columns)
-- and in audit_logs ('screening.released').
--
-- SQLite cannot change a CHECK constraint in place, so the table is rebuilt
-- (same pattern as 003). The migration runner disables FK enforcement while
-- migrations run and runs foreign_key_check afterwards.

CREATE TABLE screenings_new (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_code  TEXT UNIQUE,
  patient_id      INTEGER NOT NULL REFERENCES patients (id),
  operator_id     INTEGER NOT NULL REFERENCES users (id),
  laterality      TEXT NOT NULL DEFAULT 'unspecified'
                    CHECK (laterality IN ('od', 'os', 'unspecified')),
  status          TEXT NOT NULL DEFAULT 'in_progress'
                    CHECK (status IN ('in_progress', 'captured', 'analyzed',
                                      'pending_review', 'released', 'cancelled')),
  classification  TEXT CHECK (classification IN ('normal', 'referral', 'inconclusive')),
  confidence      REAL,
  findings_json   TEXT,
  remarks         TEXT,
  report_pdf_path TEXT,
  reviewed_by     INTEGER REFERENCES users (id),  -- who released the results
  reviewed_at     TEXT,                            -- when they were released
  timings         TEXT NOT NULL DEFAULT '{}',
  created_by      INTEGER REFERENCES users (id),
  updated_by      INTEGER REFERENCES users (id),
  started_at      TEXT,
  completed_at    TEXT,                            -- session end (finish/cancel)
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  client_uuid     TEXT UNIQUE
);

INSERT INTO screenings_new (
  id, screening_code, patient_id, operator_id, laterality, status, classification, confidence,
  findings_json, remarks, report_pdf_path, reviewed_by, reviewed_at, timings, created_by, updated_by,
  started_at, completed_at, created_at, updated_at, client_uuid
)
SELECT
  id, screening_code, patient_id, operator_id, laterality,
  CASE status WHEN 'completed' THEN 'pending_review' ELSE status END,
  classification, confidence, findings_json, remarks, report_pdf_path, reviewed_by, reviewed_at, timings,
  created_by, updated_by, started_at, completed_at, created_at, updated_at, client_uuid
FROM screenings;

DROP TABLE screenings;
ALTER TABLE screenings_new RENAME TO screenings;

CREATE INDEX idx_screenings_patient ON screenings (patient_id);
CREATE INDEX idx_screenings_status  ON screenings (status);
CREATE INDEX idx_screenings_created ON screenings (created_at);
