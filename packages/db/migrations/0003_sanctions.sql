-- Sanctions screening. Idempotent (safe to re-apply). Never edits earlier migrations.

-- Solana addresses on the OFAC Specially Designated Nationals (SDN) list. The keeper replaces the rows of a list from
-- the official SDN.XML every day (OFAC_SDN_URL); the API refuses sign-in, view sessions, transactions and Blinks for
-- these addresses, and drops existing sessions of a wallet once it is listed.
CREATE TABLE IF NOT EXISTS sanctioned_addresses (
  address    text PRIMARY KEY,                     -- base58 Solana address
  list       text NOT NULL,                        -- 'ofac-sdn'
  entry_uid  integer NOT NULL,                     -- <sdnEntry><uid> on the published list
  id_type    text NOT NULL,                        -- <idType>, e.g. 'Digital Currency Address - SOL'
  published  date NOT NULL,                        -- <Publish_Date> of the list version the row came from
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Seed: the Solana addresses on the SDN list published 2026-11-23, so screening works from the first boot even when
-- the keeper cannot reach the Treasury site. The keeper's daily refresh replaces these rows (and removes delisted ones).
INSERT INTO sanctioned_addresses (address, list, entry_uid, id_type, published) VALUES
  ('42RLPACwZPx3vYYmxSueqsogfynBDqXK298EDsNoyoHi', 'ofac-sdn', 56360, 'Digital Currency Address - SOL', '2026-11-23'),
  ('Fc1EwQUZyTEagaDvA1utHXCcZNyG1x2PLt2DfNu1cJdH', 'ofac-sdn', 57978, 'Digital Currency Address - SOL', '2026-11-23'),
  ('FuCC7GoYwt5TsNTjWL23Xx9UKCvC18chjMEFPL3vJDCC', 'ofac-sdn', 57978, 'Digital Currency Address - SOL', '2026-11-23'),
  ('6wjqWWra8ombzaw6VHrG5xpQ972jCYF6bbHiFCbWmr4U', 'ofac-sdn', 58287, 'Digital Currency Address - SOL', '2026-11-23')
ON CONFLICT (address) DO NOTHING;
