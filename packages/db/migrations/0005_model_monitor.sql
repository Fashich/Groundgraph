-- Model monitoring (services/scorer/scorer/monitor.py). Idempotent (safe to re-apply). Never edits earlier migrations.
-- The scorer appends one row per rolling window every night; the keeper exports the latest rows to Prometheus.
--   live calibration: Groundgraph markets settled in the window, radar and pool price 24 hours before settlement.
--                     Brier and ECE use the markets whose radar was ready then (n_ready of n_settled).
--   drift:            population stability index of each head feature on the latest scored snapshot against the
--                     held out test snapshots of the model in use (psi per feature, psi_max the largest).
CREATE TABLE IF NOT EXISTS model_monitor (
  id            bigserial PRIMARY KEY,
  run_at        timestamptz NOT NULL DEFAULT now(),
  data_source   text NOT NULL,                     -- wallet data label: 'helius-mainnet' | 'demo-synthetic'
  model_version text NOT NULL,
  window_days   integer NOT NULL,
  n_settled     integer NOT NULL,
  n_ready       integer NOT NULL,
  brier_radar   numeric,
  brier_market  numeric,
  ece_radar     numeric,
  ece_market    numeric,
  brier_diff_ci jsonb,                             -- [low, high] 95% interval of Brier radar - Brier market, null below 20 markets
  calibration   jsonb NOT NULL DEFAULT '[]',       -- [{bin, predicted, observed, n}]
  drift_as_of   timestamptz,
  psi           jsonb NOT NULL DEFAULT '{}',       -- {feature: psi}
  psi_max       numeric,
  drift_n       integer                            -- active wallets in the snapshot the PSI was measured on
);
CREATE INDEX IF NOT EXISTS model_monitor_latest_idx ON model_monitor(data_source, window_days, run_at DESC);
