//! Custom pair pools: coins launched against any quote token on the pair list (USDC, wrapped BTC,
//! tokenized stocks and so on) instead of native SOL. The curve, the engine and the graduation
//! work exactly like the SOL pools; every amount the SOL pools count in lamports is counted here
//! in raw units of the quote token. All quote held by a pair pool sits in one token account, the
//! pool PDA's associated account for the quote mint; the pool's books split it between creator
//! fees, protocol fees, the engine and the burn tank. The quote may live under Token or
//! Token-2022, so quote moves are raw TransferChecked instructions to whichever program owns it.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::metadata::{
    create_metadata_accounts_v3, mpl_token_metadata::types::DataV2, CreateMetadataAccountsV3,
    Metadata,
};
use anchor_spl::token::{self, Mint, Token, TokenAccount};

use crate::damm::{self, *};
use crate::errors::LpError;
use crate::events::{self, *};
use crate::math::*;
use crate::state::*;
use crate::{above_anchor, above_ref, below_anchor, below_ref, engine_coin_heavy, pool_signer_seeds,
    pool_token_burn, pool_token_transfer, roll_anchor, split_fee};

pub const SPL_TOKEN_ID: Pubkey = anchor_spl::token::ID;

// ---------------------------------------------------------------- quote token helpers

fn is_token_program(k: &Pubkey) -> bool {
    *k == SPL_TOKEN_ID || *k == TOKEN_2022_ID
}

pub fn quote_ata(owner: &Pubkey, quote_program: &Pubkey, quote_mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), quote_program.as_ref(), quote_mint.as_ref()],
        &anchor_spl::associated_token::ID,
    )
    .0
}

/// Reads (mint, owner, amount) from a token account of either token program after checking
/// which program owns it. The first 72 bytes are the same in Token and Token-2022.
pub fn read_token(acc: &AccountInfo, program: &Pubkey) -> Result<(Pubkey, Pubkey, u64)> {
    require_keys_eq!(*acc.owner, *program, LpError::BadTokenAccount);
    let d = acc.try_borrow_data()?;
    require!(d.len() >= 165, LpError::BadTokenAccount);
    let mint = Pubkey::new_from_array(d[0..32].try_into().unwrap());
    let owner = Pubkey::new_from_array(d[32..64].try_into().unwrap());
    let amount = u64::from_le_bytes(d[64..72].try_into().unwrap());
    Ok((mint, owner, amount))
}

fn expect_token(acc: &AccountInfo, program: &Pubkey, mint: &Pubkey, owner: &Pubkey) -> Result<u64> {
    let (m, o, amount) = read_token(acc, program)?;
    require_keys_eq!(m, *mint, LpError::BadTokenAccount);
    require_keys_eq!(o, *owner, LpError::BadTokenAccount);
    Ok(amount)
}

pub fn quote_amount(acc: &AccountInfo, program: &Pubkey) -> Result<u64> {
    Ok(read_token(acc, program)?.2)
}

/// TransferChecked (instruction 12) on the quote's own token program.
fn quote_transfer<'info>(
    program: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    amount: u64,
    decimals: u8,
    signers: &[&[&[u8]]],
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let mut data = vec![12u8];
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(decimals);
    let ix = Instruction {
        program_id: *program.key,
        accounts: vec![
            AccountMeta::new(*from.key, false),
            AccountMeta::new_readonly(*mint.key, false),
            AccountMeta::new(*to.key, false),
            AccountMeta::new_readonly(*authority.key, true),
        ],
        data,
    };
    let infos = [from.clone(), mint.clone(), to.clone(), authority.clone(), program.clone()];
    if signers.is_empty() {
        invoke(&ix, &infos)?;
    } else {
        invoke_signed(&ix, &infos, signers)?;
    }
    Ok(())
}

fn pool_quote_out<'info>(
    pool: &Account<'info, Pool>,
    program: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    amount: u64,
    decimals: u8,
) -> Result<()> {
    let seeds = pool_signer_seeds(pool);
    let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
    quote_transfer(program, vault, mint, to, &pool.to_account_info(), amount, decimals, &[&s])
}

fn check_quote_vault(pool: &Pool, pool_key: &Pubkey, vault: &AccountInfo) -> Result<u64> {
    require_keys_eq!(*vault.key, quote_ata(pool_key, &pool.quote_program, &pool.quote_mint), LpError::AccountMismatch);
    expect_token(vault, &pool.quote_program, &pool.quote_mint, pool_key)
}

// ---------------------------------------------------------------- admin: the pair list

pub fn add_pair_impl(ctx: Context<AddPair>, args: PairArgs) -> Result<()> {
    let q = &ctx.accounts.quote_mint;
    require!(is_token_program(q.owner), LpError::BadTokenAccount);
    let decimals = {
        let d = q.try_borrow_data()?;
        require!(d.len() >= 82, LpError::BadTokenAccount);
        d[44]
    };
    require!(args.initial_virtual_quote > 0 && args.settle_target > 0, LpError::InvalidFeeConfig);
    let p = &mut ctx.accounts.pair;
    p.quote_mint = q.key();
    p.quote_program = *q.owner;
    p.decimals = decimals;
    p.initial_virtual_quote = args.initial_virtual_quote;
    p.settle_target = args.settle_target;
    p.burn_min = args.burn_min;
    p.enabled = args.enabled;
    p.coins_created = 0;
    p.bump = ctx.bumps.pair;
    Ok(())
}

pub fn update_pair_impl(ctx: Context<UpdatePair>, args: PairArgs) -> Result<()> {
    require!(args.initial_virtual_quote > 0 && args.settle_target > 0, LpError::InvalidFeeConfig);
    let p = &mut ctx.accounts.pair;
    p.initial_virtual_quote = args.initial_virtual_quote;
    p.settle_target = args.settle_target;
    p.burn_min = args.burn_min;
    p.enabled = args.enabled;
    Ok(())
}

// ---------------------------------------------------------------- create

pub fn create_coin_pair_impl(ctx: Context<CreateCoinPair>, name: String, symbol: String, uri: String) -> Result<()> {
    require!(!ctx.accounts.config.paused, LpError::Paused);
    require!(ctx.accounts.pair.enabled, LpError::PairDisabled);
    require!(!name.is_empty() && name.len() <= 32, LpError::InvalidString);
    require!(!symbol.is_empty() && symbol.len() <= 10, LpError::InvalidString);
    require!(uri.len() <= 200, LpError::InvalidString);

    let cfg = &ctx.accounts.config;
    let mint_key = ctx.accounts.mint.key();
    let pool_key = ctx.accounts.pool.key();
    let pool_bump = ctx.bumps.pool;
    let pool_seeds: &[&[u8]] = &[POOL_SEED, mint_key.as_ref(), &[pool_bump]];
    let signer = &[pool_seeds];

    // The SOL vault still exists for pair pools: it holds the SOL that pays the graduation
    // pool's account rent, so the creator funds it with that rent up front.
    let rent = Rent::get()?;
    let base = rent
        .minimum_balance(0)
        .checked_add(rent.minimum_balance(TokenAccount::LEN))
        .and_then(|v| v.checked_add(cfg.settle_rent_lamports))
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

    // the pool's quote account: its associated account for the quote mint
    require_keys_eq!(
        ctx.accounts.quote_vault.key(),
        quote_ata(&pool_key, &ctx.accounts.pair.quote_program, &ctx.accounts.pair.quote_mint),
        LpError::AccountMismatch
    );
    invoke(
        &Instruction {
            program_id: anchor_spl::associated_token::ID,
            accounts: vec![
                AccountMeta::new(ctx.accounts.creator.key(), true),
                AccountMeta::new(ctx.accounts.quote_vault.key(), false),
                AccountMeta::new_readonly(pool_key, false),
                AccountMeta::new_readonly(ctx.accounts.quote_mint.key(), false),
                AccountMeta::new_readonly(ctx.accounts.system_program.key(), false),
                AccountMeta::new_readonly(ctx.accounts.quote_program.key(), false),
            ],
            data: vec![1], // CreateIdempotent
        },
        &[
            ctx.accounts.creator.to_account_info(),
            ctx.accounts.quote_vault.to_account_info(),
            ctx.accounts.pool.to_account_info(),
            ctx.accounts.quote_mint.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            ctx.accounts.quote_program.to_account_info(),
            ctx.accounts.associated_token_program.to_account_info(),
        ],
    )?;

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
    let pair = &ctx.accounts.pair;
    let pool = &mut ctx.accounts.pool;
    pool.mint = mint_key;
    pool.creator = ctx.accounts.creator.key();
    pool.virtual_sol = pair.initial_virtual_quote;
    pool.virtual_token = cfg.initial_virtual_token;
    pool.real_sol = 0;
    pool.real_token = cfg.curve_token_supply;
    pool.k = (pair.initial_virtual_quote as u128)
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
    pool.quote_mint = pair.quote_mint;
    pool.quote_program = pair.quote_program;

    let virtual_sol = pool.virtual_sol;
    let virtual_token = pool.virtual_token;
    let creator = pool.creator;
    ctx.accounts.config.coins_created = ctx.accounts.config.coins_created.checked_add(1).ok_or(LpError::MathOverflow)?;
    ctx.accounts.pair.coins_created = ctx.accounts.pair.coins_created.saturating_add(1);

    emit!(CoinCreated {
        mint: mint_key,
        pool: pool_key,
        creator,
        name,
        symbol,
        uri,
        virtual_sol,
        virtual_token,
        slot: clock.slot,
    });
    emit!(PairCoinCreated { mint: mint_key, quote_mint: ctx.accounts.pair.quote_mint });
    Ok(())
}

// ---------------------------------------------------------------- curve trades

fn distribute_fee(pool: &mut Pool, cfg: &Config, fee: u64) -> Result<()> {
    let (creator, protocol, engine, burn) = split_fee(cfg, fee)?;
    pool.creator_fees_accrued = pool.creator_fees_accrued.checked_add(creator).ok_or(LpError::MathOverflow)?;
    pool.protocol_fees_accrued = pool.protocol_fees_accrued.checked_add(protocol).ok_or(LpError::MathOverflow)?;
    pool.engine_sol = pool.engine_sol.checked_add(engine).ok_or(LpError::MathOverflow)?;
    pool.burn_tank_lamports = pool.burn_tank_lamports.checked_add(burn).ok_or(LpError::MathOverflow)?;
    Ok(())
}

pub fn buy_pair_impl(ctx: Context<TradePair>, quote_in: u64, min_tokens_out: u64) -> Result<()> {
    let a = ctx.accounts;
    require!(!a.config.paused, LpError::Paused);
    require!(quote_in > 0, LpError::ZeroAmount);
    require!(a.pool.phase == Phase::Curve, LpError::NotCurve);
    let pool_key = a.pool.key();
    check_quote_vault(&a.pool, &pool_key, &a.quote_vault)?;
    expect_token(&a.user_quote, &a.pool.quote_program, &a.pool.quote_mint, &a.user.key())?;
    let slot = Clock::get()?.slot;
    let cfg = (*a.config).clone();

    let p0 = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    roll_anchor(&mut a.pool, p0, slot)?;
    let pre_price = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;

    let mut fee = bps_of(quote_in, cfg.fee_bps)?;
    let mut net = quote_in.checked_sub(fee).ok_or(LpError::MathOverflow)?;
    let mut tokens = curve_tokens_out(a.pool.virtual_sol, a.pool.virtual_token, net)?;
    if tokens > a.pool.real_token {
        tokens = a.pool.real_token;
        require!(tokens > 0, LpError::CurveExhausted);
        net = curve_sol_for_tokens(a.pool.virtual_sol, a.pool.virtual_token, tokens)?;
        fee = to_u64(mul_div(net as u128, cfg.fee_bps as u128, (10_000 - cfg.fee_bps) as u128)?)?;
    }
    require!(tokens >= min_tokens_out, LpError::Slippage);
    let total_in = net.checked_add(fee).ok_or(LpError::MathOverflow)?;

    quote_transfer(
        &a.quote_program.to_account_info(),
        &a.user_quote.to_account_info(),
        &a.quote_mint.to_account_info(),
        &a.quote_vault.to_account_info(),
        &a.user.to_account_info(),
        total_in,
        a.pair.decimals,
        &[],
    )?;
    {
        let pool = &mut a.pool;
        pool.virtual_sol = pool.virtual_sol.checked_add(net).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_add(net).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
        pool.volume_sol = pool.volume_sol.saturating_add(total_in);
        distribute_fee(pool, &cfg, fee)?;
    }
    pool_token_transfer(&a.token_program, &a.token_vault.to_account_info(), &a.user_token.to_account_info(), &a.pool, tokens)?;

    let price = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    emit!(events::Trade {
        mint: a.mint.key(),
        trader: a.user.key(),
        is_buy: true,
        sol_amount: total_in,
        token_amount: tokens,
        fee,
        virtual_sol: a.pool.virtual_sol,
        virtual_token: a.pool.virtual_token,
        real_sol: a.pool.real_sol,
        price,
        anchor_price: a.pool.anchor_price,
        slot,
    });
    curve_release(a, tokens, pre_price, slot)?;
    curve_burn(a, slot)?;
    Ok(())
}

pub fn sell_pair_impl(ctx: Context<TradePair>, tokens_in: u64, min_quote_out: u64) -> Result<()> {
    let a = ctx.accounts;
    require!(!a.config.paused, LpError::Paused);
    require!(tokens_in > 0, LpError::ZeroAmount);
    require!(a.pool.phase == Phase::Curve, LpError::NotCurve);
    let pool_key = a.pool.key();
    check_quote_vault(&a.pool, &pool_key, &a.quote_vault)?;
    expect_token(&a.user_quote, &a.pool.quote_program, &a.pool.quote_mint, &a.user.key())?;
    let slot = Clock::get()?.slot;
    let cfg = (*a.config).clone();

    let p0 = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    roll_anchor(&mut a.pool, p0, slot)?;
    let pre_price = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;

    let gross = curve_sol_out(a.pool.virtual_sol, a.pool.virtual_token, tokens_in)?;
    require!(gross <= a.pool.real_sol, LpError::CurveExhausted);
    let fee = bps_of(gross, cfg.fee_bps)?;
    let net = gross.checked_sub(fee).ok_or(LpError::MathOverflow)?;
    require!(net >= min_quote_out, LpError::Slippage);
    require!(net > 0, LpError::ZeroAmount);

    token::transfer(
        CpiContext::new(
            a.token_program.to_account_info(),
            token::Transfer {
                from: a.user_token.to_account_info(),
                to: a.token_vault.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        tokens_in,
    )?;
    {
        let pool = &mut a.pool;
        pool.virtual_sol = pool.virtual_sol.checked_sub(gross).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_add(tokens_in).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_sub(gross).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_add(tokens_in).ok_or(LpError::MathOverflow)?;
        pool.volume_sol = pool.volume_sol.saturating_add(gross);
        distribute_fee(pool, &cfg, fee)?;
    }
    pool_quote_out(
        &a.pool,
        &a.quote_program.to_account_info(),
        &a.quote_vault.to_account_info(),
        &a.quote_mint.to_account_info(),
        &a.user_quote.to_account_info(),
        net,
        a.pair.decimals,
    )?;

    let price = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    emit!(events::Trade {
        mint: a.mint.key(),
        trader: a.user.key(),
        is_buy: false,
        sol_amount: net,
        token_amount: tokens_in,
        fee,
        virtual_sol: a.pool.virtual_sol,
        virtual_token: a.pool.virtual_token,
        real_sol: a.pool.real_sol,
        price,
        anchor_price: a.pool.anchor_price,
        slot,
    });
    curve_catch(a, tokens_in, pre_price, slot)?;
    curve_burn(a, slot)?;
    Ok(())
}

// The engine's curve moves only shift tokens and the pool's books; the quote never leaves the vault.
fn curve_catch(a: &mut TradePair, tokens_sold: u64, pre_price: u128, slot: u64) -> Result<()> {
    let price_before = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    let reference = a.pool.anchor_price.max(pre_price);
    if !below_ref(&a.pool, reference, price_before)? || a.pool.engine_sol == 0 {
        return Ok(());
    }
    let want_tokens = bps_of(tokens_sold, a.pool.params.catch_max_bps)?;
    if want_tokens == 0 || want_tokens >= a.pool.real_token {
        return Ok(());
    }
    let needed = curve_sol_for_tokens(a.pool.virtual_sol, a.pool.virtual_token, want_tokens)?;
    let spend = needed.min(a.pool.engine_sol);
    let bought = curve_tokens_out(a.pool.virtual_sol, a.pool.virtual_token, spend)?;
    if bought == 0 || bought > a.pool.real_token {
        return Ok(());
    }
    {
        let pool = &mut a.pool;
        pool.engine_sol -= spend;
        pool.virtual_sol = pool.virtual_sol.checked_add(spend).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_sub(bought).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_add(spend).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_sub(bought).ok_or(LpError::MathOverflow)?;
        pool.engine_token = pool.engine_token.checked_add(bought).ok_or(LpError::MathOverflow)?;
        pool.catches = pool.catches.saturating_add(1);
    }
    pool_token_transfer(&a.token_program, &a.token_vault.to_account_info(), &a.engine_token.to_account_info(), &a.pool, bought)?;
    let price_after = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    emit!(Catch {
        mint: a.pool.mint,
        sol_spent: spend,
        tokens_bought: bought,
        price_before,
        price_after,
        anchor_price: a.pool.anchor_price,
        venue: VENUE_CURVE,
        slot,
    });
    Ok(())
}

fn curve_release(a: &mut TradePair, bought_by_user: u64, pre_price: u128, slot: u64) -> Result<()> {
    let price_before = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    let reference = a.pool.anchor_price.min(pre_price);
    if a.pool.engine_token == 0 || !above_ref(&a.pool, reference, price_before)? || !engine_coin_heavy(&a.pool, price_before)? {
        return Ok(());
    }
    let sell = bps_of(bought_by_user, a.pool.params.release_max_bps)?.min(a.pool.engine_token);
    if sell == 0 {
        return Ok(());
    }
    let out = curve_sol_out(a.pool.virtual_sol, a.pool.virtual_token, sell)?;
    if out == 0 || out > a.pool.real_sol {
        return Ok(());
    }
    {
        let pool = &mut a.pool;
        pool.engine_token -= sell;
        pool.engine_sol = pool.engine_sol.checked_add(out).ok_or(LpError::MathOverflow)?;
        pool.virtual_sol = pool.virtual_sol.checked_sub(out).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_add(sell).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_sub(out).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_add(sell).ok_or(LpError::MathOverflow)?;
        pool.releases = pool.releases.saturating_add(1);
    }
    pool_token_transfer(&a.token_program, &a.engine_token.to_account_info(), &a.token_vault.to_account_info(), &a.pool, sell)?;
    let price_after = curve_price(a.pool.virtual_sol, a.pool.virtual_token)?;
    emit!(Release {
        mint: a.pool.mint,
        tokens_sold: sell,
        sol_received: out,
        price_before,
        price_after,
        anchor_price: a.pool.anchor_price,
        venue: VENUE_CURVE,
        slot,
    });
    Ok(())
}

fn curve_burn(a: &mut TradePair, slot: u64) -> Result<()> {
    let tank = a.pool.burn_tank_lamports;
    if tank == 0 || tank < a.pair.burn_min {
        return Ok(());
    }
    let tokens = curve_tokens_out(a.pool.virtual_sol, a.pool.virtual_token, tank)?;
    if tokens == 0 || tokens > a.pool.real_token {
        return Ok(());
    }
    {
        let pool = &mut a.pool;
        pool.burn_tank_lamports = 0;
        pool.virtual_sol = pool.virtual_sol.checked_add(tank).ok_or(LpError::MathOverflow)?;
        pool.virtual_token = pool.virtual_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
        pool.real_sol = pool.real_sol.checked_add(tank).ok_or(LpError::MathOverflow)?;
        pool.real_token = pool.real_token.checked_sub(tokens).ok_or(LpError::MathOverflow)?;
        pool.total_burned = pool.total_burned.checked_add(tokens).ok_or(LpError::MathOverflow)?;
        pool.burns = pool.burns.saturating_add(1);
    }
    pool_token_burn(&a.token_program, &a.mint.to_account_info(), &a.token_vault.to_account_info(), &a.pool, tokens)?;
    emit!(Burn {
        mint: a.pool.mint,
        sol_spent: tank,
        tokens_burned: tokens,
        total_burned: a.pool.total_burned,
        venue: VENUE_CURVE,
        slot,
    });
    Ok(())
}

// ---------------------------------------------------------------- fees

pub fn claim_creator_fees_pair_impl(ctx: Context<ClaimFeesPair>) -> Result<()> {
    let a = ctx.accounts;
    require_keys_eq!(a.recipient.key(), a.pool.creator, LpError::AccountMismatch);
    claim_to(a, true)
}

pub fn claim_protocol_fees_pair_impl(ctx: Context<ClaimFeesPair>) -> Result<()> {
    let a = ctx.accounts;
    require_keys_eq!(a.recipient.key(), a.config.protocol_treasury, LpError::AccountMismatch);
    claim_to(a, false)
}

fn claim_to(a: &mut ClaimFeesPair, creator: bool) -> Result<()> {
    let pool_key = a.pool.key();
    check_quote_vault(&a.pool, &pool_key, &a.quote_vault)?;
    expect_token(&a.recipient_quote, &a.pool.quote_program, &a.pool.quote_mint, &a.recipient.key())?;
    let amount = if creator { a.pool.creator_fees_accrued } else { a.pool.protocol_fees_accrued };
    require!(amount > 0, LpError::NothingToClaim);
    if creator {
        a.pool.creator_fees_accrued = 0;
    } else {
        a.pool.protocol_fees_accrued = 0;
    }
    pool_quote_out(
        &a.pool,
        &a.quote_program.to_account_info(),
        &a.quote_vault.to_account_info(),
        &a.quote_mint.to_account_info(),
        &a.recipient_quote.to_account_info(),
        amount,
        a.pair.decimals,
    )?;
    emit!(FeesClaimed {
        mint: a.pool.mint,
        recipient: a.recipient.key(),
        is_creator: creator,
        amount,
        slot: Clock::get()?.slot,
    });
    Ok(())
}

// ---------------------------------------------------------------- graduation

pub fn settle_pair_impl<'info>(ctx: Context<'_, '_, 'info, 'info, SettlePair<'info>>) -> Result<()> {
    let cfg = (*ctx.accounts.config).clone();
    let pair = (*ctx.accounts.pair).clone();
    require!(ctx.accounts.pool.phase == Phase::Curve, LpError::NotCurve);
    require!(ctx.accounts.pool.real_sol >= pair.settle_target, LpError::SettleTargetNotReached);
    let slot = Clock::get()?.slot;
    let mint_key = ctx.accounts.mint.key();
    let pool_key = ctx.accounts.pool.key();
    let snap = (*ctx.accounts.pool).clone();
    let qp = snap.quote_program;
    let qm = snap.quote_mint;
    check_quote_vault(&snap, &pool_key, &ctx.accounts.quote_vault)?;
    let sv_key = ctx.accounts.sol_vault.key();
    require_keys_eq!(ctx.accounts.settle_quote.key(), quote_ata(&sv_key, &qp, &qm), LpError::AccountMismatch);
    expect_token(&ctx.accounts.settle_quote, &qp, &qm, &sv_key)?;
    {
        let a = &ctx.accounts;
        let dp = damm_pool_pda(&cfg.damm_config, &mint_key, &qm);
        require_keys_eq!(a.damm_pool.key(), dp, LpError::AccountMismatch);
        let nft = a.position_nft_mint.key();
        require_keys_eq!(a.damm_position.key(), damm_position_pda(&nft), LpError::AccountMismatch);
        require_keys_eq!(a.position_nft_account.key(), damm_position_nft_account_pda(&nft), LpError::AccountMismatch);
        require_keys_eq!(a.damm_token_a_vault.key(), damm_vault_pda(&mint_key, &dp), LpError::AccountMismatch);
        require_keys_eq!(a.damm_token_b_vault.key(), damm_vault_pda(&qm, &dp), LpError::AccountMismatch);
        require_keys_eq!(a.damm_event_authority.key(), damm_event_authority_pda(), LpError::AccountMismatch);
    }

    // all of the curve's quote goes to the pool; rent was paid in SOL at launch
    let quote_total = snap.real_sol;
    let vault_balance = ctx.accounts.token_vault.amount;
    let tokens_at_price = to_u64(mul_div(quote_total as u128, snap.virtual_token as u128, snap.virtual_sol as u128)?)?;
    let tokens_total = tokens_at_price.min(vault_balance);
    require!(tokens_total > 0 && quote_total > 0, LpError::CurveExhausted);

    pool_token_transfer(&ctx.accounts.token_program, &ctx.accounts.token_vault.to_account_info(), &ctx.accounts.settle_token.to_account_info(), &ctx.accounts.pool, tokens_total)?;
    pool_quote_out(
        &ctx.accounts.pool,
        &ctx.accounts.quote_program.to_account_info(),
        &ctx.accounts.quote_vault.to_account_info(),
        &ctx.accounts.quote_mint.to_account_info(),
        &ctx.accounts.settle_quote.to_account_info(),
        quote_total,
        pair.decimals,
    )?;

    let (sqrt_min, sqrt_max) = read_config_range(&ctx.accounts.damm_config.to_account_info())?;
    let sqrt_price = sqrt_price_q64(tokens_total, quote_total)?;
    let liquidity = damm_liquidity(tokens_total, quote_total, sqrt_price, sqrt_min, sqrt_max)?;

    let sv_seeds: &[&[u8]] = &[SOL_VAULT_SEED, mint_key.as_ref(), &[snap.sol_vault_bump]];
    let nft_seeds: &[&[u8]] = &[POSITION_NFT_SEED, mint_key.as_ref(), &[ctx.bumps.position_nft_mint]];
    // a quote that DAMM only accepts with a token badge passes [any, badge] as remaining accounts
    let extra: Vec<AccountInfo<'info>> = ctx.remaining_accounts.iter().take(2).cloned().collect();
    damm::initialize_pool_with(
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
            token_b_mint: &ctx.accounts.quote_mint.to_account_info(),
            token_a_vault: &ctx.accounts.damm_token_a_vault.to_account_info(),
            token_b_vault: &ctx.accounts.damm_token_b_vault.to_account_info(),
            payer_token_a: &ctx.accounts.settle_token.to_account_info(),
            payer_token_b: &ctx.accounts.settle_quote.to_account_info(),
            token_a_program: &ctx.accounts.token_program.to_account_info(),
            token_b_program: &ctx.accounts.quote_program.to_account_info(),
            token_2022_program: &ctx.accounts.token_2022_program.to_account_info(),
            system_program: &ctx.accounts.system_program.to_account_info(),
            event_authority: &ctx.accounts.damm_event_authority.to_account_info(),
            program: &ctx.accounts.damm_program.to_account_info(),
        },
        liquidity,
        sqrt_price,
        &[sv_seeds, nft_seeds],
        &extra,
    )?;

    // dust left in the settle accounts goes back: coin to the engine, quote to the vault
    ctx.accounts.settle_token.reload()?;
    let dust_tok = ctx.accounts.settle_token.amount;
    let dust_quote = quote_amount(&ctx.accounts.settle_quote, &qp)?;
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
    quote_transfer(
        &ctx.accounts.quote_program.to_account_info(),
        &ctx.accounts.settle_quote.to_account_info(),
        &ctx.accounts.quote_mint.to_account_info(),
        &ctx.accounts.quote_vault.to_account_info(),
        &ctx.accounts.sol_vault.to_account_info(),
        dust_quote,
        pair.decimals,
        sv_signer,
    )?;

    // the unsold remainder is burned
    ctx.accounts.token_vault.reload()?;
    let to_burn = ctx.accounts.token_vault.amount;
    pool_token_burn(&ctx.accounts.token_program, &ctx.accounts.mint.to_account_info(), &ctx.accounts.token_vault.to_account_info(), &ctx.accounts.pool, to_burn)?;

    // whatever the vault holds beyond the fee books and the burn tank belongs to the engine
    let vault_now = quote_amount(&ctx.accounts.quote_vault, &qp)?;
    let booked = snap
        .creator_fees_accrued
        .checked_add(snap.protocol_fees_accrued)
        .and_then(|v| v.checked_add(snap.burn_tank_lamports))
        .ok_or(LpError::MathOverflow)?;
    let engine_quote = vault_now.saturating_sub(booked);

    let pool = &mut ctx.accounts.pool;
    pool.engine_sol = engine_quote;
    pool.engine_token = pool.engine_token.checked_add(dust_tok).ok_or(LpError::MathOverflow)?;
    pool.total_burned = pool.total_burned.checked_add(to_burn).ok_or(LpError::MathOverflow)?;
    pool.real_sol = 0;
    pool.real_token = 0;
    pool.phase = Phase::Settled;
    pool.damm_pool = ctx.accounts.damm_pool.key();
    pool.damm_position = ctx.accounts.damm_position.key();
    pool.position_nft_mint = ctx.accounts.position_nft_mint.key();
    pool.settled_slot = slot;
    pool.anchor_price = price_from_sqrt_q64(sqrt_price)?;
    pool.anchor_slot = slot;

    emit!(Settled {
        mint: mint_key,
        damm_pool: pool.damm_pool,
        damm_position: pool.damm_position,
        position_nft_mint: pool.position_nft_mint,
        sol_to_pool: quote_total - dust_quote,
        tokens_to_pool: tokens_total - dust_tok,
        tokens_burned: to_burn,
        sqrt_price,
        liquidity,
        slot,
    });
    Ok(())
}

// ---------------------------------------------------------------- engine after graduation

fn engine_swap_pair(a: &EngineTickPair, quote_to_token: bool, amount_in: u64, min_out: u64) -> Result<()> {
    let seeds = pool_signer_seeds(&a.pool);
    let s: Vec<&[u8]> = seeds.iter().map(|v| v.as_slice()).collect();
    let (input, output) = if quote_to_token {
        (a.quote_vault.to_account_info(), a.engine_token.to_account_info())
    } else {
        (a.engine_token.to_account_info(), a.quote_vault.to_account_info())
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
            token_b_mint: &a.quote_mint.to_account_info(),
            payer: &a.pool.to_account_info(),
            token_a_program: &a.token_program.to_account_info(),
            token_b_program: &a.quote_program.to_account_info(),
            event_authority: &a.damm_event_authority.to_account_info(),
            program: &a.damm_program.to_account_info(),
        },
        amount_in,
        min_out,
        &[&s],
    )
}

pub fn engine_tick_pair_impl(ctx: Context<EngineTickPair>) -> Result<()> {
    require!(ctx.accounts.pool.phase == Phase::Settled, LpError::NotSettled);
    require!(!ctx.accounts.config.paused, LpError::Paused);
    let slot = Clock::get()?.slot;
    let cfg = (*ctx.accounts.config).clone();
    let a = ctx.accounts;
    let pool_key = a.pool.key();
    let qp = a.pool.quote_program;
    check_quote_vault(&a.pool, &pool_key, &a.quote_vault)?;
    {
        let dp = a.damm_pool.key();
        require_keys_eq!(a.damm_token_a_vault.key(), damm_vault_pda(&a.mint.key(), &dp), LpError::AccountMismatch);
        require_keys_eq!(a.damm_token_b_vault.key(), damm_vault_pda(&a.pool.quote_mint, &dp), LpError::AccountMismatch);
    }

    // 1. position fees into the pool's accounts, split like curve fees
    let q_before = quote_amount(&a.quote_vault, &qp)?;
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
                token_b_account: &a.quote_vault.to_account_info(),
                token_a_vault: &a.damm_token_a_vault.to_account_info(),
                token_b_vault: &a.damm_token_b_vault.to_account_info(),
                token_a_mint: &a.mint.to_account_info(),
                token_b_mint: &a.quote_mint.to_account_info(),
                position_nft_account: &a.position_nft_account.to_account_info(),
                owner: &a.pool.to_account_info(),
                token_a_program: &a.token_program.to_account_info(),
                token_b_program: &a.quote_program.to_account_info(),
                event_authority: &a.damm_event_authority.to_account_info(),
                program: &a.damm_program.to_account_info(),
            },
            &[&s],
        )?;
    }
    a.engine_token.reload()?;
    let fee_q = quote_amount(&a.quote_vault, &qp)?.saturating_sub(q_before);
    let fee_tok = a.engine_token.amount.saturating_sub(tok_before);
    let (c_fee, p_fee, e_fee, b_fee) = split_fee(&cfg, fee_q)?;
    {
        let pool = &mut a.pool;
        pool.creator_fees_accrued = pool.creator_fees_accrued.checked_add(c_fee).ok_or(LpError::MathOverflow)?;
        pool.protocol_fees_accrued = pool.protocol_fees_accrued.checked_add(p_fee).ok_or(LpError::MathOverflow)?;
        pool.engine_sol = pool.engine_sol.checked_add(e_fee).ok_or(LpError::MathOverflow)?;
        pool.burn_tank_lamports = pool.burn_tank_lamports.checked_add(b_fee).ok_or(LpError::MathOverflow)?;
        pool.engine_token = pool.engine_token.checked_add(fee_tok).ok_or(LpError::MathOverflow)?;
    }

    // 2. price vs anchor
    let price_before = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
    let max_q = bps_of(quote_amount(&a.damm_token_b_vault, &qp)?, cfg.tick_max_trade_bps)?;
    let max_tok = bps_of(read_token(&a.damm_token_a_vault, &SPL_TOKEN_ID)?.2, cfg.tick_max_trade_bps)?;
    let keep_bps = 10_000u16.saturating_sub(cfg.tick_slippage_bps);

    let mut action: u8 = 0;
    if below_anchor(&a.pool, price_before)? && a.pool.engine_sol > 0 {
        let spend = bps_of(a.pool.engine_sol, a.pool.params.catch_max_bps)?.min(max_q);
        if spend > 0 {
            let expect = to_u64(mul_div(spend as u128, PRICE_SCALE, price_before)?)?;
            let t0 = a.engine_token.amount;
            engine_swap_pair(a, true, spend, bps_of(expect, keep_bps)?)?;
            a.engine_token.reload()?;
            let got = a.engine_token.amount.saturating_sub(t0);
            a.pool.engine_sol -= spend;
            a.pool.engine_token = a.pool.engine_token.checked_add(got).ok_or(LpError::MathOverflow)?;
            a.pool.catches = a.pool.catches.saturating_add(1);
            let after = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
            emit!(Catch { mint: a.pool.mint, sol_spent: spend, tokens_bought: got, price_before, price_after: after, anchor_price: a.pool.anchor_price, venue: VENUE_DAMM, slot });
            action = 1;
        }
    } else if a.pool.engine_token > 0 && price_before >= a.pool.anchor_price {
        let release = above_anchor(&a.pool, price_before)? && engine_coin_heavy(&a.pool, price_before)?;
        let bps = if release { a.pool.params.release_max_bps } else { a.pool.params.drip_bps };
        let sell = bps_of(a.pool.engine_token, bps)?.min(max_tok);
        if sell > 0 {
            let expect = to_u64(mul_div(sell as u128, price_before, PRICE_SCALE)?)?;
            let q0 = quote_amount(&a.quote_vault, &qp)?;
            engine_swap_pair(a, false, sell, bps_of(expect, keep_bps)?)?;
            a.engine_token.reload()?;
            let got = quote_amount(&a.quote_vault, &qp)?.saturating_sub(q0);
            a.pool.engine_token -= sell;
            a.pool.engine_sol = a.pool.engine_sol.checked_add(got).ok_or(LpError::MathOverflow)?;
            a.pool.releases = a.pool.releases.saturating_add(1);
            let after = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
            emit!(Release { mint: a.pool.mint, tokens_sold: sell, sol_received: got, price_before, price_after: after, anchor_price: a.pool.anchor_price, venue: VENUE_DAMM, slot });
            action = if release { 2 } else { 3 };
        }
    }
    roll_anchor(&mut a.pool, price_before, slot)?;

    // 3. burn
    let tank = a.pool.burn_tank_lamports;
    if tank > 0 && tank >= a.pair.burn_min {
        let spend = tank.min(max_q);
        if spend > 0 {
            let price_now = price_from_sqrt_q64(read_pool(&a.damm_pool.to_account_info())?.sqrt_price)?;
            let expect = to_u64(mul_div(spend as u128, PRICE_SCALE, price_now)?)?;
            let t0 = a.engine_token.amount;
            engine_swap_pair(a, true, spend, bps_of(expect, keep_bps)?)?;
            a.engine_token.reload()?;
            let got = a.engine_token.amount.saturating_sub(t0);
            pool_token_burn(&a.token_program, &a.mint.to_account_info(), &a.engine_token.to_account_info(), &a.pool, got)?;
            a.engine_token.reload()?;
            a.pool.burn_tank_lamports -= spend;
            a.pool.total_burned = a.pool.total_burned.checked_add(got).ok_or(LpError::MathOverflow)?;
            a.pool.burns = a.pool.burns.saturating_add(1);
            emit!(Burn { mint: a.pool.mint, sol_spent: spend, tokens_burned: got, total_burned: a.pool.total_burned, venue: VENUE_DAMM, slot });
        }
    }

    a.pool.ticks = a.pool.ticks.saturating_add(1);
    emit!(EngineTick {
        mint: a.pool.mint,
        caller: a.caller.key(),
        fees_claimed: fee_q,
        action,
        price: price_before,
        anchor_price: a.pool.anchor_price,
        engine_sol: a.pool.engine_sol,
        engine_token: a.pool.engine_token,
        tip: 0,
        slot,
    });
    Ok(())
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct AddPair<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: any mint of the Token or Token-2022 program, checked in the handler
    pub quote_mint: UncheckedAccount<'info>,
    #[account(init, payer = admin, space = 8 + PairConfig::INIT_SPACE, seeds = [PAIR_SEED, quote_mint.key().as_ref()], bump)]
    pub pair: Box<Account<'info, PairConfig>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePair<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [PAIR_SEED, pair.quote_mint.as_ref()], bump = pair.bump)]
    pub pair: Box<Account<'info, PairConfig>>,
}

#[derive(Accounts)]
pub struct CreateCoinPair<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [PAIR_SEED, pair.quote_mint.as_ref()], bump = pair.bump)]
    pub pair: Box<Account<'info, PairConfig>>,
    #[account(init, payer = creator, mint::decimals = TOKEN_DECIMALS, mint::authority = pool)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = creator, space = 8 + Pool::INIT_SPACE, seeds = [POOL_SEED, mint.key().as_ref()], bump)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: system-owned PDA that holds the SOL for the graduation pool's rent
    #[account(mut, seeds = [SOL_VAULT_SEED, mint.key().as_ref()], bump)]
    pub sol_vault: UncheckedAccount<'info>,
    #[account(init, payer = creator, associated_token::mint = mint, associated_token::authority = pool)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init, payer = creator, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump,
        token::mint = mint, token::authority = pool
    )]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: the pair's quote mint
    #[account(address = pair.quote_mint)]
    pub quote_mint: UncheckedAccount<'info>,
    /// CHECK: the pool's associated account for the quote mint, created here
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    /// CHECK: the quote mint's token program
    #[account(address = pair.quote_program)]
    pub quote_program: UncheckedAccount<'info>,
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
pub struct TradePair<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [PAIR_SEED, pool.quote_mint.as_ref()], bump = pair.bump)]
    pub pair: Box<Account<'info, PairConfig>>,
    #[account(mut, seeds = [POOL_SEED, mint.key().as_ref()], bump = pool.bump, has_one = mint, has_one = quote_mint)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = pool)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump = pool.engine_token_bump)]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = user, associated_token::mint = mint, associated_token::authority = user)]
    pub user_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: matched against pool.quote_mint
    pub quote_mint: UncheckedAccount<'info>,
    /// CHECK: the pool's quote account, checked in the handler
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    /// CHECK: the user's quote account, checked in the handler
    #[account(mut)]
    pub user_quote: UncheckedAccount<'info>,
    /// CHECK: matched against pool.quote_program
    #[account(address = pool.quote_program)]
    pub quote_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimFeesPair<'info> {
    pub recipient: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [PAIR_SEED, pool.quote_mint.as_ref()], bump = pair.bump)]
    pub pair: Box<Account<'info, PairConfig>>,
    #[account(mut, seeds = [POOL_SEED, pool.mint.as_ref()], bump = pool.bump, has_one = quote_mint)]
    pub pool: Box<Account<'info, Pool>>,
    /// CHECK: matched against pool.quote_mint
    pub quote_mint: UncheckedAccount<'info>,
    /// CHECK: the pool's quote account, checked in the handler
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    /// CHECK: the recipient's quote account, checked in the handler
    #[account(mut)]
    pub recipient_quote: UncheckedAccount<'info>,
    /// CHECK: matched against pool.quote_program
    #[account(address = pool.quote_program)]
    pub quote_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SettlePair<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [PAIR_SEED, pool.quote_mint.as_ref()], bump = pair.bump)]
    pub pair: Box<Account<'info, PairConfig>>,
    #[account(mut, seeds = [POOL_SEED, mint.key().as_ref()], bump = pool.bump, has_one = mint, has_one = quote_mint)]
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
    /// CHECK: matched against pool.quote_mint
    pub quote_mint: UncheckedAccount<'info>,
    /// CHECK: the pool's quote account, checked in the handler
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    /// ATA(sol_vault, mint); create it idempotently in the same transaction before settle
    #[account(mut, associated_token::mint = mint, associated_token::authority = sol_vault)]
    pub settle_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: ATA(sol_vault, quote); create it idempotently in the same transaction before settle
    #[account(mut)]
    pub settle_quote: UncheckedAccount<'info>,
    /// CHECK: matched against pool.quote_program
    #[account(address = pool.quote_program)]
    pub quote_program: UncheckedAccount<'info>,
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
pub struct EngineTickPair<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [PAIR_SEED, pool.quote_mint.as_ref()], bump = pair.bump)]
    pub pair: Box<Account<'info, PairConfig>>,
    #[account(mut, seeds = [POOL_SEED, mint.key().as_ref()], bump = pool.bump, has_one = mint, has_one = quote_mint, has_one = damm_pool, has_one = damm_position)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump = pool.engine_token_bump)]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: matched against pool.quote_mint
    pub quote_mint: UncheckedAccount<'info>,
    /// CHECK: the pool's quote account, checked in the handler
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    /// CHECK: matched against pool.quote_program
    #[account(address = pool.quote_program)]
    pub quote_program: UncheckedAccount<'info>,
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
    /// CHECK: DAMM vault for the coin, checked in the handler
    #[account(mut)]
    pub damm_token_a_vault: UncheckedAccount<'info>,
    /// CHECK: DAMM vault for the quote, checked in the handler
    #[account(mut)]
    pub damm_token_b_vault: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 event authority
    #[account(address = damm_event_authority_pda())]
    pub damm_event_authority: UncheckedAccount<'info>,
    /// CHECK: DAMM v2 program
    #[account(address = DAMM_PROGRAM_ID)]
    pub damm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}
