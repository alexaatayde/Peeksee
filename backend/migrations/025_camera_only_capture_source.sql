-- 025_camera_only_capture_source.sql — new capture source 'pi-camera-only'.
--
--   pi-camera-only  the unit's real IMX219 camera running WITHOUT the
--                   illumination hardware (HARDWARE_MODE=pi-camera-only, or a
--                   Pi camera whose LEDs are not driven by real GPIO). A real
--                   image of a real eye, but NOT a clinical fundus capture:
--                   Development / Not for clinical use; its results can never
--                   be released (services/resultRelease.ts).
--
-- 'raspberrypi' stays the only clinical source. SQLite cannot change a CHECK
-- constraint in place, so screening_images is rebuilt with every row, id and
-- column kept as is. research_eligible_images (011) selects from the table,
-- so it is dropped first and recreated unchanged afterwards.

DROP VIEW research_eligible_images;

CREATE TABLE screening_images_new (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  screening_id   INTEGER NOT NULL REFERENCES screenings (id),
  eye            TEXT NOT NULL CHECK (eye IN ('od', 'os')),
  image_path     TEXT NOT NULL,
  captured_at    TEXT NOT NULL DEFAULT (datetime('now')),
  shot_index     INTEGER NOT NULL DEFAULT 0,
  capture_group  TEXT,
  capture_source TEXT
    CHECK (capture_source IS NULL OR capture_source IN ('raspberrypi', 'pi-camera-only', 'mock', 'webcam', 'test-image'))
);

INSERT INTO screening_images_new (id, screening_id, eye, image_path, captured_at, shot_index, capture_group, capture_source)
SELECT id, screening_id, eye, image_path, captured_at, shot_index, capture_group, capture_source FROM screening_images;

DROP TABLE screening_images;
ALTER TABLE screening_images_new RENAME TO screening_images;

CREATE INDEX idx_screening_images_screening ON screening_images (screening_id);

-- Unchanged from 011_consents.sql.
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
