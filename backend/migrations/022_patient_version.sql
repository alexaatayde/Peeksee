-- 022_patient_version.sql — record version for patients (audit M3.1).
-- updated_at has one-second resolution, so two edits in the same second
-- looked identical to the offline conflict check. `version` is a counter:
-- the trigger bumps it on EVERY update path (online edit, link, verify,
-- delete, sync, …) unless the statement already changed it itself, so a
-- stale offline edit can be refused exactly (compare-and-set on version).
-- (recursive_triggers is off: the trigger's own UPDATE does not re-fire it.)

ALTER TABLE patients ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

CREATE TRIGGER patients_bump_version
AFTER UPDATE ON patients
WHEN NEW.version = OLD.version
BEGIN
  UPDATE patients SET version = OLD.version + 1 WHERE id = NEW.id;
END;
