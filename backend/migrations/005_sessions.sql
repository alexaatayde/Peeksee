-- 005_sessions.sql — login session registry (Increment 4).
-- JWTs stay stateless; this table records each issued session (jti) so the
-- Settings "Session / Device" page can list devices and revoke them. A
-- revoked jti fails authentication even though the token is unexpired.

CREATE TABLE sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  jti        TEXT NOT NULL UNIQUE,
  user_id    INTEGER NOT NULL REFERENCES users (id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX idx_sessions_user ON sessions (user_id);
