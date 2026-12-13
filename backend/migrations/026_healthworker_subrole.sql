-- 026_healthworker_subrole.sql — clinic roles inside the Health Worker portal.
--
-- subrole: what a Health Worker may do (capabilities in src/lib/permissions.ts).
--   'secretary' = front desk (registration, appointments)
--   'doctor'    = clinical operator (screening, reports, release). Trained
--                 nurses or other health workers may hold it when a SuperAdmin
--                 explicitly authorizes them (note kept in audit_logs).
--   NULL        = not assigned yet: no clinic access at all (fail closed).
-- professional_title: display only. It never grants or removes access.
--
-- Additive only: every existing account keeps subrole = NULL, nothing is
-- reassigned, and no patient, appointment, screening or audit row changes.

ALTER TABLE users ADD COLUMN subrole TEXT
  CHECK (subrole IN ('secretary', 'doctor'));

ALTER TABLE users ADD COLUMN professional_title TEXT
  CHECK (professional_title IN (
    'physician', 'ophthalmologist', 'optometrist', 'nurse', 'midwife',
    'barangay_health_worker', 'administrative_staff', 'other'
  ));

-- Who last set the subrole, and when (the authorization note is in audit_logs).
ALTER TABLE users ADD COLUMN subrole_assigned_at TEXT;
ALTER TABLE users ADD COLUMN subrole_assigned_by INTEGER REFERENCES users (id);

-- A subrole belongs to Health Worker accounts only; a title never to patients.
CREATE TRIGGER users_subrole_role_insert BEFORE INSERT ON users
  WHEN NEW.subrole IS NOT NULL AND NEW.role <> 'healthworker'
BEGIN
  SELECT RAISE(ABORT, 'subrole requires role healthworker');
END;

CREATE TRIGGER users_subrole_role_update BEFORE UPDATE OF subrole, role ON users
  WHEN NEW.subrole IS NOT NULL AND NEW.role <> 'healthworker'
BEGIN
  SELECT RAISE(ABORT, 'subrole requires role healthworker');
END;

CREATE TRIGGER users_title_not_patient_insert BEFORE INSERT ON users
  WHEN NEW.professional_title IS NOT NULL AND NEW.role = 'patient'
BEGIN
  SELECT RAISE(ABORT, 'patients have no professional title');
END;

CREATE TRIGGER users_title_not_patient_update BEFORE UPDATE OF professional_title, role ON users
  WHEN NEW.professional_title IS NOT NULL AND NEW.role = 'patient'
BEGIN
  SELECT RAISE(ABORT, 'patients have no professional title');
END;
