-- Case packs: the code a seeker shared is never stored, only its manifest
-- (paths, line ranges, sizes, SHA-256 checksums), so the record shows exactly
-- what each counselor saw without keeping the code (or a missed secret) forever.
ALTER TABLE cases ADD COLUMN manifest TEXT;
