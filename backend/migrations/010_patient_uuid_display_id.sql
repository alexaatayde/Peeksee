-- 010_patient_uuid_display_id.sql — sync-safe patient identity.
--
-- Each patient record gets a UUID (random v4), unique and immutable: the
-- identity used for sync and for any reference outside this unit. The local
-- integer id stays as the row key for joins and URLs on this device.
--
-- The display Patient ID becomes "<UNIT_CODE>-P<4 digits>" (e.g. PK01-P0001),
-- unique across units. The unit code lives in system_settings ('unit_code'),
-- written at startup from the UNIT_CODE setting (db/displayIds.ts), which also
-- converts existing P### codes. This file only changes the schema.

-- 1. UUID column, back-filled for every existing record.
ALTER TABLE patients ADD COLUMN uuid TEXT;

UPDATE patients
SET uuid = lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
           substr(lower(hex(randomblob(2))), 2) || '-' ||
           substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
           lower(hex(randomblob(6)))
WHERE uuid IS NULL;

CREATE UNIQUE INDEX idx_patients_uuid ON patients (uuid);

-- 2. New-record trigger: UUID + display ID (replaces 008's P### trigger).
DROP TRIGGER IF EXISTS patients_assign_code;

CREATE TRIGGER patients_assign_identity
AFTER INSERT ON patients
BEGIN
  SELECT RAISE(ABORT, 'unit code not configured (UNIT_CODE)')
  WHERE NEW.patient_code IS NULL
    AND (SELECT value FROM system_settings WHERE key = 'unit_code') IS NULL;

  UPDATE patients
  SET uuid = COALESCE(NEW.uuid,
               lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
               substr(lower(hex(randomblob(2))), 2) || '-' ||
               substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
               lower(hex(randomblob(6)))),
      patient_code = COALESCE(NEW.patient_code, (
        SELECT u.value || '-P' || printf('%04d', 1 + COALESCE(MAX(CAST(substr(p.patient_code, length(u.value) + 3) AS INTEGER)), 0))
        FROM system_settings u
        LEFT JOIN patients p ON p.patient_code LIKE u.value || '-P%' AND p.id != NEW.id
        WHERE u.key = 'unit_code'
      )),
      status = CASE WHEN NEW.patient_code IS NULL AND status = 'pending' THEN 'active' ELSE status END
  WHERE id = NEW.id;

  UPDATE users SET patient_id = NEW.id
  WHERE NEW.user_id IS NOT NULL AND id = NEW.user_id AND patient_id IS NULL;
END;
