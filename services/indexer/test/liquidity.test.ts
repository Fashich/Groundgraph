import { quoteAddLiquidity } from '@groundgraph/sdk';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { dropTransactions } from '../src/store';
import { chainMarket, ev, makeHarness, marketFixture, pk, waitFor, type Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
  if (h) await h.stop();
  h = await makeHarness();
});
afterAll(async () => {
  if (h) await h.stop();
});

const T0 = 1_800_000_000;
// pool after the trade below: the creator's 1000 LP tokens, ABOVE at 25 cents
const RA = 3_000_000_000n;
const RB = 1_000_000_000n;
const FEE0 = 30_000_000n;

/** A market with fees in its pool, then Bob deposits 330 USDC. */
async function world() {
  const m = marketFixture();
  const alice = pk().toBase58();
  const bob = pk().toBase58();
  h.ledger.add([ev.created(m)]);
  h.ledger.add([ev.trade(m, { wallet: alice, side: 'above', buy: true, usdc: 10_000_000n, shares: 40_000_000n, fee: FEE0, ts: T0 + 10, ra: RA, rb: RB })]);
  const pool = { ra: RA, rb: RB, feePool: FEE0, lpSupply: m.liquidity };
  const q = quoteAddLiquidity({ reserveAbove: RA, reserveBelow: RB }, FEE0, m.liquidity, 330_000_000n);
  h.ledger.add([ev.added(m, bob, pool, 330_000_000n, T0 + 20)]);
  await h.indexer.pollOnce();
  return { m, alice, bob, q };
}

const lp = async (marketId: string) =>
  Object.fromEntries(
    (await h.sql<{ wallet: string; lpTokens: string; feesEarned: string }[]>`SELECT wallet, lp_tokens, fees_earned FROM lp_positions WHERE market_id = ${marketId}`).map(
      (r) => [r.wallet, { lp: r.lpTokens, fees: r.feesEarned }],
    ),
  );

describe('deposits into an open pool (LiquidityAdded)', () => {
  it('records the deposit, mints LP tokens and books the returned shares at the pool price', async () => {
    const { m, bob, q } = await world();
    // ABOVE is the larger reserve at 25 cents, so the pool keeps it all and returns BELOW tokens
    expect(q.sharesAbove).toBe(0n);
    expect(q.sharesBelow).toBeGreaterThan(0n);
    const [row] = await h.sql`SELECT kind, lp_amount, usdc, seed_above, seed_below, p0_bps, fee_in FROM liquidity_events WHERE wallet = ${bob}`;
    expect(row).toEqual({
      kind: 'add', lpAmount: q.lpOut.toString(), usdc: '330000000', seedAbove: '0', seedBelow: q.sharesBelow.toString(), p0Bps: 2500, feeIn: q.feeIn.toString(),
    });
    const [mk] = await h.sql`SELECT reserve_above, reserve_below FROM markets WHERE id = ${m.id}`;
    expect(mk).toEqual({ reserveAbove: q.poolAfter.reserveAbove.toString(), reserveBelow: q.poolAfter.reserveBelow.toString() });
    // BELOW at 75 cents: the returned tokens are a position at that price, not a gain
    const pos = await h.sql`SELECT side, shares, cost_basis_usdc, realized_pnl FROM positions WHERE wallet = ${bob} AND market_id = ${m.id}`;
    expect(pos.map((p) => ({ ...p }))).toEqual([
      { side: 'below', shares: q.sharesBelow.toString(), costBasisUsdc: ((q.sharesBelow * 7_500n) / 10_000n).toString(), realizedPnl: '0' },
    ]);
    expect((await lp(m.id))[bob]!.lp).toBe(q.lpOut.toString());
    // a deposit counts against the daily limit
    const [spent] = await h.sql`SELECT spent_today FROM user_settings WHERE wallet = ${bob}`;
    expect(spent!.spentToday).toBe('330000000');
    // the depositor's live channel hears about it
    await waitFor(() => h.published.some((p) => p.message.data.kind === 'liquidity'));
    const msg = h.published.find((p) => p.message.data.kind === 'liquidity')!;
    expect(msg.channel).toContain(bob);
    expect(msg.message.data).toMatchObject({ marketId: m.id, isAdd: true, lpAmount: q.lpOut.toString(), usdc: '330000000' });
  });

  it('fees earned: the creator keeps the fees from before the deposit, later fees split by LP tokens', async () => {
    const { m, bob, q } = await world();
    const supply = m.liquidity + q.lpOut;
    // the account mirror brings the fee pool: what it was plus Bob's top up
    const pool1 = FEE0 + q.feeIn;
    h.ledger.markets.set(m.id, chainMarket(m, { ra: q.poolAfter.reserveAbove, rb: q.poolAfter.reserveBelow, sets: m.liquidity + q.intoSets, feePool: pool1 }));
    await h.indexer.reconcile();
    let got = await lp(m.id);
    expect(got[m.creator]!.fees).toBe(((pool1 * m.liquidity) / supply).toString());
    expect(BigInt(got[m.creator]!.fees)).toBeGreaterThanOrEqual(FEE0 - 1n);
    expect(BigInt(got[m.creator]!.fees)).toBeLessThanOrEqual(FEE0);
    expect(got[bob]!.fees).toBe('0'); // a fresh depositor has earned nothing yet

    // 12 USDC more fees after the deposit
    const pool2 = pool1 + 12_000_000n;
    h.ledger.markets.set(m.id, chainMarket(m, { ra: q.poolAfter.reserveAbove, rb: q.poolAfter.reserveBelow, sets: m.liquidity + q.intoSets, feePool: pool2 }));
    await h.indexer.reconcile();
    got = await lp(m.id);
    const bobFees = (pool2 * q.lpOut) / supply - q.feeIn;
    expect(got[bob]!.fees).toBe(bobFees.toString());
    // the 12 USDC split by LP tokens, within the rounding of each side
    const split = (12_000_000n * q.lpOut) / supply;
    expect(bobFees - split).toBeLessThanOrEqual(1n);
    expect(split - bobFees).toBeLessThanOrEqual(1n);
    expect(BigInt(got[m.creator]!.fees) + bobFees).toBeLessThanOrEqual(FEE0 + 12_000_000n);
    expect(BigInt(got[m.creator]!.fees) + bobFees).toBeGreaterThanOrEqual(FEE0 + 12_000_000n - 2n);

    // settlement and exits do not change what was earned
    h.ledger.add([ev.settled(m, 'above')]);
    h.ledger.add([ev.liquidity(m, bob, q.lpOut, 123_000_000n, false)]);
    h.ledger.markets.set(m.id, chainMarket(m, { status: 'settled', outcome: 'above', feePool: pool2, lpClaim: 400_000_000n }));
    await h.indexer.pollOnce();
    await h.indexer.reconcile();
    const after = await lp(m.id);
    expect(after[bob]).toEqual({ lp: '0', fees: bobFees.toString() });
    expect(after[m.creator]!.fees).toBe(got[m.creator]!.fees);
  });

  it('expected token balances include the returned shares, so no transfer is invented', async () => {
    const { m, bob, q } = await world();
    const acc = pk().toBase58();
    h.ledger.tokenTx([{ address: acc, mint: m.belowMint, owner: bob, amount: q.sharesBelow }]);
    await h.indexer.pollOnce();
    const res = await h.indexer.reconcileTransfers();
    expect(res.readSlot).not.toBeNull();
    expect(res.transfers.filter((t) => t.wallet === bob)).toEqual([]);
  });

  it('a replay changes nothing and a dropped deposit is removed with its fees share', async () => {
    const { m, bob, q } = await world();
    h.ledger.markets.set(m.id, chainMarket(m, { feePool: FEE0 + q.feeIn + 5_000_000n }));
    await h.indexer.reconcile();
    const before = await lp(m.id);
    await h.indexer.pollOnce();
    expect(await lp(m.id)).toEqual(before);

    const sig = (await h.sql`SELECT tx_sig FROM liquidity_events WHERE wallet = ${bob}`)[0]!.txSig as string;
    // the drop itself, without the account read that normally follows it (that read can fail), recomputes the shares
    await dropTransactions(h.sql, [sig]);
    const after = await lp(m.id);
    expect(after[bob]).toBeUndefined();
    // the creator is again the only provider and is credited with the whole pool
    expect(after[m.creator]!.fees).toBe((FEE0 + q.feeIn + 5_000_000n).toString());
    expect((await h.sql`SELECT count(*)::int AS n FROM positions WHERE wallet = ${bob}`)[0]!.n).toBe(0);
  });
});
