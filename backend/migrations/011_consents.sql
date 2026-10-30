-- 011_consents.sql — consent records (RA 10173: lawful basis for health data).
--
-- Two separate consents:
--   'care'     screening and care — required before screening / online sign-up;
--   'research' use of the patient's images for AI research/training —
--              optional, can be withdrawn at any time.
--
-- Append-only: every grant, decline and withdrawal is a new row (the latest
-- row per patient and type is the current state). Online consents are tied to
-- the account (user_id) as well as the record, so they follow the account if
-- staff later link it to a different (walk-in) record.

CREATE TABLE consents (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid           TEXT NOT NULL UNIQUE,                 -- public / sync identity
  patient_id     INTEGER REFERENCES patients (id),
  user_id        INTEGER REFERENCES users (id),        -- online account that consented
  consent_type   TEXT NOT NULL CHECK (consent_type IN ('care', 'research')),
  decision       TEXT NOT NULL CHECK (decision IN ('granted', 'declined', 'withdrawn')),
  notice_version TEXT NOT NULL,                        -- privacy notice version shown
  method         TEXT NOT NULL CHECK (method IN ('online', 'staff_assisted')),
  signature_png  BLOB,                                 -- staff-assisted: captured signature (DB is encrypted)
  signed_by      TEXT,                                 -- name of the signer when not the patient (guardian)
  signer_relationship TEXT,                            -- e.g. 'parent', 'guardian'
  recorded_by    INTEGER REFERENCES users (id),        -- staff member who assisted
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (patient_id IS NOT NULL OR user_id IS NOT NULL),
  CHECK (method <> 'staff_assisted' OR (signature_png IS NOT NULL AND recorded_by IS NOT NULL))
);

CREATE INDEX idx_consents_patient ON consents (patient_id, consent_type, id);
CREATE INDEX idx_consents_user ON consents (user_id, consent_type, id);

CREATE TRIGGER consents_no_update BEFORE UPDATE ON consents
BEGIN
  SELECT RAISE(ABORT, 'consents are append-only');
END;

CREATE TRIGGER consents_no_delete BEFORE DELETE ON consents
BEGIN
  SELECT RAISE(ABORT, 'consents are append-only');
END;

-- The ONLY sanctioned source of images for any research/training dataset:
-- capture images of patients whose LATEST research decision is 'granted'
-- (a withdrawal removes them from the view immediately).
CREATE VIEW research_eligible_images AS
SELECT si.id AS image_id, si.screening_id, s.patient_id, p.uuid AS patient_uuid, si.eye, si.image_path, si.captured_at
FROM screening_images si
JOIN screenings s ON s.id = si.screening_id
JOIN patients p ON p.id = s.patient_id AND p.deleted_at IS NULL
WHERE (
  SELECT c.decision FROM consents c
  WHERE c.consent_type = 'research'
    AND (c.patient_id = p.id OR (p.user_id IS NOT NULL AND c.user_id = p.user_id))
  ORDER BY c.id DESC LIMIT 1
) = 'granted';
