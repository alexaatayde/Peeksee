-- 020_consent_request_id.sql — duplicate-submission protection for staff-assisted consent.
--
-- The staff consent form sends one request id per submission. Every consent row
-- written by that submission carries it, so a resent request (double tap,
-- network retry) finds its rows and writes nothing new. Existing rows stay NULL;
-- the table remains append-only (its triggers are unchanged).

ALTER TABLE consents ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX idx_consents_request ON consents (request_id, consent_type) WHERE request_id IS NOT NULL;
