-- search_records looks up each session's outcomes and decisions; these keep
-- those lookups (and D1 rows read) proportional to the matches, not the table.
CREATE INDEX outcomes_by_session ON outcomes(session_id, created_at);
CREATE INDEX decisions_by_session ON decisions(session_id);
