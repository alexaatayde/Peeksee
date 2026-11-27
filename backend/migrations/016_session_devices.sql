-- 016_session_devices.sql — SuperAdmin Sessions screen.
-- Records where each session came from and when it was last used, so the
-- SuperAdmin can see who is signed in on which device and end a session.
-- last_seen_at is refreshed by the auth middleware, at most once a minute.
ALTER TABLE sessions ADD COLUMN user_agent TEXT;
ALTER TABLE sessions ADD COLUMN ip TEXT;
ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;  -- ISO 8601 UTC; NULL until the first request after sign-in
