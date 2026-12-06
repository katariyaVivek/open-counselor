-- Follow-up rounds: the seeker comes back with the evidence the council asked
-- for and the council takes another pass. Each follow-up is a new row (one per
-- round); like cases, any code shared is never stored, only its manifest.
CREATE TABLE follow_ups (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  round       INTEGER NOT NULL,   -- 2, 3, ...
  created_at  TEXT NOT NULL,
  seeker      TEXT NOT NULL,
  brief_json  TEXT NOT NULL,      -- {evidence, notes, question} after redaction
  redactions  TEXT NOT NULL,      -- JSON array of redaction findings
  manifest    TEXT,               -- PackManifest of code shared this round
  council     TEXT NOT NULL,      -- JSON array of counselor ids asked this round
  UNIQUE (session_id, round)
);

CREATE TRIGGER follow_ups_no_update BEFORE UPDATE ON follow_ups BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
CREATE TRIGGER follow_ups_no_delete BEFORE DELETE ON follow_ups BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
