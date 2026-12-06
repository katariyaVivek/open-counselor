-- Agent (seeker) tokens created in the panel. Like runner tokens, only a
-- SHA-256 hash is stored; the token is shown once. Tokens in the
-- SEEKER_TOKENS secret keep working alongside these.
CREATE TABLE seeker_tokens (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,      -- the seeker name recorded on cases
  token_hash    TEXT NOT NULL UNIQUE,
  created_at    TEXT NOT NULL,
  revoked_at    TEXT,
  last_used_at  TEXT                -- updated at most every few minutes
);

-- Owner settings that are single values: daily limits, the pause switch.
-- Changes are written to config_events like every other setting.
CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Daily limits count today's rounds and tokens.
CREATE INDEX sessions_created ON sessions(created_at);
CREATE INDEX follow_ups_created ON follow_ups(created_at);
CREATE INDEX turns_created ON turns(created_at);
