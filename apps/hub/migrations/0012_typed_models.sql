-- Counselors whose model id the owner typed in by hand, for a model the
-- provider's list doesn't show (yet). Their model isn't checked against the
-- runner's list, which may not know it.
ALTER TABLE counselor_configs ADD COLUMN typed INTEGER NOT NULL DEFAULT 0;
