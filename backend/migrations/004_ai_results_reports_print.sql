-- 004_ai_results_reports_print.sql — AI inference results, reports, pairing tokens, print jobs.
-- Increment 3: the full screening workflow from Patient ID to printed report.

-- Triple-shot capture groups: capture takes CAPTURE_SHOTS exposures for temporal averaging.
ALTER TABLE screening_images ADD COLUMN shot_index INTEGER NOT NULL DEFAULT 0;
ALTER TABLE screening_images ADD COLUMN capture_group TEXT;  -- uuid shared by the shots of one capture action

CREATE TABLE ai_results (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_id       INTEGER NOT NULL REFERENCES screenings (id),
  eye                TEXT NOT NULL CHECK (eye IN ('od', 'os')),
  classification     TEXT NOT NULL CHECK (classification IN ('normal', 'referral', 'inconclusive')),
  confidence         REAL NOT NULL,
  inference_time_ms  REAL NOT NULL,
  model_version      TEXT NOT NULL,
  provider           TEXT NOT NULL CHECK (provider IN ('mock', 'onnx')),
  preprocess_time_ms REAL,
  grad_cam_path      TEXT,                 -- data/captures/<file> — served like captures
  processed_image_path TEXT,               -- data/captures/<file>
  seed               TEXT,                 -- determinism seed (mock provider)
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_ai_results_screening ON ai_results (screening_id);

CREATE TABLE reports (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_id  INTEGER NOT NULL REFERENCES screenings (id),
  report_type   TEXT NOT NULL CHECK (report_type IN ('provider_chart', 'patient_sheet')),
  reference     TEXT NOT NULL,             -- 'PSR-000042-MC' / 'PSR-000042-PI' — printed on the document
  version       INTEGER NOT NULL DEFAULT 1,
  pdf_path      TEXT NOT NULL,             -- data/reports/
  pairing_token_hash TEXT,                 -- patient_sheet only (SHA-256; raw token only on paper)
  generated_by  INTEGER REFERENCES users (id),
  generated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (screening_id, report_type)
);

CREATE INDEX idx_reports_screening ON reports (screening_id);

CREATE TABLE pairing_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_id INTEGER NOT NULL REFERENCES screenings (id),
  token_hash   TEXT NOT NULL,              -- SHA-256 hex; the raw token appears only on the printed report
  expires_at   TEXT NOT NULL,
  used_at      TEXT
);

CREATE INDEX idx_pairing_tokens_screening ON pairing_tokens (screening_id);

CREATE TABLE print_jobs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id    INTEGER NOT NULL REFERENCES reports (id),
  status       TEXT NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'printed', 'failed')),
  printer      TEXT NOT NULL DEFAULT 'default',
  job_ref      TEXT,                       -- CUPS job id or mock job id
  error        TEXT,
  requested_by INTEGER REFERENCES users (id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX idx_print_jobs_report ON print_jobs (report_id);
