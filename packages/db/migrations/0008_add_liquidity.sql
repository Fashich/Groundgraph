-- Deposits into open pools (add_liquidity). Idempotent (safe to re-apply).
-- liquidity_events rows of kind 'add' reuse the creation columns: seed_above / seed_below hold the outcome tokens the
-- pool did not keep and sent back to the depositor, p0_bps the ABOVE price (bps) right after the deposit, at which those
-- tokens are carried in the depositor's position. fee_in is the part of the deposit that topped up the fee pool, so fees
-- earned before the deposit are not counted as the depositor's:
--   lp_positions.fees_earned = floor(fee_pool * minted_by_wallet / minted_total) - fee_in paid by the wallet
-- where minted counts LP tokens from create and add rows (exits never change it, so the figure is stable after
-- settlement, when the fee pool is frozen into the LP claim).
ALTER TABLE liquidity_events ADD COLUMN IF NOT EXISTS fee_in numeric NOT NULL DEFAULT 0;
