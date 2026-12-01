use anchor_lang::prelude::*;

use crate::constants::*;
use crate::errors::{GgError, MathResultExt};
use crate::events::LiquidityAdded;
use crate::math;
use crate::spl::{self, Token};
use crate::state::{Config, Market, MarketStatus};

#[derive(Accounts)]
pub struct AddLiquidity<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        dup,
        seeds = [MARKET_SEED, market.creator.as_ref(), &market.nonce.to_le_bytes()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    /// CHECK: must equal `market.vault`.
    #[account(mut, address = market.vault @ GgError::WrongVault)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: must equal `market.above_mint`.
    #[account(mut, address = market.above_mint @ GgError::WrongMint)]
    pub above_mint: UncheckedAccount<'info>,
    /// CHECK: must equal `market.below_mint`.
    #[account(mut, address = market.below_mint @ GgError::WrongMint)]
    pub below_mint: UncheckedAccount<'info>,
    /// CHECK: must equal `market.lp_mint`.
    #[account(mut, address = market.lp_mint @ GgError::WrongMint)]
    pub lp_mint: UncheckedAccount<'info>,
    /// CHECK: collateral token account of `user`; validated in the handler.
    #[account(mut)]
    pub user_usdc: UncheckedAccount<'info>,
    /// CHECK: ABOVE token account of `user`; validated in the handler.
    #[account(mut)]
    pub user_above: UncheckedAccount<'info>,
    /// CHECK: BELOW token account of `user`; validated in the handler.
    #[account(mut)]
    pub user_below: UncheckedAccount<'info>,
    /// CHECK: LP token account of `user`; validated in the handler.
    #[account(mut)]
    pub user_lp: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// Deposit `usdc_in` into an open pool without moving its price (`math::quote_add_liquidity`): the pool keeps its
/// share of the new complete sets, the depositor receives the rest of the less valuable side plus LP tokens, and part
/// of `usdc_in` tops up the fee pool so that fees earned before the deposit stay with the existing LPs. Blocked by the
/// pause switch and after trading ends, like a buy.
pub fn handle_add_liquidity(ctx: Context<AddLiquidity>, usdc_in: u64, min_lp_out: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(!ctx.accounts.config.paused, GgError::Paused);
    let user_key = ctx.accounts.user.key();

    let m = &mut ctx.accounts.market;
    require!(m.status == MarketStatus::Open, GgError::MarketNotOpen);
    require!(now < m.trading_end_ts, GgError::TradingEnded);
    require!(usdc_in >= math::MIN_TRADE_USDC, GgError::BelowMinTrade);

    spl::load_owned_token_account(&ctx.accounts.user_usdc, &m.collateral_mint, &user_key)?;
    spl::load_owned_token_account(&ctx.accounts.user_above, &m.above_mint, &user_key)?;
    spl::load_owned_token_account(&ctx.accounts.user_below, &m.below_mint, &user_key)?;
    spl::load_owned_token_account(&ctx.accounts.user_lp, &m.lp_mint, &user_key)?;
    let vault_before = spl::load_token_account(&ctx.accounts.vault)?.amount;
    let lp_supply = spl::load_mint(&ctx.accounts.lp_mint)?.supply;

    let q = math::quote_add_liquidity(m.reserve_above, m.reserve_below, m.fee_pool, lp_supply, usdc_in).gg()?;
    require!(q.lp_out >= min_lp_out, GgError::SlippageExceeded);

    m.complete_sets = m.complete_sets.checked_add(q.into_sets).ok_or(GgError::MathOverflow)?;
    m.fee_pool = m.fee_pool.checked_add(q.fee_in).ok_or(GgError::MathOverflow)?;
    m.reserve_above = q.ra_after;
    m.reserve_below = q.rb_after;
    let expected = (m.complete_sets as u128) + (m.fee_pool as u128);
    require!((vault_before as u128) + (usdc_in as u128) >= expected, GgError::InvariantViolated);

    let creator = m.creator;
    let nonce_bytes = m.nonce.to_le_bytes();
    let bump_arr = [m.bump];
    let market_key = m.key();
    let price_after = m.price_bps();

    spl::transfer(
        &ctx.accounts.user_usdc.to_account_info(),
        &ctx.accounts.vault.to_account_info(),
        &ctx.accounts.user.to_account_info(),
        usdc_in,
        &[],
    )?;
    let seeds: &[&[u8]] = &[MARKET_SEED, creator.as_ref(), &nonce_bytes, &bump_arr];
    let market_ai = ctx.accounts.market.to_account_info();
    spl::mint_to(&ctx.accounts.lp_mint.to_account_info(), &ctx.accounts.user_lp.to_account_info(), &market_ai, q.lp_out, &[seeds])?;
    if q.shares_above > 0 {
        spl::mint_to(&ctx.accounts.above_mint.to_account_info(), &ctx.accounts.user_above.to_account_info(), &market_ai, q.shares_above, &[seeds])?;
    }
    if q.shares_below > 0 {
        spl::mint_to(&ctx.accounts.below_mint.to_account_info(), &ctx.accounts.user_below.to_account_info(), &market_ai, q.shares_below, &[seeds])?;
    }

    emit!(LiquidityAdded {
        market: market_key,
        wallet: user_key,
        usdc_in,
        into_sets: q.into_sets,
        fee_in: q.fee_in,
        lp_out: q.lp_out,
        shares_above: q.shares_above,
        shares_below: q.shares_below,
        reserve_above: q.ra_after,
        reserve_below: q.rb_after,
        price_after_bps: price_after,
        ts: now,
    });
    Ok(())
}
