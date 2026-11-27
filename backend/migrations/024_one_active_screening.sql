-- 024_one_active_screening.sql — at most one unfinished screening session per
-- patient (audit B3: accidental duplicate sessions).
--
-- "Active" = the session is still being worked on: in_progress, captured or
-- analyzed (ENDED_STATUSES in services/resultRelease.ts are the others).
-- Finishing (pending_review), releasing or cancelling ends a session, so a
-- later repeat screening of the same patient is unaffected. Walk-in and
-- appointment-linked starts both insert here, so neither entry point can
-- bypass it. POST /api/screenings checks first and answers
-- ACTIVE_SCREENING_EXISTS with the session to resume; these triggers are the
-- final guard for any other write path.
--
-- Triggers (not a partial unique index) on purpose: a unit may already hold
-- two unfinished sessions for one patient from before this rule, and an index
-- would fail to build on that data. Triggers only judge NEW rows, so nothing
-- existing is changed, cancelled or expired; staff resolve such leftovers by
-- opening and finishing/cancelling them.
--
-- The idempotency key for session starts reuses the existing (until now
-- unused) screenings.client_uuid UNIQUE column; no column is added.

CREATE TRIGGER screenings_one_active_insert
BEFORE INSERT ON screenings
WHEN NEW.status IN ('in_progress', 'captured', 'analyzed')
  AND EXISTS (
    SELECT 1 FROM screenings
    WHERE patient_id = NEW.patient_id AND status IN ('in_progress', 'captured', 'analyzed')
  )
BEGIN
  SELECT RAISE(ABORT, 'ACTIVE_SCREENING_EXISTS');
END;

-- Ended sessions never return to an active status today; this keeps it that
-- way for the one-active rule if a future path ever tries (or moves a session
-- to another patient).
CREATE TRIGGER screenings_one_active_update
BEFORE UPDATE OF status, patient_id ON screenings
WHEN NEW.status IN ('in_progress', 'captured', 'analyzed')
  AND (OLD.status NOT IN ('in_progress', 'captured', 'analyzed') OR NEW.patient_id != OLD.patient_id)
  AND EXISTS (
    SELECT 1 FROM screenings
    WHERE patient_id = NEW.patient_id AND id != NEW.id AND status IN ('in_progress', 'captured', 'analyzed')
  )
BEGIN
  SELECT RAISE(ABORT, 'ACTIVE_SCREENING_EXISTS');
END;
