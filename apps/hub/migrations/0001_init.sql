-- Open Counselor ledger. Append-only: triggers below reject UPDATE and DELETE,
-- so history can only grow. Corrections are new rows in `corrections`.

CREATE TABLE cases (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  seeker      TEXT NOT NULL,
  mode        TEXT NOT NULL,
  title       TEXT NOT NULL,
  brief_json  TEXT NOT NULL,      -- CaseBrief after redaction
  redactions  TEXT NOT NULL       -- JSON array of redaction findings
);

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  case_id     TEXT NOT NULL REFERENCES cases(id),
  created_at  TEXT NOT NULL,
  council     TEXT NOT NULL       -- JSON array of counselor ids invited
);

-- Status changes are events, never updates.
CREATE TABLE session_events (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  created_at  TEXT NOT NULL,
  event       TEXT NOT NULL,      -- started | round_completed | done | failed
  detail      TEXT
);

CREATE TABLE counselors (
  id          TEXT PRIMARY KEY,   -- "<counselor id>@<model>"
  counselor   TEXT NOT NULL,
  adapter     TEXT NOT NULL,
  model       TEXT NOT NULL,
  first_seen  TEXT NOT NULL
);

CREATE TABLE turns (
  id            TEXT PRIMARY KEY, -- "<session>:<round>:<kind>:<counselor>", deterministic so retries never duplicate
  session_id    TEXT NOT NULL REFERENCES sessions(id),
  round         INTEGER NOT NULL,
  counselor_id  TEXT NOT NULL,
  kind          TEXT NOT NULL,    -- opinion | synthesis | error
  content       TEXT NOT NULL,
  model         TEXT,
  usage_json    TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX turns_by_session ON turns(session_id, round, created_at);

CREATE TABLE decisions (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  created_at  TEXT NOT NULL,
  decision    TEXT NOT NULL,
  reason      TEXT
);

CREATE TABLE outcomes (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  created_at  TEXT NOT NULL,
  outcome     TEXT NOT NULL
);

CREATE TABLE corrections (
  id            TEXT PRIMARY KEY,
  created_at    TEXT NOT NULL,
  target_table  TEXT NOT NULL,
  target_id     TEXT NOT NULL,
  note          TEXT NOT NULL
);

CREATE TRIGGER cases_no_update BEFORE UPDATE ON cases BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER cases_no_delete BEFORE DELETE ON cases BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER sessions_no_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER sessions_no_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER session_events_no_update BEFORE UPDATE ON session_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER session_events_no_delete BEFORE DELETE ON session_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER counselors_no_update BEFORE UPDATE ON counselors BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER counselors_no_delete BEFORE DELETE ON counselors BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER turns_no_update BEFORE UPDATE ON turns BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER turns_no_delete BEFORE DELETE ON turns BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER outcomes_no_update BEFORE UPDATE ON outcomes BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER outcomes_no_delete BEFORE DELETE ON outcomes BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER corrections_no_update BEFORE UPDATE ON corrections BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER corrections_no_delete BEFORE DELETE ON corrections BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
