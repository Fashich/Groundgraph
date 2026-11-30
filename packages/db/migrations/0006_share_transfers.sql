-- Outcome shares moved outside the program (wallet to wallet SPL transfers). Idempotent (safe to re-apply).
-- Program events alone cannot see these: the indexer finds every token account of a market's ABOVE and BELOW mints
-- (each one was created by a transaction that names the mint), reads their balances and records the difference
-- between what an owner holds and what the program events add up to as a share transfer (services/indexer, transfers.ts).

-- Token accounts of outcome mints, with the owner and balance of the last read.
CREATE TABLE IF NOT EXISTS outcome_token_accounts (
  address       text PRIMARY KEY,
  market_id     text NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  side          text NOT NULL CHECK (side IN ('above','below')),
  owner         text,                              -- null until the first balance read, or once the account is closed
  amount        numeric NOT NULL DEFAULT 0,        -- base units (6 dp)
  read_slot     bigint,
  discovered_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outcome_token_accounts_market_idx ON outcome_token_accounts(market_id);

-- One row per detected change: delta > 0 shares arrived, delta < 0 shares left. price is the ABOVE price (0..1) of the
-- pool when the change was detected; arriving shares are carried at the price of their side, leaving shares release
-- their cost without a realized result (a transfer is not a sale).
CREATE TABLE IF NOT EXISTS share_transfers (
  id        bigserial PRIMARY KEY,
  wallet    text NOT NULL,
  market_id text NOT NULL REFERENCES markets(id) ON DELETE CASCADE,
  side      text NOT NULL CHECK (side IN ('above','below')),
  delta     numeric NOT NULL,                      -- base units (6 dp), signed
  price     numeric NOT NULL,                      -- ABOVE price 0..1 at detection
  slot      bigint NOT NULL,                       -- slot of the balance read
  ts        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (wallet, market_id, side, slot)
);
CREATE INDEX IF NOT EXISTS share_transfers_market_wallet_idx ON share_transfers(market_id, wallet);
