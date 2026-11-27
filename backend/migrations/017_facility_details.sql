-- 017_facility_details.sql — SuperAdmin Facilities screen.
-- Adds the contact number and an active/inactive status. Facilities are
-- never deleted (users and audit history point at them); an inactive
-- facility is hidden from sign-up and from new staff assignments.
ALTER TABLE facilities ADD COLUMN phone TEXT;
ALTER TABLE facilities ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'inactive'));
ALTER TABLE facilities ADD COLUMN created_at TEXT;  -- NULL for facilities that existed before this migration
ALTER TABLE facilities ADD COLUMN updated_at TEXT;
