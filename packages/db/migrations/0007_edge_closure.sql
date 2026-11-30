-- Post-publication edge decay (services/scorer/scorer/monitor.py). Idempotent (safe to re-apply).
-- For markets whose radar was first shown with an edge of at least 3 cents inside the window: the share of the gap
-- between radar and pool price that the pool price closed 1, 6 and 24 hours later. Copy trading or front running of
-- the published signal shows up as a fast closure.
--   [{hours, n, median, mean}]
ALTER TABLE model_monitor ADD COLUMN IF NOT EXISTS edge_closure jsonb NOT NULL DEFAULT '[]';
