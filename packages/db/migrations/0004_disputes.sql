-- Dispute decisions (labeling policy, apps/web/content/legal/labeling.md). Idempotent (safe to re-apply).
--   open            received, not decided yet
--   info_requested  the reviewer needs more detail (the note says what); the wallet can send another dispute
--   hidden          upheld: the wallet's label is hidden everywhere (wallets.label_hidden)
--   kept            reviewed and the label stays; the note says why
--   deleted         the label is hidden and the app data tied to the wallet is deleted (see deleteWalletData)
ALTER TABLE flag_disputes ADD COLUMN IF NOT EXISTS note        text;
ALTER TABLE flag_disputes ADD COLUMN IF NOT EXISTS resolved_at timestamptz;
ALTER TABLE flag_disputes DROP CONSTRAINT IF EXISTS flag_disputes_status_check;
ALTER TABLE flag_disputes ADD CONSTRAINT flag_disputes_status_check CHECK (status IN ('open','info_requested','hidden','kept','deleted'));
CREATE INDEX IF NOT EXISTS flag_disputes_wallet_idx ON flag_disputes(wallet, created_at DESC);
CREATE INDEX IF NOT EXISTS flag_disputes_open_idx ON flag_disputes(created_at) WHERE status = 'open';
