-- Outcome records: how a council's counsel turned out, recorded by the seeker
-- (record_outcome) or the owner (panel). Still append-only: a later outcome
-- for the same session adds to the story instead of replacing it.
ALTER TABLE outcomes ADD COLUMN verdict TEXT;      -- helped | partly | no_help | misleading
ALTER TABLE outcomes ADD COLUMN followed TEXT;     -- yes | partly | no
ALTER TABLE outcomes ADD COLUMN credit TEXT;       -- JSON array of counselor ids whose advice proved right
ALTER TABLE outcomes ADD COLUMN recorded_by TEXT;  -- seeker name, or "owner"
ALTER TABLE decisions ADD COLUMN recorded_by TEXT;
