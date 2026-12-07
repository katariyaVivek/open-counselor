-- Hardening after the first oversight hearing.

-- Panel sign-ins (F4). The cookie names a row here, so a sign-in can be
-- revoked (log out, or sign out everywhere) instead of living out its 30 days.
CREATE TABLE panel_sessions (
  id          TEXT PRIMARY KEY,   -- random, 128 bits; also signed into the cookie
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  revoked_at  TEXT,
  user_agent  TEXT
);
CREATE INDEX panel_sessions_live ON panel_sessions(revoked_at, expires_at);

-- Failed panel-token attempts, for throttling (/panel/login and /authorize/login).
-- Only the time and a hash of the client address; old rows are pruned.
CREATE TABLE login_failures (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at  TEXT NOT NULL,
  client      TEXT NOT NULL      -- SHA-256 of the client IP, truncated
);
CREATE INDEX login_failures_by_time ON login_failures(created_at);
CREATE INDEX login_failures_by_client ON login_failures(client, created_at);

-- Council rounds claimed against the daily limits: one row per convene or
-- follow-up that passed them, inserted by a single conditional statement so
-- parallel requests can't overshoot a cap. Backfilled from the ledger so
-- today's counts carry over. Not part of the ledger; old rows may be pruned.
CREATE TABLE round_claims (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  seeker      TEXT NOT NULL
);
CREATE INDEX round_claims_by_time ON round_claims(created_at, seeker);
INSERT INTO round_claims (id, created_at, seeker)
  SELECT s.id, s.created_at, c.seeker FROM sessions s JOIN cases c ON c.id = s.case_id
  WHERE s.id NOT IN (SELECT id FROM hearings);
INSERT INTO round_claims (id, created_at, seeker)
  SELECT f.id, f.created_at, f.seeker FROM follow_ups f;

-- Scrubs (F3): the owner's way to remove a secret that reached the ledger.
-- A scrub rewrites matching text in one session's rows and is itself recorded
-- here, append-only. The secret is never stored: only its hash and length.
CREATE TABLE scrubs (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id),
  created_at   TEXT NOT NULL,
  needle_hash  TEXT NOT NULL,     -- SHA-256 of the scrubbed text
  needle_len   INTEGER NOT NULL,
  reason       TEXT NOT NULL,
  counts       TEXT NOT NULL      -- JSON {table: rows changed}
);
CREATE TRIGGER scrubs_no_update BEFORE UPDATE ON scrubs BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER scrubs_no_delete BEFORE DELETE ON scrubs BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;

-- Holds one row only inside a scrub's batch (a single transaction), which is
-- the only time the ledger's text columns may change. Deletes stay forbidden.
CREATE TABLE scrub_lock (
  scrub_id  TEXT PRIMARY KEY
);

DROP TRIGGER cases_no_update;
CREATE TRIGGER cases_no_update BEFORE UPDATE ON cases WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER session_events_no_update;
CREATE TRIGGER session_events_no_update BEFORE UPDATE ON session_events WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER turns_no_update;
CREATE TRIGGER turns_no_update BEFORE UPDATE ON turns WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER decisions_no_update;
CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER outcomes_no_update;
CREATE TRIGGER outcomes_no_update BEFORE UPDATE ON outcomes WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER follow_ups_no_update;
CREATE TRIGGER follow_ups_no_update BEFORE UPDATE ON follow_ups WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER hearings_no_update;
CREATE TRIGGER hearings_no_update BEFORE UPDATE ON hearings WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER hearing_questions_no_update;
CREATE TRIGGER hearing_questions_no_update BEFORE UPDATE ON hearing_questions WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER testimony_no_update;
CREATE TRIGGER testimony_no_update BEFORE UPDATE ON testimony WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER findings_no_update;
CREATE TRIGGER findings_no_update BEFORE UPDATE ON findings WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
DROP TRIGGER finding_events_no_update;
CREATE TRIGGER finding_events_no_update BEFORE UPDATE ON finding_events WHEN NOT EXISTS (SELECT 1 FROM scrub_lock) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
