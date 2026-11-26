-- 023_screening_appointment.sql — a screening may belong to the appointment
-- it was started from (appointment-to-screening integration).
--
-- Nullable: walk-in screenings have no appointment, and every existing
-- screening keeps NULL. Historical screenings are NOT matched to
-- appointments by time or patient — only a screening started from an
-- appointment carries the link.
--
-- The route (POST /api/screenings) checks the rest in one transaction: the
-- appointment exists, is Confirmed, and belongs to the same patient.
-- Appointments are never deleted (statuses only), so the reference stays
-- valid however the appointment's status changes later.

ALTER TABLE screenings ADD COLUMN appointment_id INTEGER REFERENCES appointments (id);

-- At most one live (not cancelled) screening per appointment: a repeated or
-- concurrent start can't create a second session. Retakes, re-analysis and
-- the other eye all happen inside that one screening. A cancelled session
-- frees the appointment for a new start; finished ones stay linked.
CREATE UNIQUE INDEX idx_screenings_appointment_live ON screenings (appointment_id)
  WHERE appointment_id IS NOT NULL AND status != 'cancelled';

CREATE INDEX idx_screenings_appointment ON screenings (appointment_id);
