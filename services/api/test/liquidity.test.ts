import { applySlippage, idlInstruction, lpPayout, quoteAddLiquidity } from '@groundgraph/sdk';
import { PROGRAM_ID } from '@groundgraph/svc-core';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { b64tx, makeHarness, seedMarket, signIn, viewIn, type Harness } from './helpers';

let h: Harness;
beforeAll(async () => {
  h = await makeHarness({ env: { ADD_LIQUIDITY: 'true' } });
});
afterAll(async () => {
  await h.close();
});

const U = (usdc: number) => BigInt(Math.round(usdc * 1e6));
const post = (url: string, cookie: string | undefined, payload: unknown, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'POST', url, headers: { ...(cookie ? { cookie } : {}), ...headers }, payload: payload as never });
const get = (url: string, cookie?: string) => h.app.inject({ url, headers: cookie ? { cookie } : {} });

/** The program instruction of a built transaction: its 8 byte discriminator and the u64 arguments after it. */
function programIx(b64: string) {
  const tx = VersionedTransaction.deserialize(b64tx(b64));
  const keys = tx.message.staticAccountKeys;
  const ix = tx.message.compiledInstructions.find((i) => keys[i.programIdIndex]!.equals(PROGRAM_ID))!;
  const data = Buffer.from(ix.data);
  const args: bigint[] = [];
  for (let o = 8; o + 8 <= data.length; o += 8) args.push(data.readBigUInt64LE(o));
  return { disc: data.subarray(0, 8).toString('hex'), args, accounts: ix.accountKeyIndexes.map((k) => keys[k]!.toBase58()) };
}
const disc = (name: string) => Buffer.from(idlInstruction(name).discriminator).toString('hex');

type Seeded = Awaited<ReturnType<typeof seedMarket>>;
/** An open pool with fees in it: ABOVE at 25 cents, 30 USDC of fees, the creator's 1000 LP tokens. */
async function poolWithFees(o: Parameters<typeof seedMarket>[1] = {}): Promise<Seeded> {
  const m = await seedMarket(h, o);
  const chain = { ...m.chain, reserveAbove: U(3000), reserveBelow: U(1000), feePool: U(30) };
  h.chain.markets.set(m.id, chain);
  h.chain.supplies.set(m.chain.lpMint, U(1000));
  return { ...m, chain };
}

beforeEach(() => {
  h.chain.simResult = { err: null, logs: [] };
  h.chain.defaultBalance = 100_000_000_000n;
});

describe('GET /markets/:id/lp-quote', () => {
  it('is the program math on the on-chain pool and LP supply', async () => {
    const m = await poolWithFees();
    const r = await get(`/markets/${m.id}/lp-quote?amount=${U(330)}&slippageBps=50`);
    expect(r.statusCode).toBe(200);
    const q = quoteAddLiquidity({ reserveAbove: U(3000), reserveBelow: U(1000) }, U(30), U(1000), U(330));
    expect(r.json()).toEqual({
      marketId: m.id,
      usdcIn: U(330).toString(),
      intoSets: q.intoSets.toString(),
      feeIn: q.feeIn.toString(),
      lpOut: q.lpOut.toString(),
      minLpOut: applySlippage(q.lpOut, 50).toString(),
      slippageBps: 50,
      sharesAbove: '0',
      sharesBelow: q.sharesBelow.toString(),
      priceAbove: 0.25,
      poolShareAfter: Number((q.lpOut * 1_000_000n) / (U(1000) + q.lpOut)) / 1_000_000,
      warnings: [],
    });
    // 30 of the 330 USDC fall to the fee pool the earlier provider earned (30 / 3030 of the deposit, rounded up)
    expect(q.feeIn).toBeGreaterThan(U(3.2));
    expect(q.feeIn).toBeLessThan(U(3.3));
  });

  it('counts the LP tokens the session wallet already holds and warns like a buy quote', async () => {
    const m = await poolWithFees();
    const s = await signIn(h);
    h.chain.balances.set(`${s.wallet}:${m.chain.lpMint}`, U(1000)); // as much as the creator
    h.chain.balances.set(`${s.wallet}:${m.chain.collateralMint}`, U(100));
    const r = await get(`/markets/${m.id}/lp-quote?amount=${U(50)}`, s.cookie);
    const q = quoteAddLiquidity({ reserveAbove: U(3000), reserveBelow: U(1000) }, U(30), U(1000), U(50));
    expect(r.json().poolShareAfter).toBe(Number(((U(1000) + q.lpOut) * 1_000_000n) / (U(1000) + q.lpOut)) / 1_000_000);
    expect(r.json().warnings).toEqual(['large_vs_balance']);
  });

  it('refuses what the program refuses', async () => {
    const m = await poolWithFees();
    expect((await get(`/markets/${m.id}/lp-quote?amount=${U(0.5)}`)).json().error.code).toBe('below_min_trade');
    h.chain.supplies.delete(m.chain.lpMint);
    expect((await get(`/markets/${m.id}/lp-quote?amount=${U(5)}`)).json().error.code).toBe('not_found');
    const closed = await poolWithFees({ tradingEndInSecs: -10 });
    expect((await get(`/markets/${closed.id}/lp-quote?amount=${U(5)}`)).json().error.code).toBe('market_closed');
    const settled = await poolWithFees({ status: 'settled', outcome: 'above' });
    expect((await get(`/markets/${settled.id}/lp-quote?amount=${U(5)}`)).json().error.code).toBe('market_closed');
  });
});

describe('POST /tx/add-liquidity', () => {
  it('builds add_liquidity with min_lp_out from the quote and idempotent token accounts', async () => {
    const m = await poolWithFees();
    const s = await signIn(h);
    const r = await post('/tx/add-liquidity', s.cookie, { marketId: m.id, amount: U(330).toString(), slippageBps: 100 });
    expect(r.statusCode).toBe(200);
    const q = quoteAddLiquidity({ reserveAbove: U(3000), reserveBelow: U(1000) }, U(30), U(1000), U(330));
    const ix = programIx(r.json().transaction);
    expect(ix.disc).toBe(disc('add_liquidity'));
    expect(ix.args).toEqual([U(330), applySlippage(q.lpOut, 100)]);
    expect(ix.accounts[0]).toBe(s.wallet);
    expect(ix.accounts).toContain(m.chain.lpMint);
    expect(r.json().summary).toMatch(/^Add \$330\.00 of liquidity: about [\d,.]+ LP tokens plus [\d,.]+ BELOW shares \(the price does not move\)$/);
  });

  it('counts against the daily limit and respects a break, the geofence and a pause', async () => {
    const m = await poolWithFees();
    const s = await signIn(h);
    await h.app.inject({ method: 'PUT', url: '/me/settings', headers: { cookie: s.cookie }, payload: { dailyLimitUsdc: U(100).toString(), sessionReminder: false } });
    expect((await post('/tx/add-liquidity', s.cookie, { marketId: m.id, amount: U(70).toString() })).statusCode).toBe(200);
    // the 70 are reserved until the indexer confirms the deposit
    expect((await post('/tx/add-liquidity', s.cookie, { marketId: m.id, amount: U(40).toString() })).json().error.code).toBe('daily_limit_exceeded');

    const geo = await post('/tx/add-liquidity', s.cookie, { marketId: m.id, amount: U(5).toString() }, { 'cf-ipcountry': 'US' });
    expect(geo.json().error.code).toBe('geo_blocked');

    const t = await signIn(h);
    await post('/me/break', t.cookie, { days: 1 });
    expect((await post('/tx/add-liquidity', t.cookie, { marketId: m.id, amount: U(5).toString() })).json().error.code).toBe('break_active');

    const u = await signIn(h);
    h.chain.config = { ...h.chain.config!, paused: true };
    try {
      expect((await post('/tx/add-liquidity', u.cookie, { marketId: m.id, amount: U(5).toString() })).json().error.code).toBe('market_closed');
    } finally {
      h.chain.config = { ...h.chain.config!, paused: false };
    }
  });

  it('needs a signing session, enough USDC and an open market', async () => {
    const m = await poolWithFees();
    expect((await post('/tx/add-liquidity', undefined, { marketId: m.id, amount: U(5).toString() })).statusCode).toBe(401);
    const v = await viewIn(h, Keypair.generate().publicKey.toBase58());
    expect((await post('/tx/add-liquidity', v.cookie, { marketId: m.id, amount: U(5).toString() })).json().error.code).toBe('view_only');
    const s = await signIn(h);
    h.chain.balances.set(`${s.wallet}:${m.chain.collateralMint}`, U(4));
    const poor = await post('/tx/add-liquidity', s.cookie, { marketId: m.id, amount: U(5).toString() });
    expect(poor.json().error.details.reason).toBe('insufficient_balance');
    const ended = await poolWithFees({ tradingEndInSecs: -1 });
    expect((await post('/tx/add-liquidity', s.cookie, { marketId: ended.id, amount: U(1).toString() })).json().error.code).toBe('market_closed');
  });
});

describe('POST /tx/remove-liquidity', () => {
  it('pays the frozen claim pro rata once the market resolved, even during a break', async () => {
    const m = await poolWithFees({ status: 'settled', outcome: 'above' });
    h.chain.markets.set(m.id, { ...m.chain, lpClaimRemaining: U(1030), lpSupplyRemaining: U(1100) });
    const s = await signIn(h);
    await post('/me/break', s.cookie, { days: 30 });
    h.chain.balances.set(`${s.wallet}:${m.chain.lpMint}`, U(100));
    const r = await post('/tx/remove-liquidity', s.cookie, { marketId: m.id, amount: U(100).toString() });
    expect(r.statusCode).toBe(200);
    const ix = programIx(r.json().transaction);
    expect(ix.disc).toBe(disc('remove_liquidity'));
    expect(ix.args).toEqual([U(100)]);
    const pays = lpPayout(U(1030), U(100), U(1100));
    expect(r.json().summary).toBe(`Withdraw 100 LP tokens for $${(Number(pays) / 1e6).toFixed(2)}`);
    // the geofence does not trap an exit either
    expect((await post('/tx/remove-liquidity', s.cookie, { marketId: m.id, amount: U(100).toString() }, { 'cf-ipcountry': 'US' })).statusCode).toBe(200);
  });

  it('refuses while the market is open and beyond the LP tokens held', async () => {
    const open = await poolWithFees();
    const s = await signIn(h);
    expect((await post('/tx/remove-liquidity', s.cookie, { marketId: open.id, amount: U(1).toString() })).json().error.code).toBe('market_closed');
    const m = await poolWithFees({ status: 'voided' });
    h.chain.markets.set(m.id, { ...m.chain, lpClaimRemaining: U(500), lpSupplyRemaining: U(1000) });
    h.chain.balances.set(`${s.wallet}:${m.chain.lpMint}`, U(10));
    expect((await post('/tx/remove-liquidity', s.cookie, { marketId: m.id, amount: U(11).toString() })).json().error.details.reason).toBe('insufficient_balance');
    expect((await post('/tx/remove-liquidity', s.cookie, { marketId: m.id, amount: U(1001).toString() })).json().error.code).toBe('bad_request');
  });
});

describe('GET /me/lp', () => {
  it('lists LP tokens, pool share, fees earned, money in and out, and what a withdrawal pays', async () => {
    const s = await signIn(h);
    const other = Keypair.generate().publicKey.toBase58();
    const open = await poolWithFees();
    const done = await poolWithFees({ status: 'settled', outcome: 'below', settleInSecs: -60, tradingEndInSecs: -3660 });
    await h.sql`UPDATE markets SET lp_claim_remaining = 1030000000, lp_supply_remaining = 1000000000 WHERE id = ${done.id}`;
    const rows: [string, string, string, string, number, string, string][] = [
      // market, wallet, kind, lp, usdc, fee_in, tx
      [open.id, s.wallet, 'add', '250000000', 300_000_000, '5000000', 'tx1'],
      [open.id, other, 'create', '750000000', 750_000_000, '0', 'tx2'],
      [done.id, s.wallet, 'add', '400000000', 400_000_000, '1000000', 'tx3'],
      [done.id, s.wallet, 'remove', '200000000', 210_000_000, '0', 'tx4'],
      [done.id, other, 'create', '800000000', 800_000_000, '0', 'tx5'],
    ];
    for (const [market, wallet, kind, lp, usdc, feeIn, tx] of rows) {
      await h.sql`INSERT INTO liquidity_events (wallet, market_id, kind, lp_amount, usdc, fee_in, tx_sig, ix_index, slot, ts)
        VALUES (${wallet}, ${market}, ${kind}, ${lp}, ${usdc}, ${feeIn}, ${tx + market.slice(0, 8)}, 0, 1, now())`;
    }
    await h.sql`INSERT INTO lp_positions (wallet, market_id, lp_tokens, fees_earned) VALUES
      (${s.wallet}, ${open.id}, 250000000, 1500000), (${other}, ${open.id}, 750000000, 9000000),
      (${s.wallet}, ${done.id}, 200000000, 2000000), (${other}, ${done.id}, 800000000, 7000000)`;

    const r = await get('/me/lp', s.cookie);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([
      {
        marketId: open.id, question: expect.any(String), status: 'open', outcome: null, lpTokens: '250000000', poolShare: 0.25, feesEarned: '1500000',
        deposited: '300000000', withdrawn: '0', claimable: null, endsAt: expect.any(String),
      },
      {
        marketId: done.id, question: expect.any(String), status: 'settled', outcome: 'below', lpTokens: '200000000', poolShare: 0.2, feesEarned: '2000000',
        deposited: '400000000', withdrawn: '210000000', claimable: lpPayout(1_030_000_000n, 200_000_000n, 1_000_000_000n).toString(), endsAt: expect.any(String),
      },
    ]);
    expect((await get('/me/lp')).statusCode).toBe(401);
  });
});

describe('ADD_LIQUIDITY off (the default until the program upgrade)', () => {
  it('refuses deposit quotes and builds but still lets providers withdraw', async () => {
    const off = await makeHarness();
    try {
      expect(off.ctx.cfg.ADD_LIQUIDITY).toBe(false);
      const m = await seedMarket(off);
      off.chain.supplies.set(m.chain.lpMint, U(1000));
      const s = await signIn(off);
      const quote = await off.app.inject({ url: `/markets/${m.id}/lp-quote?amount=${U(10)}` });
      expect(quote.statusCode).toBe(409);
      expect(quote.json().error).toMatchObject({ code: 'market_closed', details: { feature: 'add_liquidity' } });
      const build = await off.app.inject({ method: 'POST', url: '/tx/add-liquidity', headers: { cookie: s.cookie }, payload: { marketId: m.id, amount: U(10).toString() } });
      expect(build.json().error.details).toEqual({ feature: 'add_liquidity' });
      const done = await seedMarket(off, { status: 'settled', outcome: 'above' });
      off.chain.markets.set(done.id, { ...done.chain, lpClaimRemaining: U(500), lpSupplyRemaining: U(1000) });
      off.chain.balances.set(`${s.wallet}:${done.chain.lpMint}`, U(10));
      const out = await off.app.inject({ method: 'POST', url: '/tx/remove-liquidity', headers: { cookie: s.cookie }, payload: { marketId: done.id, amount: U(10).toString() } });
      expect(out.statusCode).toBe(200);
    } finally {
      await off.close();
    }
  });
});
