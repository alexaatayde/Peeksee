-- 018_consent_notices.sql — published consent notice versions (SuperAdmin → Consent Notice).
--
-- Each row is one published version of the notice patients agree to: the
-- care text (required) and the research text (optional) together. Rows are
-- append-only: publishing adds a new row; past versions are never edited, so
-- every consent keeps the exact version it was given to (consents.notice_version
-- holds the `version` string). The latest row is the current notice.
--
-- Version 1 is the notice in force before notices were stored here
-- ('2026-10-30', see consentService). Its text was never stored in PeekSee,
-- so its title/body columns are NULL; consents already given to it keep
-- pointing at it unchanged.

CREATE TABLE consent_notices (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  seq            INTEGER NOT NULL UNIQUE,            -- 1, 2, 3 … shown as v1, v2, v3
  version        TEXT NOT NULL UNIQUE,               -- stored on consents.notice_version
  care_title     TEXT,
  care_body      TEXT,
  research_title TEXT,
  research_body  TEXT,
  published_by   INTEGER REFERENCES users (id),
  published_at   TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (seq = 1 OR (care_title IS NOT NULL AND care_body IS NOT NULL AND research_title IS NOT NULL AND research_body IS NOT NULL))
);

CREATE TRIGGER consent_notices_no_update BEFORE UPDATE ON consent_notices
BEGIN
  SELECT RAISE(ABORT, 'consent notices are append-only');
END;

CREATE TRIGGER consent_notices_no_delete BEFORE DELETE ON consent_notices
BEGIN
  SELECT RAISE(ABORT, 'consent notices are append-only');
END;

INSERT INTO consent_notices (seq, version, published_at) VALUES (1, '2026-10-30', '2026-10-30 00:00:00');
