import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ev, makeHarness, marketFixture, pk, type Harness, type MarketFixture } from './helpers';

let h: Harness;
beforeEach(async () => {
  if (h) await h.stop();
  h = await makeHarness();
});
afterAll(async () => {
  if (h) await h.stop();
});

const T0 = 1_800_000_000;
const acct = () => pk().toBase58();

/** A market with the creator's seeded shares and Alice's 40 ABOVE shares, every token account created on chain. */
async function world() {
  const m: MarketFixture = marketFixture();
  const alice = pk().toBase58();
  const bob = pk().toBase58();
  h.ledger.add([ev.created(m)]);
  h.ledger.add([ev.trade(m, { wallet: alice, side: 'above', buy: true, usdc: 10_000_000n, shares: 40_000_000n, ts: T0 + 10, ra: 3_000_000_000n, rb: 1_000_000_000n })]);
  await h.indexer.pollOnce();
  const [seed] = await h.sql<{ seedAbove: string; seedBelow: string }[]>`SELECT seed_above, seed_below FROM liquidity_events WHERE market_id = ${m.id} AND kind = 'create'`;
  const acc = { creatorAbove: acct(), creatorBelow: acct(), alice: acct(), bob: acct() };
  // the program minted the seed to the creator and Alice's buy into her account: both transactions name the mints
  h.ledger.tokenTx([
    { address: acc.creatorAbove, mint: m.aboveMint, owner: m.creator, amount: BigInt(seed!.seedAbove) },
    { address: acc.creatorBelow, mint: m.belowMint, owner: m.creator, amount: BigInt(seed!.seedBelow) },
  ]);
  h.ledger.tokenTx([{ address: acc.alice, mint: m.aboveMint, owner: alice, amount: 40_000_000n }]);
  await h.indexer.pollOnce();
  return { m, alice, bob, acc };
}

const position = async (wallet: string, marketId: string) =>
  (await h.sql<{ side: string; shares: string; costBasisUsdc: string; realizedPnl: string }[]>`
    SELECT side, shares, cost_basis_usdc, realized_pnl FROM positions WHERE wallet = ${wallet} AND market_id = ${marketId} ORDER BY side`).map((r) => ({ ...r }));

describe('outcome shares moved by plain token transfers', () => {
  it('records nothing while token balances match the program events', async () => {
    const { m } = await world();
    const res = await h.indexer.reconcileTransfers();
    expect(res).toMatchObject({ markets: 1, discovered: 3, transfers: [] });
    expect(res.readSlot).not.toBeNull();
    expect((await h.sql`SELECT count(*)::int AS n FROM share_transfers`)[0]!.n).toBe(0);
    const accounts = await h.sql`SELECT side, owner, amount FROM outcome_token_accounts WHERE market_id = ${m.id} ORDER BY amount`;
    expect(accounts).toHaveLength(3);
  });

  it('moves the position from sender to receiver, at cost for the sender and at the pool price for the receiver', async () => {
    const { m, alice, bob, acc } = await world();
    await h.indexer.reconcileTransfers();
    // Bob creates his associated token account (names the mint), then Alice sends 10 shares with a plain Transfer
    h.ledger.tokenTx([{ address: acc.bob, mint: m.aboveMint, owner: bob, amount: 0n }]);
    h.ledger.transfer(acc.alice, acc.bob, 10_000_000n);
    await h.indexer.pollOnce();

    const res = await h.indexer.reconcileTransfers();
    expect(res.transfers.map((t) => ({ wallet: t.wallet, side: t.side, delta: t.delta })).sort((a, b) => Number(a.delta - b.delta))).toEqual([
      { wallet: alice, side: 'above', delta: -10_000_000n },
      { wallet: bob, side: 'above', delta: 10_000_000n },
    ]);
    // Alice: 30 of 40 shares left, cost 10 * 30/40, nothing realized (a transfer is not a sale)
    expect(await position(alice, m.id)).toEqual([{ side: 'above', shares: '30000000', costBasisUsdc: '7500000', realizedPnl: '0' }]);
    // Bob: 10 shares carried at the ABOVE price when it was seen, rb / (ra + rb) = 0.25
    expect(await position(bob, m.id)).toEqual([{ side: 'above', shares: '10000000', costBasisUsdc: '2500000', realizedPnl: '0' }]);

    // a second pass over the same balances writes nothing
    const again = await h.indexer.reconcileTransfers();
    expect(again.transfers).toEqual([]);
    expect((await h.sql`SELECT count(*)::int AS n FROM share_transfers`)[0]!.n).toBe(2);

    // Bob sells what he received through the program: realized against the carried cost
    h.ledger.add([ev.trade(m, { wallet: bob, side: 'above', buy: false, usdc: 3_000_000n, shares: 10_000_000n, ts: T0 + 50 })]);
    h.ledger.tokenAccounts.get(acc.bob)!.amount = 0n;
    await h.indexer.pollOnce();
    expect((await h.indexer.reconcileTransfers()).transfers).toEqual([]);
    expect(await position(bob, m.id)).toEqual([{ side: 'above', shares: '0', costBasisUsdc: '0', realizedPnl: '500000' }]);
  });

  it('waits until the program events are processed up to the balance read', async () => {
    const { m, alice, bob, acc } = await world();
    h.ledger.tokenTx([{ address: acc.bob, mint: m.aboveMint, owner: bob, amount: 0n }]);
    h.ledger.transfer(acc.alice, acc.bob, 5_000_000n);
    // Alice also bought 20 more through the program, but the indexer has not polled since
    h.ledger.add([ev.trade(m, { wallet: alice, side: 'above', buy: true, usdc: 5_000_000n, shares: 20_000_000n, ts: T0 + 60 })]);
    h.ledger.tokenAccounts.get(acc.alice)!.amount += 20_000_000n;

    const early = await h.indexer.reconcileTransfers();
    expect(early.readSlot).toBeNull(); // comparing now would book Alice's unindexed buy as a transfer
    expect((await h.sql`SELECT count(*)::int AS n FROM share_transfers`)[0]!.n).toBe(0);

    await h.indexer.pollOnce();
    const res = await h.indexer.reconcileTransfers();
    expect(res.transfers.map((t) => [t.wallet, t.delta])).toEqual(expect.arrayContaining([[alice, -5_000_000n], [bob, 5_000_000n]]));
    expect(res.transfers).toHaveLength(2);
    expect((await position(alice, m.id))[0]!.shares).toBe('55000000');
  });

  it('does not count a poll that stalled on an unreadable program transaction as caught up', async () => {
    const { m, alice, bob, acc } = await world();
    h.ledger.tokenTx([{ address: acc.bob, mint: m.aboveMint, owner: bob, amount: 0n }]);
    const buy = h.ledger.add([ev.trade(m, { wallet: alice, side: 'above', buy: true, usdc: 5_000_000n, shares: 20_000_000n, ts: T0 + 70 })]);
    h.ledger.tokenAccounts.get(acc.alice)!.amount += 20_000_000n;
    h.ledger.transfer(acc.alice, acc.bob, 5_000_000n);
    h.ledger.unavailable.add(buy);
    expect((await h.indexer.pollOnce()).stalled).toBe(true);
    expect((await h.indexer.reconcileTransfers()).readSlot).toBeNull();
    expect((await h.sql`SELECT count(*)::int AS n FROM share_transfers`)[0]!.n).toBe(0);

    h.ledger.unavailable.delete(buy);
    await h.indexer.pollOnce();
    const res = await h.indexer.reconcileTransfers();
    expect(res.transfers.map((t) => [t.wallet, t.delta]).sort()).toEqual([[alice, -5_000_000n], [bob, 5_000_000n]].sort());
  });

  it('does not compare a market while one of its token accounts may still be unknown', async () => {
    const { m, bob, acc } = await world();
    await h.indexer.reconcileTransfers();
    const created = h.ledger.tokenTx([{ address: acc.bob, mint: m.aboveMint, owner: bob, amount: 0n }]);
    h.ledger.transfer(acc.alice, acc.bob, 10_000_000n);
    h.ledger.unavailable.add(created); // the node cannot return the account creation yet
    await h.indexer.pollOnce();

    const blind = await h.indexer.reconcileTransfers();
    // without Bob's account, Alice would look like she gave 10 shares to nobody: nothing is written
    expect(blind.transfers).toEqual([]);
    expect((await h.sql`SELECT count(*)::int AS n FROM share_transfers`)[0]!.n).toBe(0);

    h.ledger.unavailable.delete(created);
    const res = await h.indexer.reconcileTransfers();
    expect(res.transfers).toHaveLength(2);
    expect(res.discovered).toBe(1);
  });

  it('follows a token account whose owner changed', async () => {
    const { m, alice, bob, acc } = await world();
    await h.indexer.reconcileTransfers();
    // Alice hands her whole token account to Bob (SetAuthority changes the owner; no mint named, no program event)
    h.ledger.tokenAccounts.get(acc.alice)!.owner = bob;
    h.ledger.headSlot++;
    await h.indexer.pollOnce();
    const res = await h.indexer.reconcileTransfers();
    expect(res.transfers.map((t) => [t.wallet, t.delta]).sort()).toEqual([[alice, -40_000_000n], [bob, 40_000_000n]].sort());
    const owner = await h.sql`SELECT owner FROM outcome_token_accounts WHERE address = ${acc.alice}`;
    expect(owner[0]!.owner).toBe(bob);
    expect(await position(alice, m.id)).toEqual([{ side: 'above', shares: '0', costBasisUsdc: '0', realizedPnl: '0' }]);
  });
});

describe('parseTokenAccount', () => {
  it('reads mint, owner and amount of a classic SPL token account and rejects anything else', async () => {
    const { TOKEN_PROGRAM_ID } = await import('@groundgraph/sdk');
    const { parseTokenAccount } = await import('../src/source');
    const mint = pk();
    const owner = pk();
    const data = Buffer.alloc(165);
    mint.toBuffer().copy(data, 0);
    owner.toBuffer().copy(data, 32);
    data.writeBigUInt64LE(28_390_933n, 64);
    // the classic token program id, spelled out: a typo here once made every live account read as closed
    expect(TOKEN_PROGRAM_ID.toBase58()).toBe('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
    expect(parseTokenAccount(TOKEN_PROGRAM_ID, data)).toEqual({ mint: mint.toBase58(), owner: owner.toBase58(), amount: 28_390_933n });
    expect(parseTokenAccount(pk(), data)).toBeNull(); // not owned by the token program
    expect(parseTokenAccount(TOKEN_PROGRAM_ID, data.subarray(0, 82))).toBeNull(); // a mint, not an account
  });
});
