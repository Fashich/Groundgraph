//! add_liquidity against the compiled program: price kept, claims scaled, fees not diluted, every exit path drains the
//! vault exactly, and the instruction rejects what it must.
use groundgraph_tests::math;
use groundgraph_tests::*;
use solana_signer::Signer;

fn pk(env: &Env, who: &str) -> solana_address::Address {
    env.clone_kp(who).pubkey()
}

fn price_at(m: &MarketRef, price: i64, dt: i64) -> PriceUpdate {
    PriceUpdate::new(m.args.feed_id, price, m.args.target_expo, m.settle_ts + dt)
}

fn added_event(r: &TxResult) -> Fields {
    r.events().into_iter().find(|e| e.name == "LiquidityAdded").expect("LiquidityAdded event").data
}

/// Trades that leave fees in the pool and real shares on both sides.
fn trade_some(env: &mut Env, m: &MarketRef) {
    env.buy("alice", m, "above", 150 * USDC, 0).must();
    env.buy("bob", m, "below", 90 * USDC, 0).must();
    env.sell("alice", m, "above", 20 * USDC, 0).must();
}

#[test]
fn deposit_keeps_the_price_scales_the_pool_and_matches_the_math() {
    let mut env = Env::new();
    let bob = pk(&env, "bob");
    let m = env.create_market(&MarketArgs::default());
    trade_some(&mut env, &m);
    let f0 = env.market(&m);
    let (ra, rb, fee, n) = (f0.u("reserve_above"), f0.u("reserve_below"), f0.u("fee_pool"), f0.u("complete_sets"));
    let supply = env.mint_supply(&m.lp);
    let q = math::quote_add_liquidity(ra, rb, fee, supply, 400 * USDC).unwrap();
    let usdc_before = env.usdc_of(&bob);

    let r = env.add_liquidity("bob", &m, 400 * USDC, q.lp_out);
    let e = added_event(&r);
    let meta = r.must();
    assert!(meta.compute_units_consumed < 60_000, "add_liquidity used {} CU", meta.compute_units_consumed);

    let f1 = env.market(&m);
    assert_eq!((f1.u("reserve_above"), f1.u("reserve_below")), (q.ra_after, q.rb_after));
    assert_eq!(f1.u("complete_sets"), n + q.into_sets);
    assert_eq!(f1.u("fee_pool"), fee + q.fee_in);
    assert!(math::price_bps(ra, rb).abs_diff(math::price_bps(q.ra_after, q.rb_after)) <= 1, "price moved");
    assert_eq!(env.vault_balance(&m), f1.u("complete_sets") + f1.u("fee_pool"));
    // supplies stay N - reserve on both sides
    assert_eq!(env.mint_supply(&m.above), f1.u("complete_sets") - f1.u("reserve_above"));
    assert_eq!(env.mint_supply(&m.below), f1.u("complete_sets") - f1.u("reserve_below"));
    assert_eq!(env.usdc_of(&bob), usdc_before - 400 * USDC);
    assert_eq!(env.shares_of(&bob, &m.lp), q.lp_out);
    assert_eq!(env.mint_supply(&m.lp), supply + q.lp_out);
    // ABOVE is the larger reserve at this 40 cent pool: the depositor gets BELOW only
    assert!(ra > rb && q.shares_above == 0 && q.shares_below > 0);

    assert_eq!(e.a("wallet"), bob);
    assert_eq!(e.a("market"), m.market);
    assert_eq!((e.u("usdc_in"), e.u("into_sets"), e.u("fee_in"), e.u("lp_out")), (400 * USDC, q.into_sets, q.fee_in, q.lp_out));
    assert_eq!((e.u("shares_above"), e.u("shares_below")), (q.shares_above, q.shares_below));
    assert_eq!((e.u("reserve_above"), e.u("reserve_below")), (q.ra_after, q.rb_after));
    assert_eq!(e.u("price_after_bps"), math::price_bps(q.ra_after, q.rb_after) as u64);
    env.assert_solvent(&m);
}

/// LP claim in each outcome (ABOVE wins, BELOW wins, void) for the market's current state.
fn claims(f: &Fields) -> [u128; 3] {
    let (n, ra, rb, fee) = (f.u("complete_sets"), f.u("reserve_above"), f.u("reserve_below"), f.u("fee_pool"));
    [
        math::settled_lp_claim(true, ra, rb, fee).unwrap() as u128,
        math::settled_lp_claim(false, ra, rb, fee).unwrap() as u128,
        math::void_lp_claim(n, ra, rb, fee).unwrap() as u128,
    ]
}

#[test]
fn a_deposit_never_lowers_what_an_existing_lp_token_is_worth() {
    let mut env = Env::new();
    let m = env.create_market(&MarketArgs::default());
    trade_some(&mut env, &m);
    for (who, usdc) in [("bob", 700 * USDC), ("alice", 3 * USDC), ("bob", 1_234_567_891)] {
        let (c0, s0) = (claims(&env.market(&m)), env.mint_supply(&m.lp) as u128);
        env.add_liquidity(who, &m, usdc, 1).must();
        let (c1, s1) = (claims(&env.market(&m)), env.mint_supply(&m.lp) as u128);
        for k in 0..3 {
            // c1 / s1 >= c0 / s0 (one base unit of slack for the ceil in the void claim)
            assert!(c1[k] * s0 + s0 >= c0[k] * s1, "outcome {k}: claim per LP token fell ({} / {} -> {} / {})", c0[k], s0, c1[k], s1);
        }
        env.buy("alice", &m, "below", 25 * USDC, 0).must();
    }
}

#[test]
fn everyone_exits_and_the_vault_ends_at_zero_after_settlement() {
    for above_wins in [true, false] {
        let mut env = Env::new();
        let m = env.create_market(&MarketArgs::default());
        trade_some(&mut env, &m);
        env.add_liquidity("bob", &m, 300 * USDC, 1).must();
        env.buy("alice", &m, "below", 40 * USDC, 0).must();
        env.add_liquidity("alice", &m, 120 * USDC, 1).must();
        env.sell("bob", &m, "below", 10 * USDC, 0).must();
        env.assert_solvent(&m);
        env.set_time(m.settle_ts + 1);
        env.settle_with(&m, &price_at(&m, if above_wins { 26_000_000_000 } else { 24_000_000_000 }, 1)).must();
        let win = if above_wins { "above" } else { "below" };
        for who in ["maker", "alice", "bob"] {
            let w = pk(&env, who);
            let mint = if above_wins { m.above } else { m.below };
            let other = if above_wins { m.below } else { m.above };
            let s = env.shares_of(&w, &mint);
            if s > 0 {
                env.redeem(who, &m, win, s).must();
            }
            // losing shares are worth nothing and cannot be redeemed
            let _ = env.shares_of(&w, &other);
            let lp = env.shares_of(&w, &m.lp);
            if lp > 0 {
                env.remove_liquidity(who, &m, lp).must();
            }
        }
        assert_eq!(env.vault_balance(&m), 0, "vault left over (above_wins {above_wins})");
        assert_eq!(env.mint_supply(&m.lp), 0);
    }
}

#[test]
fn void_after_deposits_pays_everyone_within_one_base_unit_per_redemption() {
    let mut env = Env::new();
    let m = env.create_market(&MarketArgs::default());
    trade_some(&mut env, &m);
    env.add_liquidity("bob", &m, 300 * USDC, 1).must();
    env.add_liquidity("alice", &m, 55 * USDC, 1).must();
    env.set_time(m.settle_ts + 3_600);
    env.void(&m).must();
    let mut redemptions = 0u64;
    for who in ["maker", "alice", "bob"] {
        let w = pk(&env, who);
        for (side, mint) in [("above", m.above), ("below", m.below)] {
            let s = env.shares_of(&w, &mint);
            if s > 0 {
                env.redeem(who, &m, side, s).must();
                redemptions += 1;
            }
        }
        let lp = env.shares_of(&w, &m.lp);
        if lp > 0 {
            env.remove_liquidity(who, &m, lp).must();
        }
    }
    let left = env.vault_balance(&m);
    assert!(left <= redemptions, "vault keeps {left} after {redemptions} void redemptions (floor of amount / 2 each)");
}

#[test]
fn add_liquidity_rejections() {
    let mut env = Env::new();
    let alice = pk(&env, "alice");
    let m = env.create_market(&MarketArgs::default());
    trade_some(&mut env, &m);

    env.add_liquidity("bob", &m, USDC - 1, 0).expect_gg("BelowMinTrade");
    env.add_liquidity("bob", &m, 100 * USDC, u64::MAX).expect_gg("SlippageExceeded");

    // someone else's LP account cannot receive the minted LP tokens
    for mint in [m.above, m.below, m.lp] {
        env.ensure_ata(&alice, &mint);
    }
    let bob_kp = env.clone_kp("bob");
    for mint in [m.above, m.below, m.lp] {
        env.ensure_ata(&bob_kp.pubkey(), &mint);
    }
    let mut ix = env.add_liquidity_ix(&bob_kp.pubkey(), &m, 100 * USDC, 0);
    replace_account(&mut ix, "add_liquidity", "user_lp", ata(&alice, &m.lp));
    env.send(&[ix], &bob_kp, &[]).expect_gg("WrongTokenAccount");
    // another market's LP mint is refused by the account constraint
    let other = env.create_market(&MarketArgs { nonce: 2, ..Default::default() });
    let mut ix = env.add_liquidity_ix(&bob_kp.pubkey(), &m, 100 * USDC, 0);
    replace_account(&mut ix, "add_liquidity", "lp_mint", other.lp);
    env.send(&[ix], &bob_kp, &[]).expect_gg("WrongMint");

    env.set_paused(true);
    env.add_liquidity("bob", &m, 100 * USDC, 0).expect_gg("Paused");
    env.set_paused(false);

    env.set_time(m.trading_end_ts);
    env.add_liquidity("bob", &m, 100 * USDC, 0).expect_gg("TradingEnded");
    env.set_time(m.settle_ts + 1);
    env.settle_with(&m, &price_at(&m, 26_000_000_000, 1)).must();
    env.add_liquidity("bob", &m, 100 * USDC, 0).expect_gg("MarketNotOpen");
}
