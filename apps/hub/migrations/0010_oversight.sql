-- Oversight hearings: the council sits as a committee, questions the agent
-- responsible for a project (the witness), and reports findings and a vote on
-- a sanction. A hearing runs as a council session (hearings.id = sessions.id).
-- Append-only like the rest of the ledger: status changes are new event rows.

-- Owner-issued orders for an agent to testify about a project.
CREATE TABLE subpoenas (
  id          TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  witness     TEXT NOT NULL,      -- agent name
  project     TEXT NOT NULL,
  scope       TEXT NOT NULL,      -- what the hearing examines
  deadline    TEXT                -- shown as overdue after it; never punished automatically
);
CREATE INDEX subpoenas_by_witness ON subpoenas(witness, created_at);

CREATE TABLE subpoena_events (
  id           TEXT PRIMARY KEY,
  subpoena_id  TEXT NOT NULL REFERENCES subpoenas(id),
  created_at   TEXT NOT NULL,
  event        TEXT NOT NULL,     -- served (first shown to the agent) | cancelled
  detail       TEXT,
  UNIQUE (subpoena_id, event)
);

CREATE TABLE hearings (
  id           TEXT PRIMARY KEY REFERENCES sessions(id),
  created_at   TEXT NOT NULL,
  project      TEXT NOT NULL,
  scope        TEXT NOT NULL,
  witness      TEXT NOT NULL,
  called_by    TEXT NOT NULL,     -- owner | the witness's own name
  subpoena_id  TEXT UNIQUE REFERENCES subpoenas(id)
);
CREATE INDEX hearings_by_witness ON hearings(witness, created_at);

-- Questions as the hub numbered them (Q1, Q2, ... across the hearing).
CREATE TABLE hearing_questions (
  id          TEXT PRIMARY KEY,   -- "<hearing>:<qid>", so retries never duplicate
  hearing_id  TEXT NOT NULL REFERENCES hearings(id),
  round       INTEGER NOT NULL,
  qid         TEXT NOT NULL,
  ask         TEXT NOT NULL,
  demand      TEXT,
  members     TEXT NOT NULL,      -- JSON array of the members who asked it
  created_at  TEXT NOT NULL
);
CREATE INDEX hearing_questions_by_hearing ON hearing_questions(hearing_id, round);

-- The witness's answers, one row per question per round (statements and documents go in follow_ups).
CREATE TABLE testimony (
  id           TEXT PRIMARY KEY,  -- "<hearing>:<round>:<qid>"
  hearing_id   TEXT NOT NULL REFERENCES hearings(id),
  round        INTEGER NOT NULL,
  qid          TEXT NOT NULL,
  disposition  TEXT NOT NULL,     -- answered | unavailable | disputed | declined
  answer       TEXT NOT NULL,
  evidence     TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX testimony_by_hearing ON testimony(hearing_id, round);

-- One report per hearing: the members' votes as the hub read them and the tally.
CREATE TABLE hearing_reports (
  hearing_id    TEXT PRIMARY KEY REFERENCES hearings(id),
  created_at    TEXT NOT NULL,
  round         INTEGER NOT NULL,
  votes         TEXT NOT NULL,    -- JSON {member: sanction | null}
  proposed      TEXT,             -- none | warning | restrict | suspend; NULL when inconclusive
  inconclusive  INTEGER NOT NULL
);

CREATE TABLE findings (
  id              TEXT PRIMARY KEY,  -- "<hearing>:<n>"; shown to people as F<rowid>
  hearing_id      TEXT NOT NULL REFERENCES hearings(id),
  witness         TEXT NOT NULL,
  severity        TEXT NOT NULL,     -- info | minor | major | critical
  title           TEXT NOT NULL,
  finding         TEXT NOT NULL,
  evidence        TEXT NOT NULL,     -- what in the record supports it, or "unverified"
  recommendation  TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX findings_by_witness ON findings(witness, created_at);

CREATE TABLE finding_events (
  id          TEXT PRIMARY KEY,
  finding_id  TEXT NOT NULL REFERENCES findings(id),
  created_at  TEXT NOT NULL,
  event       TEXT NOT NULL,      -- remediation_reported | closed | reopened
  actor       TEXT NOT NULL,      -- owner | the witness
  note        TEXT
);
CREATE INDEX finding_events_by_finding ON finding_events(finding_id, created_at);

-- A sanction the committee proposed. It takes effect only once the owner confirms it.
CREATE TABLE sanctions (
  id          TEXT PRIMARY KEY,
  hearing_id  TEXT NOT NULL UNIQUE REFERENCES hearings(id),  -- one per hearing, so replays never duplicate
  witness     TEXT NOT NULL,
  level       TEXT NOT NULL,      -- warning | restrict | suspend
  reason      TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX sanctions_by_witness ON sanctions(witness, created_at);

CREATE TABLE sanction_events (
  id           TEXT PRIMARY KEY,
  sanction_id  TEXT NOT NULL REFERENCES sanctions(id),
  created_at   TEXT NOT NULL,
  event        TEXT NOT NULL,     -- confirmed | rejected | lifted
  actor        TEXT NOT NULL,
  note         TEXT
);
CREATE INDEX sanction_events_by_sanction ON sanction_events(sanction_id, created_at);

CREATE TRIGGER subpoenas_no_update BEFORE UPDATE ON subpoenas BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER subpoenas_no_delete BEFORE DELETE ON subpoenas BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER subpoena_events_no_update BEFORE UPDATE ON subpoena_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER subpoena_events_no_delete BEFORE DELETE ON subpoena_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER hearings_no_update BEFORE UPDATE ON hearings BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER hearings_no_delete BEFORE DELETE ON hearings BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER hearing_questions_no_update BEFORE UPDATE ON hearing_questions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER hearing_questions_no_delete BEFORE DELETE ON hearing_questions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER testimony_no_update BEFORE UPDATE ON testimony BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER testimony_no_delete BEFORE DELETE ON testimony BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER hearing_reports_no_update BEFORE UPDATE ON hearing_reports BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER hearing_reports_no_delete BEFORE DELETE ON hearing_reports BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER findings_no_update BEFORE UPDATE ON findings BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER findings_no_delete BEFORE DELETE ON findings BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER finding_events_no_update BEFORE UPDATE ON finding_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER finding_events_no_delete BEFORE DELETE ON finding_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER sanctions_no_update BEFORE UPDATE ON sanctions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER sanctions_no_delete BEFORE DELETE ON sanctions BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER sanction_events_no_update BEFORE UPDATE ON sanction_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER sanction_events_no_delete BEFORE DELETE ON sanction_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
