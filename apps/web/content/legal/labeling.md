# Labeling Policy

version: 2026-10-01
updated: Nov 29, 2026
read: 4 min read

Groundgraph labels wallets from public Solana data. This policy says what a label means, what we never do with it, how to dispute or hide one, how quickly we answer, and how long we keep the data behind it.

## What a label is
Every scored wallet gets a score from 0 to 100, built from five parts that the wallet panel shows: links to large wallets, entry timing, hit rate, position in the wallet graph and lead time before price moves. A wallet is flagged as smart money only when its score passes the model's threshold and it has at least 5 eligible entries and 3 resolved positions, and the threshold never flags more than 15% of active wallets. A label describes the past on-chain behavior of an address. It is a statistical estimate that can be wrong, late or gamed, and it is not advice.

## What we never do
We never attach a name, an email address, a location or any other identity to a wallet, and we never use off-chain data to score one. We never sell labels or scores. "Linked to a multi-wallet cluster" comes only from on-chain funding links between addresses, not from guesses about who owns them.

## How to dispute or hide a label
Open "Dispute a wallet flag" in the footer and send a message from the wallet in question. Signing in with that wallet proves you control it, so nobody can dispute, hide or delete another wallet's label. A wallet can send up to 5 disputes a day. A request to hide your own label is always granted; you do not need to show that the label is wrong. A request to correct a label is reviewed against the data.

## Decisions
Each dispute ends in one of four decisions, shown with the reviewer's note under "Your disputes" in the same dialog. Label hidden: the wallet disappears from the radar graph and the flagged lists, its wallet panel shows no score or reasons, and it no longer counts towards any market's radar estimate. Label kept: the label stays and the note explains why. More detail needed: the note says what is missing, and you can send a new dispute. Data deleted: the label is hidden and the app data tied to the wallet is deleted, as described below.

## What deletion removes and keeps
Deletion removes the wallet's watchlist, the wallets it tracks, other wallets' tracking of it, its activity log, its sessions and its settings. A trading break that is still running is kept until it ends, so a deletion can never shorten a break. We keep the record of your Terms acceptance as proof of consent, the dispute record itself, and trades and positions mirrored from the public chain, which markets need to settle and which anyone can read on-chain. Scores rebuilt from public data stay hidden and are never served again.

## Response times
Every dispute is recorded at once and shows as open in your dialog. We decide within 14 days. The operator is alerted automatically when a dispute has waited 7 days. Groundgraph runs on devnet and is maintained by a small team, so these are the times we hold ourselves to, not a contractual service level.

## How long we keep data
Hourly scores are kept for 14 days, then one score per day for 365 days; each wallet's latest score is kept for as long as it is shown or hidden. Decided disputes and the activity log are deleted 365 days after the fact; an open dispute is kept until it is decided. Sessions are deleted once they expire, and sign-in requests expire after 5 minutes. Terms acceptance records are kept while the service runs.

## Showing a label again
If you hid your label and want it back, send another dispute from the same wallet asking for it.
