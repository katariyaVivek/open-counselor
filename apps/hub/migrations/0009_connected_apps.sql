-- Apps connected through OAuth (Claude, ChatGPT, Codex, Antigravity...). The
-- grants and tokens themselves live in OAUTH_KV, managed by the OAuth
-- library; this table keeps what the panel shows: which agent name each app
-- acts as, and when it was last used. Changes also go to config_events.
CREATE TABLE connected_apps (
  client_id     TEXT PRIMARY KEY,
  agent         TEXT NOT NULL,      -- the seeker name recorded on its cases
  client_name   TEXT NOT NULL,      -- as the app registered itself (unverified)
  redirect_host TEXT NOT NULL,      -- where its sign-in returned to
  connected_at  TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT
);
