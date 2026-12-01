//! Adversarial fuzzing against the real program in LiteSVM (stands in for Trident, whose 0.12 release targets
//! solana-sdk 2.x and cannot load this Anchor 1.2 / Solana 3+ program).
//!
//! An attacker (the `keeper` key, holding its own USDC and shares) sends instructions built from valid ones and then
//! damaged: one account swapped for another account that exists in the world (other users' token accounts, the other
//! market, the wrong mint, programs, an empty address), or a victim named as the user without the victim's signature.
//! Honest steps (trades by the victims, time passing, permissionless settle and void) move the markets through every
//! phase in between. Oracle, checked after every attacker transaction whether it failed or succeeded:
//!   * no token balance of a victim (alice, bob, maker) changes: nobody can move funds they do not own;
//!   * both markets keep their accounting identity (vault = complete sets + fee pool while open; ABOVE and BELOW supply =
//!     complete sets - pool reserve) and stay solvent.
//!
//! `FUZZ_CASES` sets the number of random worlds (default 24; CI runs the default, a long local run uses e.g. 2000).
use groundgraph_tests::*;
use proptest::prelude::*;
use solana_instruction::Instruction;

const VICTIMS: [&str; 3] = ["alice", "bob", "maker"];
const ATTACKER: &str = "keeper";

#[derive(Debug, Clone, Copy)]
enum Kind {
    Buy,
    Sell,
    Merge,
    Redeem,
    RemoveLiquidity,
    AddLiquidity,
    Settle,
    Void,
}

#[derive(Debug, Clone, Copy)]
enum Damage {
    /// valid instruction from the attacker's own accounts (keeps the world realistic)
    None,
    /// a victim named as `user` without the victim's signature
    VictimWithoutSignature(u8),
    /// account `index` (modulo the instruction's account count) replaced by pool entry `pick`
    Swap { index: u8, pick: u8 },
}

#[derive(Debug, Clone)]
enum Step {
    Honest { who: u8, buy_above: bool, usdc: u64 },
    Wait { secs: u32 },
    Attack { kind: Kind, damage: Damage, on_second: bool, side: u8, amount: u64 },
}

fn kind() -> impl Strategy<Value = Kind> {
    prop_oneof![
        3 => Just(Kind::Buy),
        3 => Just(Kind::Sell),
        2 => Just(Kind::Merge),
        2 => Just(Kind::Redeem),
        2 => Just(Kind::RemoveLiquidity),
        2 => Just(Kind::AddLiquidity),
        1 => Just(Kind::Settle),
        1 => Just(Kind::Void),
    ]
}

fn damage() -> impl Strategy<Value = Damage> {
    prop_oneof![
        1 => Just(Damage::None),
        2 => (0u8..3).prop_map(Damage::VictimWithoutSignature),
        6 => (any::<u8>(), any::<u8>()).prop_map(|(index, pick)| Damage::Swap { index, pick }),
    ]
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        2 => (0u8..3, any::<bool>(), 1u64..400).prop_map(|(who, buy_above, u)| Step::Honest { who, buy_above, usdc: u * USDC }),
        1 => prop_oneof![Just(600u32), Just(3_000), Just(7_300), Just(11_000)].prop_map(|secs| Step::Wait { secs }),
        6 => (kind(), damage(), any::<bool>(), 0u8..2, 1u64..2_000_000_000).prop_map(|(kind, damage, on_second, side, amount)| Step::Attack {
            kind,
            damage,
            on_second,
            side,
            amount
        }),
    ]
}

struct World {
    env: Env,
    markets: [MarketRef; 2],
    price: [Addr; 2],
}

/// Every token account of every victim on both markets, plus USDC: what must never move without its owner.
fn victim_balances(w: &World) -> Vec<(String, Option<u64>)> {
    let mut out = vec![];
    for v in VICTIMS {
        let a = w.env.addr(v);
        out.push((format!("{v} usdc"), w.env.token_amount_opt(&ata(&a, &w.env.usdc))));
        for (i, m) in w.markets.iter().enumerate() {
            for (name, mint) in [("above", m.above), ("below", m.below), ("lp", m.lp)] {
                out.push((format!("{v} m{i} {name}"), w.env.token_amount_opt(&ata(&a, &mint))));
            }
        }
    }
    out
}

/// LP claims (ABOVE wins, BELOW wins, void) and LP supply of an open market; None once it is resolved.
fn lp_claims_per_token(w: &World, m: &MarketRef) -> Option<([u128; 3], u128)> {
    let f = w.env.market(m);
    if f.e("status") != "open" {
        return None;
    }
    let (n, ra, rb, fee) = (f.u("complete_sets"), f.u("reserve_above"), f.u("reserve_below"), f.u("fee_pool"));
    Some((
        [
            math::settled_lp_claim(true, ra, rb, fee).unwrap() as u128,
            math::settled_lp_claim(false, ra, rb, fee).unwrap() as u128,
            math::void_lp_claim(n, ra, rb, fee).unwrap() as u128,
        ],
        w.env.mint_supply(&m.lp) as u128,
    ))
}

fn check_markets(w: &World) {
    for m in &w.markets {
        let f = w.env.market(m);
        w.env.assert_solvent(m);
        if f.e("status") == "open" {
            let (n, ra, rb, fees) = (f.u("complete_sets"), f.u("reserve_above"), f.u("reserve_below"), f.u("fee_pool"));
            assert_eq!(w.env.vault_balance(m), n + fees, "vault == complete sets + fee pool");
            assert_eq!(w.env.mint_supply(&m.above), n - ra, "ABOVE supply == complete sets - reserve");
            assert_eq!(w.env.mint_supply(&m.below), n - rb, "BELOW supply == complete sets - reserve");
        }
    }
}

/// Addresses an attacker could slip into an instruction: other people's accounts, the other market, wrong mints.
fn pool(w: &World) -> Vec<Addr> {
    let e = &w.env;
    let mut p = vec![config_pda(), e.usdc, TOKEN_PROGRAM, SYSTEM_PROGRAM, PROGRAM_ID, PYTH_RECEIVER, Addr::new_unique()];
    for m in &w.markets {
        p.extend([m.market, m.vault, m.above, m.below, m.lp, m.creator]);
    }
    p.extend(w.price);
    for who in VICTIMS.iter().chain([&ATTACKER]) {
        let a = e.addr(who);
        p.push(a);
        p.push(ata(&a, &e.usdc));
        for m in &w.markets {
            p.extend([ata(&a, &m.above), ata(&a, &m.below), ata(&a, &m.lp)]);
        }
    }
    p
}

fn build(w: &World, kind: Kind, user: &Addr, m: &MarketRef, side: u8, amount: u64, price: &Addr) -> Instruction {
    let e = &w.env;
    match kind {
        Kind::Buy => e.buy_ix(user, m, side, amount % (5_000 * USDC) + 1, 0),
        Kind::Sell => e.sell_ix(user, m, side, amount, 0),
        Kind::Merge => e.merge_ix(user, m, amount),
        Kind::Redeem => e.redeem_ix(user, m, side, amount),
        Kind::RemoveLiquidity => e.remove_liquidity_ix(user, m, amount),
        Kind::AddLiquidity => e.add_liquidity_ix(user, m, amount % (5_000 * USDC) + 1, 0),
        Kind::Settle => e.settle_ix(user, m, price),
        Kind::Void => e.void_ix(user, m),
    }
}

fn attack(w: &mut World, kind: Kind, damage: Damage, on_second: bool, side: u8, amount: u64) {
    attack_signed(w, kind, damage, on_second, side, amount, None)
}

/// `cosigner` lets the oracle test below give a victim's signature away, standing in for a missing signer check.
fn attack_signed(w: &mut World, kind: Kind, damage: Damage, on_second: bool, side: u8, amount: u64, cosigner: Option<&str>) {
    let attacker = w.env.addr(ATTACKER);
    let mi = on_second as usize;
    let m = w.markets[mi].clone();
    let price = w.price[mi];
    let user = match damage {
        Damage::VictimWithoutSignature(v) => w.env.addr(VICTIMS[v as usize]),
        _ => attacker,
    };
    // amounts against the holdings of the account named as user (the attacker's, or the victim's it tries to spend):
    // about half within the balance, half beyond it
    let held = |mint: &Addr| w.env.token_amount_opt(&ata(&user, mint)).unwrap_or(0);
    let amount = match kind {
        Kind::Sell | Kind::Redeem => amount % (2 * held(&m.outcome_mint(side)) + 2),
        Kind::Merge => amount % (2 * held(&m.above).min(held(&m.below)) + 2),
        Kind::RemoveLiquidity => amount % (2 * held(&m.lp) + 2),
        _ => amount,
    };
    let mut ix = build(w, kind, &user, &m, side, amount, &price);
    let original = ix.clone();
    match damage {
        Damage::None => {}
        Damage::VictimWithoutSignature(_) => {
            for a in ix.accounts.iter_mut() {
                if a.pubkey == user && cosigner.is_none() {
                    a.is_signer = false;
                }
            }
        }
        Damage::Swap { index, pick } => {
            let p = pool(w);
            let i = index as usize % ix.accounts.len();
            ix.accounts[i].pubkey = p[pick as usize % p.len()];
            // only the attacker can sign: any other account that ended up marked as a signer loses the flag
            for a in ix.accounts.iter_mut() {
                if a.is_signer && a.pubkey != attacker {
                    a.is_signer = false;
                }
            }
        }
    }
    let before = victim_balances(w);
    let claims_before = lp_claims_per_token(w, &m);
    let payer = w.env.clone_kp(ATTACKER);
    let co = cosigner.map(|c| w.env.clone_kp(c));
    let extra: Vec<&Kp> = co.iter().collect();
    let r = w.env.send(&[ix.clone()], &payer, &extra);
    if std::env::var("FUZZ_STATS").is_ok() {
        let d = match damage {
            Damage::None => "none",
            Damage::VictimWithoutSignature(_) => "victim-unsigned",
            Damage::Swap { .. } => "swap",
        };
        let changed: Vec<usize> = (0..ix.accounts.len()).filter(|&i| ix.accounts[i] != original.accounts[i]).collect();
        eprintln!("FUZZ {kind:?} {d} {} changed={changed:?}", if r.is_ok() { "ok" } else { "rejected" });
    }
    let after = victim_balances(w);
    for ((name, b), (_, a)) in before.iter().zip(after.iter()) {
        assert_eq!(b, a, "{name} changed after an attacker transaction ({kind:?}, {damage:?}, ok={}): {ix:?}", r.is_ok());
    }
    // a deposit by anyone never lowers what the LP tokens the victims hold are worth, in any outcome (trades may: the
    // pool is their counterparty)
    if let (Kind::AddLiquidity, Some(c0), Some(c1)) = (kind, claims_before, lp_claims_per_token(w, &m)) {
        for k in 0..3 {
            assert!(c1.0[k] * c0.1 + c0.1 >= c0.0[k] * c1.1, "LP claim per token fell in outcome {k} after {kind:?} ({damage:?})");
        }
    }
    if matches!(damage, Damage::VictimWithoutSignature(_)) && cosigner.is_none() {
        assert!(r.is_err(), "{kind:?} for a victim went through without the victim's signature");
    }
    check_markets(w);
}

fn run(steps: Vec<Step>) {
    let mut env = Env::new();
    let attacker = env.addr(ATTACKER);
    env.fund_usdc(&attacker, 50_000 * USDC);
    let a = env.create_market(&MarketArgs { settle_in: 7_200, ..Default::default() });
    let b = env.create_market(&MarketArgs { nonce: 2, settle_in: 10_800, p0_bps: 3_000, ..Default::default() });
    let mut w = World { env, markets: [a, b], price: [Addr::new_unique(), Addr::new_unique()] };
    // the attacker holds a position in both markets, so its own sells, merges and redeems are realistic
    for m in w.markets.clone() {
        w.env.buy(ATTACKER, &m, "above", 200 * USDC, 0).must();
        w.env.buy(ATTACKER, &m, "below", 200 * USDC, 0).must();
        for v in VICTIMS {
            let va = w.env.addr(v);
            for mint in [m.above, m.below, m.lp] {
                w.env.ensure_ata(&va, &mint);
            }
        }
        // a quarter of the maker's LP tokens, moved the way negative.rs does (total supply unchanged)
        let maker = w.env.addr("maker");
        let lp_total = w.env.token_amount(&ata(&maker, &m.lp));
        let lp_mint = m.lp;
        w.env.put_token_account(ata(&maker, &m.lp), &lp_mint, &maker, lp_total - lp_total / 4);
        w.env.put_token_account(ata(&attacker, &m.lp), &lp_mint, &attacker, lp_total / 4);
    }
    check_markets(&w);

    for s in steps {
        match s {
            Step::Honest { who, buy_above, usdc } => {
                let m = w.markets[(usdc / USDC % 2) as usize].clone();
                if w.env.now() < m.trading_end_ts {
                    let _ = w.env.buy(VICTIMS[who as usize], &m, if buy_above { "above" } else { "below" }, usdc, 0);
                }
            }
            Step::Wait { secs } => {
                let t = w.env.now() + secs as i64;
                w.env.set_time(t);
                // a real price for each market at the time it settles, readable by anyone who settles
                for (i, m) in w.markets.clone().iter().enumerate() {
                    if t >= m.settle_ts {
                        let p = PriceUpdate::new(SOL_FEED, 25_000_000_000 + (t % 3 - 1) * 7, -8, m.settle_ts);
                        w.env.put_price(w.price[i], &p);
                    }
                }
            }
            Step::Attack { kind, damage, on_second, side, amount } => attack(&mut w, kind, damage, on_second, side, amount),
        }
        check_markets(&w);
    }
}

fn cases() -> u32 {
    std::env::var("FUZZ_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(24)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), max_shrink_iters: 300, .. ProptestConfig::default() })]

    #[test]
    fn an_attacker_never_moves_victim_funds_or_breaks_the_accounting(steps in prop::collection::vec(step(), 1..40)) {
        run(steps);
    }
}

/// The oracle itself is tested: if a victim's signature were not needed (simulated by letting the victim co-sign),
/// the attacker's sell of the victim's shares moves the victim's balance and the oracle must fail the run.
#[test]
#[should_panic(expected = "changed after an attacker transaction")]
fn the_oracle_catches_funds_moved_without_the_owner() {
    let mut env = Env::new();
    let attacker = env.addr(ATTACKER);
    env.fund_usdc(&attacker, 1_000 * USDC);
    let a = env.create_market(&MarketArgs { settle_in: 7_200, ..Default::default() });
    let b = env.create_market(&MarketArgs { nonce: 2, settle_in: 10_800, ..Default::default() });
    env.buy("alice", &a, "above", 100 * USDC, 0).must();
    let mut w = World { env, markets: [a, b], price: [Addr::new_unique(), Addr::new_unique()] };
    attack_signed(&mut w, Kind::Sell, Damage::VictimWithoutSignature(0), false, 0, 1_000_000, Some("alice"));
}
