-- Owner settings managed from the control panel. Unlike the ledger, these
-- tables are mutable (a key must be removable), but every change is written
-- to the append-only `config_events` table, without secret values.

-- Counselors the owner has set up, in council order.
CREATE TABLE counselor_configs (
  id          TEXT PRIMARY KEY,   -- counselor id shown on councils, e.g. gpt-6.2-astra-high
  source      TEXT NOT NULL,      -- runner | api
  provider    TEXT NOT NULL,      -- codex | gemini-cli | gemini | openrouter | openai | workers-ai
  key_id      TEXT,               -- api_keys.id, for API providers that need a key
  model       TEXT,               -- provider model id; NULL = the CLI's default model
  model_name  TEXT NOT NULL,      -- display name
  effort      TEXT,               -- reasoning effort; NULL = model default
  efforts     TEXT NOT NULL DEFAULT '[]',  -- JSON: efforts the model supports, as last seen
  position    INTEGER NOT NULL,   -- lower comes first; the first answering default counselor writes the synthesis
  in_default  INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- API keys, encrypted with AES-GCM under the KEYS_SECRET Worker secret.
CREATE TABLE api_keys (
  id          TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  label       TEXT NOT NULL,
  ciphertext  TEXT NOT NULL,      -- base64
  iv          TEXT NOT NULL,      -- base64
  hint        TEXT NOT NULL,      -- last 4 characters, for recognition
  created_at  TEXT NOT NULL
);

-- Runner tokens created in the panel. Only a SHA-256 hash is stored.
CREATE TABLE runner_tokens (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);

-- Audit trail of settings changes. Append-only like the ledger.
CREATE TABLE config_events (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  event       TEXT NOT NULL,      -- e.g. counselor_added, key_removed, runner_token_created
  subject     TEXT NOT NULL,
  detail      TEXT                -- JSON, never secret values
);

CREATE INDEX config_events_created ON config_events(created_at);
CREATE TRIGGER config_events_no_update BEFORE UPDATE ON config_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER config_events_no_delete BEFORE DELETE ON config_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
