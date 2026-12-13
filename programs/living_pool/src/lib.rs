#![allow(unexpected_cfgs)]
#![allow(clippy::too_many_arguments)]
use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::solana_program::system_instruction;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::metadata::{
    create_metadata_accounts_v3, mpl_token_metadata::types::DataV2, CreateMetadataAccountsV3,
    Metadata,
};
use anchor_spl::token::{self, Mint, Token, TokenAccount};

pub mod damm;
pub mod errors;
pub mod events;
pub mod math;
pub mod pair;
pub mod raydium;
pub mod state;

use damm::*;
use errors::LpError;
use pair::*;
use events::*;
use math::*;
use state::*;

declare_id!("HuTF5qWuTxGofJ2Mcy6UMC6KfPrDboeLoTqWQfFnZehN");

pub const DEFAULT_DAMM_CONFIG: Pubkey = pubkey!("AeLtDKgw3XnXbr3Kgfbcb7KiZULVCQ5mXaFDiG9n7EgW");

#[program]
pub mod living_pool {
    use super::*;

    pub fn initialize_config(ctx: Context<InitializeConfig>, protocol_treasury: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.protocol_treasury = protocol_treasury;
        c.fee_bps = 100;
        c.creator_share_bps = 4000;
        c.protocol_share_bps = 3000;
        c.engine_share_bps = 3000;
        c.settle_target_lamports = 85_000_000_000;
        c.initial_virtual_sol = 30_000_000_000;
        c.initial_virtual_token = 1_073_000_000_000_000;
        c.curve_token_supply = 793_100_000_000_000;
        c.burn_min_lamports = 10_000_000;
        c.tick_tip_lamports = 50_000;
        c.settle_rent_lamports = 60_000_000;
        c.tick_max_trade_bps = 200;
        c.tick_slippage_bps = 1000;
        c.raydium_split_bps = 5000; // half of the graduation goes to Raydium CPMM
        c.damm_config = DEFAULT_DAMM_CONFIG;
        c.engine = EngineParams::default();
        c.paused = false;
        c.coins_created = 0;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn update_config(ctx: Context<UpdateConfig>, args: ConfigArgs) -> Result<()> {
        require!(args.fee_bps <= 1000, LpError::InvalidFeeConfig);
        let share_sum = (args.creator_share_bps as u32)
            .checked_add(args.protocol_share_bps as u32)
            .and_then(|v| v.checked_add(args.engine_share_bps as u32))
            .ok_or(LpError::MathOverflow)?;
        require!(share_sum == 10_000, LpError::InvalidFeeConfig);
        require!(args.raydium_split_bps <= 5000, LpError::InvalidFeeConfig);
        require!(args.engine.burn_bps <= 10_000, LpError::InvalidFeeConfig);
        require!(args.curve_token_supply < TOTAL_SUPPLY, LpError::InvalidFeeConfig);
        require!(args.curve_token_supply < args.initial_virtual_token, LpError::InvalidFeeConfig);
        let c = &mut ctx.accounts.config;
        c.protocol_treasury = args.protocol_treasury;
        c.fee_bps = args.fee_bps;
        c.creator_share_bps = args.creator_share_bps;
        c.protocol_share_bps = args.protocol_share_bps;
        c.engine_share_bps = args.engine_share_bps;
        c.settle_target_lamports = args.settle_target_lamports;
        c.initial_virtual_sol = args.initial_virtual_sol;
        c.initial_virtual_token = args.initial_virtual_token;
        c.curve_token_supply = args.curve_token_supply;
        c.burn_min_lamports = args.burn_min_lamports;
        c.tick_tip_lamports = args.tick_tip_lamports;
        c.settle_rent_lamports = args.settle_rent_lamports;
        c.tick_max_trade_bps = args.tick_max_trade_bps;
        c.tick_slippage_bps = args.tick_slippage_bps;
        c.raydium_split_bps = args.raydium_split_bps;
        c.damm_config = args.damm_config;
        c.engine = args.engine;
        c.paused = args.paused;
        Ok(())
    }

    pub fn transfer_admin(ctx: Context<UpdateConfig>, new_admin: Pubkey) -> Result<()> {
        ctx.accounts.config.admin = new_admin;
        Ok(())
    }

    pub fn create_coin(ctx: Context<CreateCoin>, name: String, symbol: String, uri: String) -> Result<()> {
        require!(!ctx.accounts.config.paused, LpError::Paused);
        require!(!name.is_empty() && name.len() <= 32, LpError::InvalidString);
        require!(!symbol.is_empty() && symbol.len() <= 10, LpError::InvalidString);
        require!(uri.len() <= 200, LpError::InvalidString);

        let cfg = &ctx.accounts.config;
        let mint_key = ctx.accounts.mint.key();
        let pool_bump = ctx.bumps.pool;
        let pool_seeds: &[&[u8]] = &[POOL_SEED, mint_key.as_ref(), &[pool_bump]];
        let signer = &[pool_seeds];

        // fund the SOL vault with its working base (rent for itself + one temp token account)
        let rent = Rent::get()?;
        let base = rent
            .minimum_balance(0)
            .checked_add(rent.minimum_balance(TokenAccount::LEN))
            .ok_or(LpError::MathOverflow)?;
        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.creator.to_account_info(),
                    to: ctx.accounts.sol_vault.to_account_info(),
                },
            ),
            base,
        )?;

        // mint the full supply into the pool vault, then revoke mint authority
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token::MintTo {
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.token_vault.to_account_info(),
                    authority: ctx.accounts.pool.to_account_info(),
                },
                signer,
            ),
            TOTAL_SUPPLY,
        )?;

        create_metadata_accounts_v3(
            CpiContext::new_with_signer(
                ctx.accounts.token_metadata_program.to_account_info(),
                CreateMetadataAccountsV3 {
                    metadata: ctx.accounts.metadata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    mint_authority: ctx.accounts.pool.to_account_info(),
                    payer: ctx.accounts.creator.to_account_info(),
                    update_authority: ctx.accounts.pool.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                    rent: ctx.accounts.rent.to_account_info(),
                },
                signer,
            ),
            DataV2 {
                name: name.clone(),
                symbol: symbol.clone(),
                uri: uri.clone(),
                seller_fee_basis_points: 0,
                creators: None,
                collection: None,
                uses: None,
            },
            false,
            true,
            None,
        )?;

        token::set_authority(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token::SetAuthority {
                    current_authority: ctx.accounts.pool.to_account_info(),
                    account_or_mint: ctx.accounts.mint.to_account_info(),
                },
                signer,
            ),
            anchor_spl::token::spl_token::instruction::AuthorityType::MintTokens,
            None,
        )?;

        let clock = Clock::get()?;
        let pool = &mut ctx.accounts.pool;
        pool.mint = mint_key;
        pool.creator = ctx.accounts.creator.key();
        pool.virtual_sol = cfg.initial_virtual_sol;
        pool.virtual_token = cfg.initial_virtual_token;
        pool.real_sol = 0;
        pool.real_token = cfg.curve_token_supply;
        pool.k = (cfg.initial_virtual_sol as u128)
            .checked_mul(cfg.initial_virtual_token as u128)
            .ok_or(LpError::MathOverflow)?;
        pool.anchor_price = curve_price(pool.virtual_sol, pool.virtual_token)?;
        pool.anchor_slot = clock.slot;
        pool.phase = Phase::Curve;
        pool.params = cfg.engine;
        pool.sol_vault_base = base;
        pool.created_slot = clock.slot;
        pool.bump = pool_bump;
        pool.sol_vault_bump = ctx.bumps.sol_vault;
        pool.engine_token_bump = ctx.bumps.engine_token;

        let config = &mut ctx.accounts.config;
        config.coins_created = config.coins_created.checked_add(1).ok_or(LpError::MathOverflow)?;

        emit!(CoinCreated {
            mint: mint_key,
            pool: pool.key(),
            creator: pool.creator,
            name,
            symbol,
            uri,
            virtual_sol: pool.virtual_sol,
            virtual_token: pool.virtual_token,
            slot: clock.slot,
        });
        Ok(())
    }

    pub fn buy(ctx: Context<Trade>, sol_in: u64, min_tokens_out: u64) -> Result<()> {
        require_keys_eq!(ctx.accounts.pool.quote_mint, Pubkey::default(), LpError::WrongPair);
        let mut ctx = ctx;
        let cfg = &ctx.accounts.config;
        require!(!cfg.paused, LpError::Paused);
        require!(sol_in > 0, LpError::ZeroAmount);
        require!(ctx.accounts.pool.phase == Phase::Curve, LpError::NotCurve);
        let slot = Clock::get()?.slot;
        let mint_key = ctx.accounts.mint.key();

        roll_anchor_curve(&mut ctx.accounts.pool, slot)?;
        let pre_price = curve_price(ctx.accounts.pool.virtual_sol, ctx.accounts.pool.virtual_token)?;

        let pool = &ctx.accounts.pool;
        let mut fee = bps_of(sol_in, cfg.fee_bps)?;
        let mut net = sol_in.checked_sub(fee).ok_or(LpError::MathOverflow)?;
        let mut tokens = curve_tokens_out(pool.virtual_sol, pool.virtual_token, net)?;
        if tokens > pool.real_token {
            // last buy on the curve: take what is left
            tokens = pool.real_token;
            require!(tokens > 0, LpError::CurveExhausted);
            net = curve_sol_for_tokens(pool.virtual_sol, pool.virtual_token, tokens)?;
            fee = to_u64(mul_div(net as u128, cfg.fee_bps as u128, (10_000 - cfg.fee_bps) as u128)?)?;
        }
        require!(tokens >= min_tokens_out, LpError::Slippage);
        let total_in = net.checked_add(fee).ok_or(LpError::MathOverflow)?;

        anchor_lang::system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                anchor_lang::system_program::Transfer {
                    from: ctx.accounts.user.to_account_info(),
                    to: ctx.accounts.sol_vault.to_account_info(),
                },
            ),
            total_in,
        )?;

        {
            let pool = &mut ctx.accounts.pool;
            pool.virtual_sol = pool.virtual_sol.checked_add(net).ok_or(LpError::MathOverflow)?;
            pool.virtual_token = pool.virtual_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
            pool.real_sol = pool.real_sol.checked_add(net).ok_or(LpError::MathOverflow)?;
            pool.real_token = pool.real_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
            pool.volume_sol = pool.volume_sol.saturating_add(total_in);
            distribute_fee(pool, cfg, fee)?;
        }
        pool_token_transfer(
            &ctx.accounts.token_program,
            &ctx.accounts.token_vault.to_account_info(),
            &ctx.accounts.user_token.to_account_info(),
            &ctx.accounts.pool,
            tokens,
        )?;

        let price = curve_price(ctx.accounts.pool.virtual_sol, ctx.accounts.pool.virtual_token)?;
        emit!(events::Trade {
            mint: mint_key,
            trader: ctx.accounts.user.key(),
            is_buy: true,
            sol_amount: total_in,
            token_amount: tokens,
            fee,
            virtual_sol: ctx.accounts.pool.virtual_sol,
            virtual_token: ctx.accounts.pool.virtual_token,
            real_sol: ctx.accounts.pool.real_sol,
            price,
            anchor_price: ctx.accounts.pool.anchor_price,
            slot,
        });

        // Release: price ran above the anchor and the engine is coin heavy
        curve_release(&mut ctx, tokens, pre_price, slot)?;
        curve_burn(&mut ctx, slot)?;
        Ok(())
    }

    pub fn sell(ctx: Context<Trade>, tokens_in: u64, min_sol_out: u64) -> Result<()> {
        require_keys_eq!(ctx.accounts.pool.quote_mint, Pubkey::default(), LpError::WrongPair);
        let mut ctx = ctx;
        let cfg = &ctx.accounts.config;
        require!(!cfg.paused, LpError::Paused);
        require!(tokens_in > 0, LpError::ZeroAmount);
        require!(ctx.accounts.pool.phase == Phase::Curve, LpError::NotCurve);
        let slot = Clock::get()?.slot;
        let mint_key = ctx.accounts.mint.key();

        roll_anchor_curve(&mut ctx.accounts.pool, slot)?;
        let pre_price = curve_price(ctx.accounts.pool.virtual_sol, ctx.accounts.pool.virtual_token)?;

        let pool = &ctx.accounts.pool;
        let gross = curve_sol_out(pool.virtual_sol, pool.virtual_token, tokens_in)?;
        require!(gross <= pool.real_sol, LpError::CurveExhausted);
        let fee = bps_of(gross, cfg.fee_bps)?;
        let net = gross.checked_sub(fee).ok_or(LpError::MathOverflow)?;
        require!(net >= min_sol_out, LpError::Slippage);
        require!(net > 0, LpError::ZeroAmount);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                token::Transfer {
                    from: ctx.accounts.user_token.to_account_info(),
                    to: ctx.accounts.token_vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            tokens_in,
        )?;
        {
            let pool = &mut ctx.accounts.pool;
            pool.virtual_sol = pool.virtual_sol.checked_sub(gross).ok_or(LpError::MathOverflow)?;
            pool.virtual_token = pool.virtual_token.checked_add(tokens_in).ok_or(LpError::MathOverflow)?;
            pool.real_sol = pool.real_sol.checked_sub(gross).ok_or(LpError::MathOverflow)?;
            pool.real_token = pool.real_token.checked_add(tokens_in).ok_or(LpError::MathOverflow)?;
            pool.volume_sol = pool.volume_sol.saturating_add(gross);
            distribute_fee(pool, cfg, fee)?;
        }
        vault_pay(
            &ctx.accounts.sol_vault.to_account_info(),
            &ctx.accounts.user.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            &ctx.accounts.pool,
            net,
        )?;

        let price = curve_price(ctx.accounts.pool.virtual_sol, ctx.accounts.pool.virtual_token)?;
        emit!(events::Trade {
            mint: mint_key,
            trader: ctx.accounts.user.key(),
            is_buy: false,
            sol_amount: net,
            token_amount: tokens_in,
            fee,
            virtual_sol: ctx.accounts.pool.virtual_sol,
            virtual_token: ctx.accounts.pool.virtual_token,
            real_sol: ctx.accounts.pool.real_sol,
            price,
            anchor_price: ctx.accounts.pool.anchor_price,
            slot,
        });

        curve_catch(&mut ctx, tokens_in, pre_price, slot)?;
        curve_burn(&mut ctx, slot)?;
        Ok(())
    }

    pub fn claim_creator_fees(ctx: Context<ClaimCreatorFees>) -> Result<()> {
        require_keys_eq!(ctx.accounts.pool.quote_mint, Pubkey::default(), LpError::WrongPair);
        let amount = ctx.accounts.pool.creator_fees_accrued;
        require!(amount > 0, LpError::NothingToClaim);
        ctx.accounts.pool.creator_fees_accrued = 0;
        vault_pay(
            &ctx.accounts.sol_vault.to_account_info(),
            &ctx.accounts.creator.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            &ctx.accounts.pool,
            amount,
        )?;
        emit!(FeesClaimed {
            mint: ctx.accounts.pool.mint,
            recipient: ctx.accounts.creator.key(),
            is_creator: true,
            amount,
            slot: Clock::get()?.slot,
        });
        Ok(())
    }

    pub fn claim_protocol_fees(ctx: Context<ClaimProtocolFees>) -> Result<()> {
        require_keys_eq!(ctx.accounts.pool.quote_mint, Pubkey::default(), LpError::WrongPair);
        let amount = ctx.accounts.pool.protocol_fees_accrued;
        require!(amount > 0, LpError::NothingToClaim);
        ctx.accounts.pool.protocol_fees_accrued = 0;
        vault_pay(
            &ctx.accounts.sol_vault.to_account_info(),
            &ctx.accounts.protocol_treasury.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            &ctx.accounts.pool,
            amount,
        )?;
        emit!(FeesClaimed {
            mint: ctx.accounts.pool.mint,
            recipient: ctx.accounts.protocol_treasury.key(),
            is_creator: false,
            amount,
            slot: Clock::get()?.slot,
        });
        Ok(())
    }

    pub fn settle(ctx: Context<Settle>) -> Result<()> {
        require_keys_eq!(ctx.accounts.pool.quote_mint, Pubkey::default(), LpError::WrongPair);
        settle_impl(ctx)
    }

    pub fn settle_raydium<'info>(ctx: Context<'_, '_, 'info, 'info, SettleRaydium<'info>>) -> Result<()> {
        require_keys_eq!(ctx.accounts.pool.quote_mint, Pubkey::default(), LpError::WrongPair);
        raydium::settle_raydium_impl(ctx)
    }

    // ---------------------------------------------------------------- custom pairs

    pub fn add_pair(ctx: Context<AddPair>, args: PairArgs) -> Result<()> {
        add_pair_impl(ctx, args)
    }

    pub fn update_pair(ctx: Context<UpdatePair>, args: PairArgs) -> Result<()> {
        update_pair_impl(ctx, args)
    }

    pub fn create_coin_pair(ctx: Context<CreateCoinPair>, name: String, symbol: String, uri: String) -> Result<()> {
        create_coin_pair_impl(ctx, name, symbol, uri)
    }

    pub fn buy_pair(ctx: Context<TradePair>, quote_in: u64, min_tokens_out: u64) -> Result<()> {
        buy_pair_impl(ctx, quote_in, min_tokens_out)
    }

    pub fn sell_pair(ctx: Context<TradePair>, tokens_in: u64, min_quote_out: u64) -> Result<()> {
        sell_pair_impl(ctx, tokens_in, min_quote_out)
    }

    pub fn claim_creator_fees_pair(ctx: Context<ClaimFeesPair>) -> Result<()> {
        claim_creator_fees_pair_impl(ctx)
    }

    pub fn claim_protocol_fees_pair(ctx: Context<ClaimFeesPair>) -> Result<()> {
        claim_protocol_fees_pair_impl(ctx)
    }

    pub fn settle_pair<'info>(ctx: Context<'_, '_, 'info, 'info, SettlePair<'info>>) -> Result<()> {
        settle_pair_impl(ctx)
    }

    pub fn engine_tick_pair(ctx: Context<EngineTickPair>) -> Result<()> {
        engine_tick_pair_impl(ctx)
    }

    pub fn engine_tick<'info>(ctx: Context<'_, '_, 'info, 'info, EngineTickCtx<'info>>) -> Result<()> {
        require_keys_eq!(ctx.accounts.pool.quote_mint, Pubkey::default(), LpError::WrongPair);
        engine_tick_impl(ctx)
    }
}

// ---------------------------------------------------------------- helpers

pub fn pool_signer_seeds(pool: &Pool) -> [Vec<u8>; 3] {
    [POOL_SEED.to_vec(), pool.mint.to_bytes().to_vec(), vec![pool.bump]]
}

fn roll_anchor_curve(pool: &mut Account<Pool>, slot: u64) -> Result<()> {
    let price = curve_price(pool.virtual_sol, pool.virtual_token)?;
    roll_anchor(pool, price, slot)
}

pub fn roll_anchor(pool: &mut Pool, price: u128, slot: u64) -> Result<()> {
    if pool.anchor_price == 0 {
        pool.anchor_price = price;
        pool.anchor_slot = slot;
        return Ok(());
    }
    // time weighted moving reference: moves toward the price by elapsed/window
    let window = pool.params.anchor_window_slots;
    let elapsed = slot.saturating_sub(pool.anchor_slot);
    if elapsed == 0 && window > 0 {
        return Ok(());
    }
    let a = pool.anchor_price;
    pool.anchor_price = if window == 0 || elapsed >= window {
        price
    } else if price >= a {
        a + mul_div(price - a, elapsed as u128, window as u128)?
    } else {
        a - mul_div(a - price, elapsed as u128, window as u128)?
    };
    pool.anchor_slot = slot;
    Ok(())
}

pub fn below_ref(pool: &Pool, reference: u128, price: u128) -> Result<bool> {
    let lim = mul_div(reference, BPS - pool.params.catch_drop_bps as u128, BPS)?;
    Ok(reference > 0 && price <= lim)
}

pub fn above_ref(pool: &Pool, reference: u128, price: u128) -> Result<bool> {
    let lim = mul_div(reference, BPS + pool.params.release_rise_bps as u128, BPS)?;
    Ok(reference > 0 && price >= lim)
}

pub fn below_anchor(pool: &Pool, price: u128) -> Result<bool> {
    let lim = mul_div(pool.anchor_price, BPS - pool.params.catch_drop_bps as u128, BPS)?;
    Ok(pool.anchor_price > 0 && price <= lim)
}

pub fn above_anchor(pool: &Pool, price: u128) -> Result<bool> {
    let lim = mul_div(pool.anchor_price, BPS + pool.params.release_rise_bps as u128, BPS)?;
    Ok(pool.anchor_price > 0 && price >= lim)
}

pub fn engine_coin_heavy(pool: &Pool, price: u128) -> Result<bool> {
    let token_value = mul_div(pool.engine_token as u128, price, PRICE_SCALE)?;
    Ok(token_value > pool.engine_sol as u128)
}

pub fn split_fee(cfg: &Config, fee: u64) -> Result<(u64, u64, u64, u64)> {
    let creator = bps_of(fee, cfg.creator_share_bps)?;
    let protocol = bps_of(fee, cfg.protocol_share_bps)?;
    let engine = fee
        .checked_sub(creator)
        .and_then(|v| v.checked_sub(protocol))
        .ok_or(LpError::MathOverflow)?;
    let burn = bps_of(engine, cfg.engine.burn_bps)?;
    let engine_keep = engine.checked_sub(burn).ok_or(LpError::MathOverflow)?;
    Ok((creator, protocol, engine_keep, burn))
}

fn distribute_fee(pool: &mut Pool, cfg: &Config, fee: u64) -> Result<()> {
    let (creator, protocol, engine, burn) = split_fee(cfg, fee)?;
    pool.creator_fees_accrued = pool.creator_fees_accrued.checked_add(creator).ok_or(LpError::MathOverflow)?;
    pool.protocol_fees_accrued = pool.protocol_fees_accrued.checked_add(protocol).ok_or(LpError::MathOverflow)?;
    pool.engine_sol = pool.engine_sol.checked_add(engine).ok_or(LpError::MathOverflow)?;
    pool.burn_tank_lamports = pool.burn_tank_lamports.checked_add(burn).ok_or(LpError::MathOverflow)?;
    Ok(())
}

pub fn pool_token_transfer<'info>(
    token_program: &Program<'info, Token>,
    from: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    pool: &Account<'info, Pool>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds = pool_signer_seeds(pool);
    let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
    token::transfer(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            token::Transfer { from: from.clone(), to: to.clone(), authority: pool.to_account_info() },
            &[&s],
        ),
        amount,
    )
}

pub fn pool_token_burn<'info>(
    token_program: &Program<'info, Token>,
    mint: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    pool: &Account<'info, Pool>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let seeds = pool_signer_seeds(pool);
    let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
    token::burn(
        CpiContext::new_with_signer(
            token_program.to_account_info(),
            token::Burn { mint: mint.clone(), from: from.clone(), authority: pool.to_account_info() },
            &[&s],
        ),
        amount,
    )
}

/// Pay lamports out of the system-owned SOL vault PDA.
pub fn vault_pay<'info>(
    sol_vault: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    pool: &Pool,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let mint = pool.mint;
    let seeds: &[&[u8]] = &[SOL_VAULT_SEED, mint.as_ref(), &[pool.sol_vault_bump]];
    invoke_signed(
        &system_instruction::transfer(sol_vault.key, to.key, amount),
        &[sol_vault.clone(), to.clone(), system_program.clone()],
        &[seeds],
    )?;
    Ok(())
}

fn curve_catch(ctx: &mut Context<Trade>, tokens_sold: u64, pre_price: u128, slot: u64) -> Result<()> {
    let price_before = curve_price(ctx.accounts.pool.virtual_sol, ctx.accounts.pool.virtual_token)?;
    // a dump is measured from the higher of the rolling anchor and the pre-trade price
    let reference = ctx.accounts.pool.anchor_price.max(pre_price);
    if !below_ref(&ctx.accounts.pool, reference, price_before)? || ctx.accounts.pool.engine_sol == 0 {
        return Ok(());
    }
    let pool = &ctx.accounts.pool;
    let want_tokens = bps_of(tokens_sold, pool.params.catch_max_bps)?;
    if want_tokens == 0 || want_tokens >= pool.real_token {
        return Ok(());
    }
    let sol_needed = curve_sol_for_tokens(pool.virtual_sol, pool.virtual_token, want_tokens)?;
    let spend = sol_needed.min(pool.engine_sol);
    let bought = curve_tokens_out(pool.virtual_sol, pool.virtual_token, spend)?;
    if bought == 0 || bought > pool.real_token {
        return Ok(());
    }
    {
        let pool = &mut ctx.accounts.pool;
        pool.engine_sol -= spend;
        pool.virtual_sol = pool.virtual_sol.checked_add(spend).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_sub(bought).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_add(spend).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_sub(bought).ok_or(LpError::MathOverflow)?;
        pool.engine_token = pool.engine_token.checked_add(bought).ok_or(LpError::MathOverflow)?;
        pool.catches = pool.catches.saturating_add(1);
    }
    pool_token_transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.token_vault.to_account_info(),
        &ctx.accounts.engine_token.to_account_info(),
        &ctx.accounts.pool,
        bought,
    )?;
    let price_after = curve_price(ctx.accounts.pool.virtual_sol, ctx.accounts.pool.virtual_token)?;
    emit!(Catch {
        mint: ctx.accounts.pool.mint,
        sol_spent: spend,
        tokens_bought: bought,
        price_before,
        price_after,
        anchor_price: ctx.accounts.pool.anchor_price,
        venue: VENUE_CURVE,
        slot,
    });
    Ok(())
}

fn curve_release(ctx: &mut Context<Trade>, tokens_bought_by_user: u64, pre_price: u128, slot: u64) -> Result<()> {
    let pool = &ctx.accounts.pool;
    let price_before = curve_price(pool.virtual_sol, pool.virtual_token)?;
    // a pump is measured from the lower of the rolling anchor and the pre-trade price
    let reference = pool.anchor_price.min(pre_price);
    if pool.engine_token == 0 || !above_ref(pool, reference, price_before)? || !engine_coin_heavy(pool, price_before)? {
        return Ok(());
    }
    let sell = bps_of(tokens_bought_by_user, pool.params.release_max_bps)?.min(pool.engine_token);
    if sell == 0 {
        return Ok(());
    }
    let sol_out = curve_sol_out(pool.virtual_sol, pool.virtual_token, sell)?;
    if sol_out == 0 || sol_out > pool.real_sol {
        return Ok(());
    }
    {
        let pool = &mut ctx.accounts.pool;
        pool.engine_token -= sell;
        pool.engine_sol = pool.engine_sol.checked_add(sol_out).ok_or(LpError::MathOverflow)?;
        pool.virtual_sol = pool.virtual_sol.checked_sub(sol_out).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_add(sell).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_sub(sol_out).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_add(sell).ok_or(LpError::MathOverflow)?;
        pool.releases = pool.releases.saturating_add(1);
    }
    pool_token_transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.engine_token.to_account_info(),
        &ctx.accounts.token_vault.to_account_info(),
        &ctx.accounts.pool,
        sell,
    )?;
    let price_after = curve_price(ctx.accounts.pool.virtual_sol, ctx.accounts.pool.virtual_token)?;
    emit!(Release {
        mint: ctx.accounts.pool.mint,
        tokens_sold: sell,
        sol_received: sol_out,
        price_before,
        price_after,
        anchor_price: ctx.accounts.pool.anchor_price,
        venue: VENUE_CURVE,
        slot,
    });
    Ok(())
}

fn curve_burn(ctx: &mut Context<Trade>, slot: u64) -> Result<()> {
    let pool = &ctx.accounts.pool;
    let tank = pool.burn_tank_lamports;
    if tank == 0 || tank < ctx.accounts.config.burn_min_lamports {
        return Ok(());
    }
    let tokens = curve_tokens_out(pool.virtual_sol, pool.virtual_token, tank)?;
    if tokens == 0 || tokens > pool.real_token {
        return Ok(());
    }
    {
        let pool = &mut ctx.accounts.pool;
        pool.burn_tank_lamports = 0;
        pool.virtual_sol = pool.virtual_sol.checked_add(tank).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_add(tank).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
        pool.total_burned = pool.total_burned.checked_add(tokens).ok_or(LpError::MathOverflow)?;
        pool.burns = pool.burns.saturating_add(1);
    }
    pool_token_burn(
        &ctx.accounts.token_program,
        &ctx.accounts.mint.to_account_info(),
        &ctx.accounts.token_vault.to_account_info(),
        &ctx.accounts.pool,
        tokens,
    )?;
    emit!(Burn {
        mint: ctx.accounts.pool.mint,
        sol_spent: tank,
        tokens_burned: tokens,
        total_burned: ctx.accounts.pool.total_burned,
        venue: VENUE_CURVE,
        slot,
    });
    Ok(())
}

fn wrap_from_vault<'info>(
    sol_vault: &AccountInfo<'info>,
    wsol_account: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    pool: &Pool,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    vault_pay(sol_vault, wsol_account, system_program, pool, amount)?;
    token::sync_native(CpiContext::new(
        token_program.clone(),
        token::SyncNative { account: wsol_account.clone() },
    ))
}

fn settle_impl(ctx: Context<Settle>) -> Result<()> {
    let cfg = &ctx.accounts.config;
    require!(ctx.accounts.pool.phase == Phase::Curve, LpError::NotCurve);
    require!(
        ctx.accounts.pool.real_sol >= cfg.settle_target_lamports,
        LpError::SettleTargetNotReached
    );
    let slot = Clock::get()?.slot;
    let mint_key = ctx.accounts.mint.key();
    let pool_snapshot = (*ctx.accounts.pool).clone();
    {
        let a = &ctx.accounts;
        let dp = damm_pool_pda(&cfg.damm_config, &mint_key, &WSOL_MINT);
        require_keys_eq!(a.damm_pool.key(), dp, LpError::AccountMismatch);
        let nft = a.position_nft_mint.key();
        require_keys_eq!(a.damm_position.key(), damm_position_pda(&nft), LpError::AccountMismatch);
        require_keys_eq!(a.position_nft_account.key(), damm_position_nft_account_pda(&nft), LpError::AccountMismatch);
        require_keys_eq!(a.damm_token_a_vault.key(), damm_vault_pda(&mint_key, &dp), LpError::AccountMismatch);
        require_keys_eq!(a.damm_token_b_vault.key(), damm_vault_pda(&WSOL_MINT, &dp), LpError::AccountMismatch);
        require_keys_eq!(a.damm_event_authority.key(), damm_event_authority_pda(), LpError::AccountMismatch);
    }

    // SOL side: all curve SOL minus a rent reserve for the venue accounts
    let real_sol = pool_snapshot.real_sol;
    require!(real_sol > cfg.settle_rent_lamports, LpError::SettleTargetNotReached);
    let sol_total = real_sol - cfg.settle_rent_lamports;
    // token side at the curve's final price
    let vault_balance = ctx.accounts.token_vault.amount;
    let tokens_at_price = to_u64(mul_div(
        sol_total as u128,
        pool_snapshot.virtual_token as u128,
        pool_snapshot.virtual_sol as u128,
    )?)?;
    let tokens_total = tokens_at_price.min(vault_balance);
    require!(tokens_total > 0, LpError::CurveExhausted);

    let ray_sol = bps_of(sol_total, cfg.raydium_split_bps)?;
    let ray_tok = bps_of(tokens_total, cfg.raydium_split_bps)?;
    let damm_sol = sol_total - ray_sol;
    let damm_tok = tokens_total - ray_tok;

    // move both sides into accounts owned by the SOL vault PDA (DAMM payer)
    pool_token_transfer(
        &ctx.accounts.token_program,
        &ctx.accounts.token_vault.to_account_info(),
        &ctx.accounts.settle_token.to_account_info(),
        &ctx.accounts.pool,
        damm_tok,
    )?;
    wrap_from_vault(
        &ctx.accounts.sol_vault.to_account_info(),
        &ctx.accounts.settle_wsol.to_account_info(),
        &ctx.accounts.system_program.to_account_info(),
        &ctx.accounts.token_program.to_account_info(),
        &pool_snapshot,
        damm_sol,
    )?;

    let (sqrt_min, sqrt_max) = read_config_range(&ctx.accounts.damm_config.to_account_info())?;
    let sqrt_price = sqrt_price_q64(damm_tok, damm_sol)?;
    let liquidity = damm_liquidity(damm_tok, damm_sol, sqrt_price, sqrt_min, sqrt_max)?;

    let sv_seeds: &[&[u8]] = &[SOL_VAULT_SEED, mint_key.as_ref(), &[pool_snapshot.sol_vault_bump]];
    let nft_seeds: &[&[u8]] = &[POSITION_NFT_SEED, mint_key.as_ref(), &[ctx.bumps.position_nft_mint]];
    damm::initialize_pool(
        InitializePoolAccounts {
            creator: &ctx.accounts.pool.to_account_info(),
            position_nft_mint: &ctx.accounts.position_nft_mint.to_account_info(),
            position_nft_account: &ctx.accounts.position_nft_account.to_account_info(),
            payer: &ctx.accounts.sol_vault.to_account_info(),
            config: &ctx.accounts.damm_config.to_account_info(),
            pool_authority: &ctx.accounts.damm_pool_authority.to_account_info(),
            pool: &ctx.accounts.damm_pool.to_account_info(),
            position: &ctx.accounts.damm_position.to_account_info(),
            token_a_mint: &ctx.accounts.mint.to_account_info(),
            token_b_mint: &ctx.accounts.wsol_mint.to_account_info(),
            token_a_vault: &ctx.accounts.damm_token_a_vault.to_account_info(),
            token_b_vault: &ctx.accounts.damm_token_b_vault.to_account_info(),
            payer_token_a: &ctx.accounts.settle_token.to_account_info(),
            payer_token_b: &ctx.accounts.settle_wsol.to_account_info(),
            token_a_program: &ctx.accounts.token_program.to_account_info(),
            token_b_program: &ctx.accounts.token_program.to_account_info(),
            token_2022_program: &ctx.accounts.token_2022_program.to_account_info(),
            system_program: &ctx.accounts.system_program.to_account_info(),
            event_authority: &ctx.accounts.damm_event_authority.to_account_info(),
            program: &ctx.accounts.damm_program.to_account_info(),
        },
        liquidity,
        sqrt_price,
        &[sv_seeds, nft_seeds],
    )?;

    // dust left in the settle accounts goes to the engine
    ctx.accounts.settle_token.reload()?;
    ctx.accounts.settle_wsol.reload()?;
    let dust_tok = ctx.accounts.settle_token.amount;
    let dust_sol = ctx.accounts.settle_wsol.amount;
    let sv_signer: &[&[&[u8]]] = &[sv_seeds];
    if dust_tok > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token::Transfer {
                    from: ctx.accounts.settle_token.to_account_info(),
                    to: ctx.accounts.engine_token.to_account_info(),
                    authority: ctx.accounts.sol_vault.to_account_info(),
                },
                sv_signer,
            ),
            dust_tok,
        )?;
    }
    if dust_sol > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token::Transfer {
                    from: ctx.accounts.settle_wsol.to_account_info(),
                    to: ctx.accounts.engine_wsol.to_account_info(),
                    authority: ctx.accounts.sol_vault.to_account_info(),
                },
                sv_signer,
            ),
            dust_sol,
        )?;
    }

    // burn the unsold remainder, keeping any raydium reserve
    ctx.accounts.token_vault.reload()?;
    let to_burn = ctx.accounts.token_vault.amount.checked_sub(ray_tok).ok_or(LpError::MathOverflow)?;
    pool_token_burn(
        &ctx.accounts.token_program,
        &ctx.accounts.mint.to_account_info(),
        &ctx.accounts.token_vault.to_account_info(),
        &ctx.accounts.pool,
        to_burn,
    )?;

    // engine SOL (and the unspent rent reserve) moves into the engine WSOL account
    let sv_lamports = ctx.accounts.sol_vault.lamports();
    let keep = pool_snapshot
        .sol_vault_base
        .checked_add(pool_snapshot.creator_fees_accrued)
        .and_then(|v| v.checked_add(pool_snapshot.protocol_fees_accrued))
        .and_then(|v| v.checked_add(ray_sol))
        .ok_or(LpError::MathOverflow)?;
    let engine_wrap = sv_lamports.checked_sub(keep).ok_or(LpError::MathOverflow)?;
    let leftover_extra = engine_wrap
        .checked_sub(pool_snapshot.engine_sol)
        .and_then(|v| v.checked_sub(pool_snapshot.burn_tank_lamports))
        .ok_or(LpError::MathOverflow)?;
    wrap_from_vault(
        &ctx.accounts.sol_vault.to_account_info(),
        &ctx.accounts.engine_wsol.to_account_info(),
        &ctx.accounts.system_program.to_account_info(),
        &ctx.accounts.token_program.to_account_info(),
        &pool_snapshot,
        engine_wrap,
    )?;

    let pool = &mut ctx.accounts.pool;
    pool.engine_sol = pool
        .engine_sol
        .checked_add(leftover_extra)
        .and_then(|v| v.checked_add(dust_sol))
        .ok_or(LpError::MathOverflow)?;
    pool.engine_token = pool.engine_token.checked_add(dust_tok).ok_or(LpError::MathOverflow)?;
    pool.total_burned = pool.total_burned.checked_add(to_burn).ok_or(LpError::MathOverflow)?;
    pool.real_sol = 0;
    pool.real_token = 0;
    pool.raydium_sol_reserved = ray_sol;
    pool.raydium_token_reserved = ray_tok;
    pool.phase = Phase::Settled;
    pool.damm_pool = ctx.accounts.damm_pool.key();
    pool.damm_position = ctx.accounts.damm_position.key();
    pool.position_nft_mint = ctx.accounts.position_nft_mint.key();
    pool.settled_slot = slot;
    pool.anchor_price = math::price_from_sqrt_q64(sqrt_price)?;
    pool.anchor_slot = slot;

    emit!(Settled {
        mint: mint_key,
        damm_pool: pool.damm_pool,
        damm_position: pool.damm_position,
        position_nft_mint: pool.position_nft_mint,
        sol_to_pool: damm_sol - dust_sol,
        tokens_to_pool: damm_tok - dust_tok,
        tokens_burned: to_burn,
        sqrt_price,
        liquidity,
        slot,
    });
    Ok(())
}

/// Move `amount` of engine WSOL back to native lamports in the SOL vault
/// (temp token account created and closed inside the instruction).
pub fn unwrap_to_vault<'info>(
    a: &EngineTickCtx<'info>,
    unwrap_bump: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let pool = &a.pool;
    let mint = pool.mint;
    let sv_seeds: &[&[u8]] = &[SOL_VAULT_SEED, mint.as_ref(), &[pool.sol_vault_bump]];
    let uw_seeds: &[&[u8]] = &[UNWRAP_SEED, mint.as_ref(), &[unwrap_bump]];
    let rent = Rent::get()?.minimum_balance(TokenAccount::LEN);
    invoke_signed(
        &system_instruction::create_account(
            a.sol_vault.key,
            a.unwrap_wsol.key,
            rent,
            TokenAccount::LEN as u64,
            &token::ID,
        ),
        &[a.sol_vault.to_account_info(), a.unwrap_wsol.to_account_info(), a.system_program.to_account_info()],
        &[sv_seeds, uw_seeds],
    )?;
    token::initialize_account3(CpiContext::new(
        a.token_program.to_account_info(),
        token::InitializeAccount3 {
            account: a.unwrap_wsol.to_account_info(),
            mint: a.wsol_mint.to_account_info(),
            authority: a.pool.to_account_info(),
        },
    ))?;
    pool_token_transfer(
        &a.token_program,
        &a.engine_wsol.to_account_info(),
        &a.unwrap_wsol.to_account_info(),
        &a.pool,
        amount,
    )?;
    let seeds = pool_signer_seeds(pool);
    let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
    token::close_account(CpiContext::new_with_signer(
        a.token_program.to_account_info(),
        token::CloseAccount {
            account: a.unwrap_wsol.to_account_info(),
            destination: a.sol_vault.to_account_info(),
            authority: a.pool.to_account_info(),
        },
        &[&s],
    ))
}

fn engine_swap<'info>(a: &EngineTickCtx<'info>, sol_to_token: bool, amount_in: u64, min_out: u64) -> Result<()> {
    let seeds = pool_signer_seeds(&a.pool);
    let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
    let (input, output) = if sol_to_token {
        (a.engine_wsol.to_account_info(), a.engine_token.to_account_info())
    } else {
        (a.engine_token.to_account_info(), a.engine_wsol.to_account_info())
    };
    damm::swap(
        &SwapAccounts {
            pool_authority: &a.damm_pool_authority.to_account_info(),
            pool: &a.damm_pool.to_account_info(),
            input_token_account: &input,
            output_token_account: &output,
            token_a_vault: &a.damm_token_a_vault.to_account_info(),
            token_b_vault: &a.damm_token_b_vault.to_account_info(),
            token_a_mint: &a.mint.to_account_info(),
            token_b_mint: &a.wsol_mint.to_account_info(),
            payer: &a.pool.to_account_info(),
            token_a_program: &a.token_program.to_account_info(),
            token_b_program: &a.token_program.to_account_info(),
            event_authority: &a.damm_event_authority.to_account_info(),
            program: &a.damm_program.to_account_info(),
        },
        amount_in,
        min_out,
        &[&s],
    )
}

fn engine_tick_impl<'info>(mut ctx: Context<'_, '_, 'info, 'info, EngineTickCtx<'info>>) -> Result<()> {
    require!(ctx.accounts.pool.phase == Phase::Settled, LpError::NotSettled);
    require!(!ctx.accounts.config.paused, LpError::Paused);
    let slot = Clock::get()?.slot;
    let cfg = (*ctx.accounts.config).clone();
    let a = &mut ctx.accounts;

    // 1. claim DAMM v2 position fees to accounts owned by the Pool PDA
    let wsol_before = a.engine_wsol.amount;
    let tok_before = a.engine_token.amount;
    {
        let seeds = pool_signer_seeds(&a.pool);
        let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
        damm::claim_position_fee(
            &ClaimFeeAccounts {
                pool_authority: &a.damm_pool_authority.to_account_info(),
                pool: &a.damm_pool.to_account_info(),
                position: &a.damm_position.to_account_info(),
                token_a_account: &a.engine_token.to_account_info(),
                token_b_account: &a.engine_wsol.to_account_info(),
                token_a_vault: &a.damm_token_a_vault.to_account_info(),
                token_b_vault: &a.damm_token_b_vault.to_account_info(),
                token_a_mint: &a.mint.to_account_info(),
                token_b_mint: &a.wsol_mint.to_account_info(),
                position_nft_account: &a.position_nft_account.to_account_info(),
                owner: &a.pool.to_account_info(),
                token_a_program: &a.token_program.to_account_info(),
                token_b_program: &a.token_program.to_account_info(),
                event_authority: &a.damm_event_authority.to_account_info(),
                program: &a.damm_program.to_account_info(),
            },
            &[&s],
        )?;
    }
    a.engine_wsol.reload()?;
    a.engine_token.reload()?;
    let fee_sol = a.engine_wsol.amount.checked_sub(wsol_before).ok_or(LpError::MathOverflow)?;
    let fee_tok = a.engine_token.amount.checked_sub(tok_before).ok_or(LpError::MathOverflow)?;
    let (c_fee, p_fee, e_fee, b_fee) = split_fee(&cfg, fee_sol)?;
    {
        let pool = &mut a.pool;
        pool.creator_fees_accrued = pool.creator_fees_accrued.checked_add(c_fee).ok_or(LpError::MathOverflow)?;
        pool.protocol_fees_accrued = pool.protocol_fees_accrued.checked_add(p_fee).ok_or(LpError::MathOverflow)?;
        pool.engine_sol = pool.engine_sol.checked_add(e_fee).ok_or(LpError::MathOverflow)?;
        pool.burn_tank_lamports = pool.burn_tank_lamports.checked_add(b_fee).ok_or(LpError::MathOverflow)?;
        pool.engine_token = pool.engine_token.checked_add(fee_tok).ok_or(LpError::MathOverflow)?;
    }
    // caller tip comes out of the engine
    let tip = cfg.tick_tip_lamports.min(a.pool.engine_sol);
    a.pool.engine_sol -= tip;
    let unwrap_amt = c_fee.checked_add(p_fee).and_then(|v| v.checked_add(tip)).ok_or(LpError::MathOverflow)?;
    unwrap_to_vault(a, ctx.bumps.unwrap_wsol, unwrap_amt)?;
    a.engine_wsol.reload()?;
    vault_pay(
        &a.sol_vault.to_account_info(),
        &a.caller.to_account_info(),
        &a.system_program.to_account_info(),
        &a.pool,
        tip,
    )?;

    // 2. price vs anchor
    let view = read_pool(&a.damm_pool.to_account_info())?;
    let price_before = price_from_sqrt_q64(view.sqrt_price)?;
    a.damm_token_a_vault.reload()?;
    a.damm_token_b_vault.reload()?;
    let max_sol = bps_of(a.damm_token_b_vault.amount, cfg.tick_max_trade_bps)?;
    let max_tok = bps_of(a.damm_token_a_vault.amount, cfg.tick_max_trade_bps)?;
    let keep_bps = 10_000u16.saturating_sub(cfg.tick_slippage_bps);

    let mut action: u8 = 0;
    if below_anchor(&a.pool, price_before)? && a.pool.engine_sol > 0 {
        // catch
        let spend = bps_of(a.pool.engine_sol, a.pool.params.catch_max_bps)?.min(max_sol);
        if spend > 0 {
            let expect = to_u64(mul_div(spend as u128, PRICE_SCALE, price_before)?)?;
            let min_out = bps_of(expect, keep_bps)?;
            let t0 = a.engine_token.amount;
            engine_swap(a, true, spend, min_out)?;
            a.engine_token.reload()?;
            a.engine_wsol.reload()?;
            let got = a.engine_token.amount - t0;
            a.pool.engine_sol -= spend;
            a.pool.engine_token = a.pool.engine_token.checked_add(got).ok_or(LpError::MathOverflow)?;
            a.pool.catches = a.pool.catches.saturating_add(1);
            let after = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
            emit!(Catch {
                mint: a.pool.mint,
                sol_spent: spend,
                tokens_bought: got,
                price_before,
                price_after: after,
                anchor_price: a.pool.anchor_price,
                venue: VENUE_DAMM,
                slot,
            });
            action = 1;
        }
    } else if a.pool.engine_token > 0 && price_before >= a.pool.anchor_price {
        let release = above_anchor(&a.pool, price_before)? && engine_coin_heavy(&a.pool, price_before)?;
        let bps = if release { a.pool.params.release_max_bps } else { a.pool.params.drip_bps };
        let sell = bps_of(a.pool.engine_token, bps)?.min(max_tok);
        if sell > 0 {
            let expect = to_u64(mul_div(sell as u128, price_before, PRICE_SCALE)?)?;
            let min_out = bps_of(expect, keep_bps)?;
            let w0 = a.engine_wsol.amount;
            engine_swap(a, false, sell, min_out)?;
            a.engine_token.reload()?;
            a.engine_wsol.reload()?;
            let got = a.engine_wsol.amount - w0;
            a.pool.engine_token -= sell;
            a.pool.engine_sol = a.pool.engine_sol.checked_add(got).ok_or(LpError::MathOverflow)?;
            a.pool.releases = a.pool.releases.saturating_add(1);
            let after = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
            emit!(Release {
                mint: a.pool.mint,
                tokens_sold: sell,
                sol_received: got,
                price_before,
                price_after: after,
                anchor_price: a.pool.anchor_price,
                venue: VENUE_DAMM,
                slot,
            });
            action = if release { 2 } else { 3 };
        }
    }

    // anchor rolls after the decision so a fresh move is measured against the old reference
    roll_anchor(&mut a.pool, price_before, slot)?;

    // 2b. venue gap correction (DAMM v2 vs Raydium CPMM)
    let rem = ctx.remaining_accounts;
    if raydium::check_ray_accounts(&a.pool, rem)? {
        let damm_p = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
        let ray_p = raydium::ray_price(&rem[3], &rem[4])?;
        let gap_bps = a.pool.params.catch_drop_bps as u128;
        let (lo, hi) = if damm_p < ray_p { (damm_p, ray_p) } else { (ray_p, damm_p) };
        if lo > 0 && mul_div(hi - lo, BPS, lo)? >= gap_bps {
            let ray_sol_depth = raydium::token_amount(&rem[4])?;
            let spend = (a.pool.engine_sol / 10).min(max_sol).min(bps_of(ray_sol_depth, cfg.tick_max_trade_bps)?);
            if spend > 0 {
                let seeds = pool_signer_seeds(&a.pool);
                let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
                let t0 = a.engine_token.amount;
                let w0 = a.engine_wsol.amount;
                let damm_cheaper = damm_p < ray_p;
                if damm_cheaper {
                    engine_swap(a, true, spend, 0)?;
                } else {
                    raydium::ray_swap(rem, &a.pool.to_account_info(), &a.engine_wsol.to_account_info(), &a.engine_token.to_account_info(), true, &a.token_program.to_account_info(), &a.mint.to_account_info(), &a.wsol_mint.to_account_info(), spend, 0, &[&s])?;
                }
                a.engine_token.reload()?;
                let got = a.engine_token.amount - t0;
                if damm_cheaper {
                    raydium::ray_swap(rem, &a.pool.to_account_info(), &a.engine_token.to_account_info(), &a.engine_wsol.to_account_info(), false, &a.token_program.to_account_info(), &a.mint.to_account_info(), &a.wsol_mint.to_account_info(), got, 0, &[&s])?;
                } else {
                    engine_swap(a, false, got, 0)?;
                }
                a.engine_token.reload()?;
                a.engine_wsol.reload()?;
                // the round trip must not lose engine SOL
                require!(a.engine_wsol.amount >= w0, LpError::Slippage);
                let profit = a.engine_wsol.amount - w0;
                a.pool.engine_sol = a.pool.engine_sol.checked_add(profit).ok_or(LpError::MathOverflow)?;
                if action == 0 { action = 4; }
            }
        }
    }

    // 3. burn
    let tank = a.pool.burn_tank_lamports;
    if tank > 0 && tank >= cfg.burn_min_lamports {
        let spend = tank.min(max_sol);
        if spend > 0 {
            let price_now = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
            let expect = to_u64(mul_div(spend as u128, PRICE_SCALE, price_now)?)?;
            let min_out = bps_of(expect, keep_bps)?;
            let t0 = a.engine_token.amount;
            engine_swap(a, true, spend, min_out)?;
            a.engine_token.reload()?;
            a.engine_wsol.reload()?;
            let got = a.engine_token.amount - t0;
            pool_token_burn(
                &a.token_program,
                &a.mint.to_account_info(),
                &a.engine_token.to_account_info(),
                &a.pool,
                got,
            )?;
            a.engine_token.reload()?;
            a.pool.burn_tank_lamports -= spend;
            a.pool.total_burned = a.pool.total_burned.checked_add(got).ok_or(LpError::MathOverflow)?;
            a.pool.burns = a.pool.burns.saturating_add(1);
            emit!(Burn {
                mint: a.pool.mint,
                sol_spent: spend,
                tokens_burned: got,
                total_burned: a.pool.total_burned,
                venue: VENUE_DAMM,
                slot,
            });
        }
    }

    a.pool.ticks = a.pool.ticks.saturating_add(1);
    emit!(EngineTick {
        mint: a.pool.mint,
        caller: a.caller.key(),
        fees_claimed: fee_sol,
        action,
        price: price_before,
        anchor_price: a.pool.anchor_price,
        engine_sol: a.pool.engine_sol,
        engine_token: a.pool.engine_token,
        tip,
        slot,
    });
    Ok(())
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
pub struct CreateCoin<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = creator, mint::decimals = TOKEN_DECIMALS, mint::authority = pool)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = creator, space = 8 + Pool::INIT_SPACE, seeds = [POOL_SEED, mint.key().as_ref()], bump)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: system-owned PDA that holds the pool's SOL
    #[account(mut, seeds = [SOL_VAULT_SEED, mint.key().as_ref()], bump)]
    pub sol_vault: UncheckedAccount<'info>,
    #[account(init, payer = creator, associated_token::mint = mint, associated_token::authority = pool)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init, payer = creator, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump,
        token::mint = mint, token::authority = pool
    )]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: Metaplex metadata PDA, validated by the metadata program
    #[account(mut)]
    pub metadata: UncheckedAccount<'info>,
    pub token_metadata_program: Program<'info, Metadata>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, mint.key().as_ref()], bump = pool.bump, has_one = mint)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: system-owned PDA that holds the pool's SOL
    #[account(mut, seeds = [SOL_VAULT_SEED, mint.key().as_ref()], bump = pool.sol_vault_bump)]
    pub sol_vault: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = pool)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump = pool.engine_token_bump)]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = user, associated_token::mint = mint, associated_token::authority = user)]
    pub user_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimCreatorFees<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, seeds = [POOL_SEED, pool.mint.as_ref()], bump = pool.bump, has_one = creator)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: SOL vault PDA
    #[account(mut, seeds = [SOL_VAULT_SEED, pool.mint.as_ref()], bump = pool.sol_vault_bump)]
    pub sol_vault: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimProtocolFees<'info> {
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = protocol_treasury)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, pool.mint.as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: SOL vault PDA
    #[account(mut, seeds = [SOL_VAULT_SEED, pool.mint.as_ref()], bump = pool.sol_vault_bump)]
    pub sol_vault: UncheckedAccount<'info>,
    /// CHECK: fixed by config.protocol_treasury
    #[account(mut)]
    pub protocol_treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, mint.key().as_ref()], bump = pool.bump, has_one = mint)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: SOL vault PDA (pays DAMM account rent)
    #[account(mut, seeds = [SOL_VAULT_SEED, mint.key().as_ref()], bump = pool.sol_vault_bump)]
    pub sol_vault: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = pool)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump = pool.engine_token_bump)]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    #[account(
        init, payer = payer, seeds = [ENGINE_WSOL_SEED, mint.key().as_ref()], bump,
        token::mint = wsol_mint, token::authority = pool
    )]
    pub engine_wsol: Box<Account<'info, TokenAccount>>,
    /// ATA(sol_vault, mint); create it idempotently in the same transaction before settle
    #[account(mut, associated_token::mint = mint, associated_token::authority = sol_vault)]
    pub settle_token: Box<Account<'info, TokenAccount>>,
    /// ATA(sol_vault, WSOL); create it idempotently in the same transaction before settle
    #[account(mut, associated_token::mint = wsol_mint, associated_token::authority = sol_vault)]
    pub settle_wsol: Box<Account<'info, TokenAccount>>,
    #[account(address = WSOL_MINT)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// CHECK: DAMM v2 static config chosen by our config
    #[account(address = config.damm_config)]
    pub damm_config: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 pool authority
    #[account(address = DAMM_POOL_AUTHORITY)]
    pub damm_pool_authority: UncheckedAccount<'info>,
    /// CHECK: created by DAMM v2
    #[account(mut)]
    pub damm_pool: UncheckedAccount<'info>,
    /// CHECK: created by DAMM v2
    #[account(mut)]
    pub damm_position: UncheckedAccount<'info>,
    /// CHECK: position NFT mint, a PDA of this program, created by DAMM v2
    #[account(mut, seeds = [POSITION_NFT_SEED, mint.key().as_ref()], bump)]
    pub position_nft_mint: UncheckedAccount<'info>,
    /// CHECK: created by DAMM v2, owned by the Pool PDA
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: created by DAMM v2
    #[account(mut)]
    pub damm_token_a_vault: UncheckedAccount<'info>,
    /// CHECK: created by DAMM v2
    #[account(mut)]
    pub damm_token_b_vault: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 event authority
        pub damm_event_authority: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 program
    #[account(address = DAMM_PROGRAM_ID)]
    pub damm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    /// CHECK: Token-2022 program (position NFT)
    #[account(address = TOKEN_2022_ID)]
    pub token_2022_program: UncheckedAccount<'info>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct EngineTickCtx<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, mint.key().as_ref()], bump = pool.bump, has_one = mint, has_one = damm_pool, has_one = damm_position)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: SOL vault PDA
    #[account(mut, seeds = [SOL_VAULT_SEED, mint.key().as_ref()], bump = pool.sol_vault_bump)]
    pub sol_vault: UncheckedAccount<'info>,
    #[account(mut, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump = pool.engine_token_bump)]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [ENGINE_WSOL_SEED, mint.key().as_ref()], bump)]
    pub engine_wsol: Box<Account<'info, TokenAccount>>,
    /// CHECK: temp WSOL account PDA, created and closed in the instruction
    #[account(mut, seeds = [UNWRAP_SEED, mint.key().as_ref()], bump)]
    pub unwrap_wsol: UncheckedAccount<'info>,
    #[account(address = WSOL_MINT)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// CHECK: DAMM v2 pool authority
    #[account(address = DAMM_POOL_AUTHORITY)]
    pub damm_pool_authority: UncheckedAccount<'info>,
    /// CHECK: matched against pool.damm_pool
    #[account(mut)]
    pub damm_pool: UncheckedAccount<'info>,
    /// CHECK: matched against pool.damm_position
    #[account(mut)]
    pub damm_position: UncheckedAccount<'info>,
    /// CHECK: position NFT account held by the Pool PDA
    #[account(address = damm_position_nft_account_pda(&pool.position_nft_mint))]
    pub position_nft_account: UncheckedAccount<'info>,
    #[account(mut, address = damm_vault_pda(&mint.key(), &damm_pool.key()))]
    pub damm_token_a_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = damm_vault_pda(&WSOL_MINT, &damm_pool.key()))]
    pub damm_token_b_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: DAMM v2 event authority
    #[account(address = damm_event_authority_pda())]
    pub damm_event_authority: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 program
    #[account(address = DAMM_PROGRAM_ID)]
    pub damm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub use raydium::*;
