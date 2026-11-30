/**
 * Outcome shares that move outside the program. A wallet can send ABOVE or BELOW tokens to another wallet with a plain
 * SPL transfer; no program event is emitted, so positions built from events alone would be wrong for both wallets.
 *
 * 1. Discover: every token account of a market's outcome mints was created by a transaction that names the mint
 *    (InitializeAccount, the associated token account program, or the program minting into it), so the mint's own
 *    signature history lists them all. New signatures are read once; the token balances in their metadata name the
 *    accounts. This needs no getProgramAccounts scan of the token program, which public RPCs limit or refuse (the
 *    devnet one aborts the scan for busy mints, mainnet ones do not offer it).
 * 2. Read: the balances and owners of all known accounts, with the RPC context slot S of the read.
 * 3. Compare, once the indexer has processed every program transaction up to S: per owner and side, what the accounts
 *    hold minus what the events up to S add up to is recorded as a share transfer (store.applyBalanceSnapshot).
 *
 * A program event up to S that is ingested only later (a gap the poller fills afterwards) is corrected by the next read:
 * the difference is measured again from all rows, so share counts always converge to the token balances.
 */
import { getState, setState, type Sql } from '@groundgraph/db';
import type { Logger } from '@groundgraph/svc-core';
import type { Side } from './positions';
import type { ChainSource, SigInfo } from './source';
import { addOutcomeAccounts, applyBalanceSnapshot, listOutcomeAccounts, listTransferTargets, type BalanceRead, type TransferTarget } from './store';

const MINT_CURSOR_PREFIX = 'indexer:mint:';
const PAGE = 100;
/** a mint with more new signatures than this in one pass is caught up over several passes */
const MAX_PAGES = 50;

export interface TransferDeps {
  sql: Sql;
  source: ChainSource;
  log: Logger;
  now: () => Date;
  /** keep watching markets this long after they resolved */
  resolvedWithinSecs: number;
}

export interface TransferResult {
  markets: number;
  discovered: number;
  /** null when the comparison was skipped because the indexer had not processed up to the read slot */
  readSlot: number | null;
  transfers: { marketId: string; wallet: string; side: Side; delta: bigint }[];
}

/** New signatures of `address` since the stored cursor, oldest first; complete is false when the page cap was hit. */
async function newSignatures(source: ChainSource, address: string, until: string | undefined): Promise<{ sigs: SigInfo[]; complete: boolean }> {
  const out: SigInfo[] = [];
  let before: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await source.getAddressSignatures(address, { ...(before ? { before } : {}), ...(until ? { until } : {}), limit: PAGE });
    out.push(...batch);
    if (batch.length < PAGE) return { sigs: out.reverse(), complete: true };
    before = batch[batch.length - 1]!.signature;
  }
  return { sigs: out.reverse(), complete: false };
}

/**
 * Step 1 for one market. `complete` is false when some account may still be unknown (a transaction the node could not
 * return yet, or more history than one pass reads); the market's balances are then not compared in this pass, because
 * a holder whose account is unknown would look like a wallet that sent its shares away.
 */
export async function discoverAccounts(d: Pick<TransferDeps, 'sql' | 'source'>, m: TransferTarget): Promise<{ found: number; complete: boolean }> {
  let found = 0;
  let complete = true;
  const side: Record<string, Side> = { [m.aboveMint]: 'above', [m.belowMint]: 'below' };
  const mints = new Set([m.aboveMint, m.belowMint]);
  for (const mint of mints) {
    const key = MINT_CURSOR_PREFIX + mint;
    const cursor = await getState<{ signature: string }>(d.sql, key);
    const page = await newSignatures(d.source, mint, cursor?.signature);
    if (!page.complete) {
      // walk the oldest unread part first next time: do not move the cursor past history that was not read
      complete = false;
      continue;
    }
    for (const s of page.sigs) {
      if (!s.failed) {
        const accounts = await d.source.getTxTokenAccounts(s.signature, mints);
        if (accounts === null) {
          complete = false; // the node does not have it yet: retry from here next time
          break;
        }
        found += await addOutcomeAccounts(
          d.sql,
          accounts.map((a) => ({ address: a.address, marketId: m.id, side: side[a.mint]! })),
        );
      }
      await setState(d.sql, key, { signature: s.signature, slot: s.slot });
    }
  }
  return { found, complete };
}

/**
 * One pass over every watched market. `synced()` is the highest slot up to which every program transaction has been
 * processed; the comparison only runs when it has reached the slot of the balance read, otherwise nothing is written.
 */
export async function reconcileTransfers(d: TransferDeps, synced: () => Promise<number>): Promise<TransferResult> {
  const targets = await listTransferTargets(d.sql, d.now(), d.resolvedWithinSecs);
  const res: TransferResult = { markets: targets.length, discovered: 0, readSlot: null, transfers: [] };
  if (targets.length === 0) return res;
  const ready: TransferTarget[] = [];
  for (const m of targets) {
    const r = await discoverAccounts(d, m);
    res.discovered += r.found;
    if (r.complete) ready.push(m);
    else d.log.warn({ market: m.id }, 'outcome token accounts not fully discovered yet; balances of this market are compared on a later pass');
  }

  const accounts = await listOutcomeAccounts(d.sql, targets.map((m) => m.id));
  if (accounts.length === 0) return res;
  const read = await d.source.getTokenAccounts(accounts.map((a) => a.address));
  const syncedSlot = await synced();
  if (syncedSlot < read.slot) {
    d.log.debug({ readSlot: read.slot, syncedSlot }, 'share transfer check postponed: events not processed up to the read slot');
    return res;
  }
  res.readSlot = read.slot;
  const byMarket = new Map<string, BalanceRead[]>();
  for (const a of accounts) {
    const acc = read.accounts.get(a.address) ?? null;
    const reads = byMarket.get(a.marketId) ?? [];
    reads.push({ address: a.address, side: a.side, owner: acc?.owner ?? null, amount: acc?.amount ?? 0n });
    byMarket.set(a.marketId, reads);
  }
  for (const m of ready) {
    const reads = byMarket.get(m.id);
    if (!reads) continue;
    const written = await applyBalanceSnapshot(d.sql, m, reads, read.slot);
    for (const w of written) res.transfers.push({ marketId: m.id, ...w });
  }
  if (res.transfers.length > 0) d.log.info({ transfers: res.transfers.length, slot: read.slot }, 'recorded outcome share transfers');
  return res;
}
