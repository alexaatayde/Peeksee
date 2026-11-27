-- 012_link_codes.sql — short codes for in-person account linking.
-- A signed-in patient shows a short code (or its QR) from the portal; staff
-- enter it on the Pi after checking ID. Only the SHA-256 hash is stored; a
-- code is single-use, expires after a few minutes, and a new code replaces
-- the previous one.
CREATE TABLE link_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users (id),
  code_hash  TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,          -- ISO 8601
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_link_codes_user ON link_codes (user_id);
