-- 013_capture_source.sql — where each captured image came from (traceability).
--   raspberrypi  the unit's IMX219 fundus camera (the only clinical source)
--   mock         synthetic frames from the mock camera provider (development/tests)
--   webcam       a browser webcam (development only)
--   test-image   a bundled or chosen image file (development only)
-- NULL = captured before this column existed (source not recorded).
-- The inference mode of each result is already recorded in ai_results.provider.
ALTER TABLE screening_images ADD COLUMN capture_source TEXT
  CHECK (capture_source IS NULL OR capture_source IN ('raspberrypi', 'mock', 'webcam', 'test-image'));
