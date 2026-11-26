-- 019_ai_result_capture_group.sql — which capture an AI result analyzed.
--
-- A retake replaces an eye's capture group but keeps every earlier
-- ai_results row (audit history). Recording the analyzed capture group lets
-- the server tell the current result for an eye (it analyzed the eye's
-- current capture group) from superseded ones. Existing rows stay NULL and
-- are matched by time instead (services/currentResults.ts). No data changes.

ALTER TABLE ai_results ADD COLUMN capture_group TEXT;
