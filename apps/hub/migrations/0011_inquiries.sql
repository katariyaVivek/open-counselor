-- Inquiries: before a subpoena, the committee examines a public GitHub
-- repository (fetched and scanned for secrets by the owner's runner) and
-- drafts the subpoena. An inquiry runs as a council session
-- (inquiries.id = sessions.id). The owner reads the draft and serves or
-- discards it. Append-only like the rest of the ledger.

CREATE TABLE inquiries (
  id          TEXT PRIMARY KEY REFERENCES sessions(id),
  created_at  TEXT NOT NULL,
  witness     TEXT NOT NULL,      -- the agent the subpoena would go to
  project     TEXT NOT NULL,
  repo        TEXT NOT NULL,      -- owner/name on github.com
  ref         TEXT,               -- branch or tag asked for; NULL means the default branch
  concerns    TEXT,               -- the owner's concerns: steer the committee, shown to the witness
  deadline    TEXT
);
CREATE INDEX inquiries_by_created ON inquiries(created_at);

CREATE TABLE inquiry_events (
  id          TEXT PRIMARY KEY,
  inquiry_id  TEXT NOT NULL REFERENCES inquiries(id),
  created_at  TEXT NOT NULL,
  event       TEXT NOT NULL,      -- snapshot | drafted | served | discarded
  detail      TEXT,               -- snapshot: summary JSON (paths, lines and kinds of hidden secrets, never values);
                                  -- drafted: {scope, questions}; served: the subpoena id
  UNIQUE (inquiry_id, event)
);

-- A subpoena drafted by an inquiry carries the repository commit it was drafted
-- from, the owner's concerns and the questions the witness must answer.
ALTER TABLE subpoenas ADD COLUMN inquiry_id TEXT REFERENCES inquiries(id);
ALTER TABLE subpoenas ADD COLUMN repo TEXT;
ALTER TABLE subpoenas ADD COLUMN sha TEXT;
ALTER TABLE subpoenas ADD COLUMN concerns TEXT;
ALTER TABLE subpoenas ADD COLUMN questions TEXT;  -- JSON [{id, ask, cite, demand, from}]

ALTER TABLE hearing_questions ADD COLUMN cite TEXT;

CREATE TRIGGER inquiries_no_update BEFORE UPDATE ON inquiries BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER inquiries_no_delete BEFORE DELETE ON inquiries BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER inquiry_events_no_update BEFORE UPDATE ON inquiry_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER inquiry_events_no_delete BEFORE DELETE ON inquiry_events BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
