-- 008_auto_patient_id.sql — the Patient ID is assigned automatically when a
-- patient record is created (walk-in, self-registration, offline sync, seed).
-- There is no manual "verify & issue ID" step any more.
--
-- Format matches services/patientService.ts nextPatientCode(): 'P' + the
-- next number, zero-padded to 3 digits (P001, P002 … P999, P1000).

-- 1. Back-fill: live records still waiting for an ID get one now, in
--    creation order, continuing after the highest existing code.
CREATE TEMP TABLE _pid_base AS
  SELECT COALESCE(MAX(CAST(substr(patient_code, 2) AS INTEGER)), 0) AS n
  FROM patients WHERE patient_code GLOB 'P[0-9]*';

CREATE TEMP TABLE _pid_order AS
  SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS rn
  FROM patients WHERE patient_code IS NULL AND deleted_at IS NULL;

UPDATE patients
SET patient_code = 'P' || printf('%03d', (SELECT n FROM _pid_base) + (SELECT rn FROM _pid_order o WHERE o.id = patients.id)),
    status       = CASE WHEN status = 'pending' THEN 'active' ELSE status END,
    updated_at   = datetime('now')
WHERE id IN (SELECT id FROM _pid_order);

DROP TABLE _pid_base;
DROP TABLE _pid_order;

-- Link self-registered accounts to their (now identified) record.
UPDATE users
SET patient_id = (SELECT p.id FROM patients p WHERE p.user_id = users.id AND p.deleted_at IS NULL)
WHERE role = 'patient' AND patient_id IS NULL
  AND EXISTS (SELECT 1 FROM patients p WHERE p.user_id = users.id AND p.deleted_at IS NULL);

-- 2. Every new record gets its ID in the same statement that creates it,
--    whichever code path inserts it, so an ID-less patient (and therefore
--    an ID-less screening) cannot exist. Inserts that already carry a code
--    (e.g. imports) are left alone.
CREATE TRIGGER patients_assign_code
AFTER INSERT ON patients
WHEN NEW.patient_code IS NULL
BEGIN
  UPDATE patients
  SET patient_code = 'P' || printf('%03d', 1 + (
        SELECT COALESCE(MAX(CAST(substr(patient_code, 2) AS INTEGER)), 0)
        FROM patients WHERE patient_code GLOB 'P[0-9]*')),
      status = CASE WHEN status = 'pending' THEN 'active' ELSE status END
  WHERE id = NEW.id;

  UPDATE users SET patient_id = NEW.id
  WHERE NEW.user_id IS NOT NULL AND id = NEW.user_id AND patient_id IS NULL;
END;
