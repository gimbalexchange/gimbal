//! Optional Raydium CPMM venue: pool creation from the settle split and
//! cross-venue gap correction used by engine_tick.
use crate::damm::WSOL_MINT;
use crate::errors::LpError;
use crate::events::RaydiumSettled;
use crate::math::*;
use crate::state::*;
use crate::*;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount};

pub const RAYDIUM_CPMM_ID: Pubkey = pubkey!("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
pub const RAYDIUM_CREATE_POOL_FEE_RECEIVER: Pubkey = pubkey!("DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8");
const IX_INITIALIZE: [u8; 8] = [175, 175, 109, 31, 13, 152, 155, 237];
const IX_SWAP_BASE_INPUT: [u8; 8] = [143, 190, 90, 218, 196, 30, 51, 222];
const AMM_CONFIG_CREATE_POOL_FEE: usize = 36;

pub fn ray_authority_pda() -> Pubkey {
    Pubkey::find_program_address(&[b"vault_and_lp_mint_auth_seed"], &RAYDIUM_CPMM_ID).0
}
pub fn ray_pool_pda(amm_config: &Pubkey, t0: &Pubkey, t1: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pool", amm_config.as_ref(), t0.as_ref(), t1.as_ref()], &RAYDIUM_CPMM_ID).0
}
pub fn ray_lp_mint(pool: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pool_lp_mint", pool.as_ref()], &RAYDIUM_CPMM_ID).0
}
pub fn ray_vault(pool: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"pool_vault", pool.as_ref(), mint.as_ref()], &RAYDIUM_CPMM_ID).0
}
pub fn ray_observation(pool: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"observation", pool.as_ref()], &RAYDIUM_CPMM_ID).0
}
fn sorted(a: Pubkey, b: Pubkey) -> (Pubkey, Pubkey) {
    if a < b { (a, b) } else { (b, a) }
}

#[derive(Accounts)]
pub struct SettleRaydium<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [POOL_SEED, mint.key().as_ref()], bump = pool.bump, has_one = mint)]
    pub pool: Box<Account<'info, Pool>>,
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: SOL vault PDA (Raydium pool creator)
    #[account(mut, seeds = [SOL_VAULT_SEED, mint.key().as_ref()], bump = pool.sol_vault_bump)]
    pub sol_vault: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = pool)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [ENGINE_TOKEN_SEED, mint.key().as_ref()], bump = pool.engine_token_bump)]
    pub engine_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [ENGINE_WSOL_SEED, mint.key().as_ref()], bump)]
    pub engine_wsol: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = sol_vault)]
    pub settle_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = wsol_mint, associated_token::authority = sol_vault)]
    pub settle_wsol: Box<Account<'info, TokenAccount>>,
    #[account(address = WSOL_MINT)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// CHECK: Raydium CPMM amm config (owner checked)
    #[account(owner = RAYDIUM_CPMM_ID)]
    pub amm_config: UncheckedAccount<'info>,
    /// CHECK: Raydium authority PDA
    #[account(address = ray_authority_pda())]
    pub ray_authority: UncheckedAccount<'info>,
    /// CHECK: created by Raydium
    #[account(mut)]
    pub ray_pool: UncheckedAccount<'info>,
    /// CHECK: created by Raydium
    #[account(mut, address = ray_lp_mint(&ray_pool.key()))]
    pub lp_mint: UncheckedAccount<'info>,
    /// CHECK: created by Raydium (ATA of sol_vault for the LP mint)
    #[account(mut)]
    pub creator_lp_token: UncheckedAccount<'info>,
    /// CHECK: created by Raydium
    #[account(mut)]
    pub ray_vault_0: UncheckedAccount<'info>,
    /// CHECK: created by Raydium
    #[account(mut)]
    pub ray_vault_1: UncheckedAccount<'info>,
    /// CHECK: Raydium pool creation fee receiver
    #[account(mut, address = RAYDIUM_CREATE_POOL_FEE_RECEIVER)]
    pub create_pool_fee: UncheckedAccount<'info>,
    /// CHECK: created by Raydium
    #[account(mut, address = ray_observation(&ray_pool.key()))]
    pub observation: UncheckedAccount<'info>,
    /// CHECK: Raydium CPMM program
    #[account(address = RAYDIUM_CPMM_ID)]
    pub raydium_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn settle_raydium_impl<'info>(ctx: Context<'_, '_, 'info, 'info, SettleRaydium<'info>>) -> Result<()> {
    let a = ctx.accounts;
    require!(a.pool.phase == Phase::Settled, LpError::NotSettled);
    require!(
        a.pool.raydium_pool == Pubkey::default() && a.pool.raydium_sol_reserved > 0,
        LpError::RaydiumNotPending
    );
    let mint_key = a.mint.key();
    let (t0, t1) = sorted(mint_key, WSOL_MINT);
    require_keys_eq!(a.ray_pool.key(), ray_pool_pda(&a.amm_config.key(), &t0, &t1), LpError::AccountMismatch);
    require_keys_eq!(a.ray_vault_0.key(), ray_vault(&a.ray_pool.key(), &t0), LpError::AccountMismatch);
    require_keys_eq!(a.ray_vault_1.key(), ray_vault(&a.ray_pool.key(), &t1), LpError::AccountMismatch);

    let create_fee = {
        let d = a.amm_config.try_borrow_data()?;
        let s = d.get(AMM_CONFIG_CREATE_POOL_FEE..AMM_CONFIG_CREATE_POOL_FEE + 8).ok_or(LpError::AccountMismatch)?;
        u64::from_le_bytes(s.try_into().unwrap())
    };
    let snapshot = (*a.pool).clone();
    let reserve = create_fee.checked_add(a.config.settle_rent_lamports).ok_or(LpError::MathOverflow)?;
    let sol_in = snapshot.raydium_sol_reserved.checked_sub(reserve).ok_or(LpError::SettleTargetNotReached)?;
    let tok_in = snapshot.raydium_token_reserved;

    pool_token_transfer(&a.token_program, &a.token_vault.to_account_info(), &a.settle_token.to_account_info(), &a.pool, tok_in)?;
    vault_pay(&a.sol_vault.to_account_info(), &a.settle_wsol.to_account_info(), &a.system_program.to_account_info(), &snapshot, sol_in)?;
    token::sync_native(CpiContext::new(a.token_program.to_account_info(), token::SyncNative { account: a.settle_wsol.to_account_info() }))?;

    let (amt0, amt1, c0, c1) = if t0 == mint_key {
        (tok_in, sol_in, a.settle_token.to_account_info(), a.settle_wsol.to_account_info())
    } else {
        (sol_in, tok_in, a.settle_wsol.to_account_info(), a.settle_token.to_account_info())
    };
    let (m0, m1) = if t0 == mint_key {
        (a.mint.to_account_info(), a.wsol_mint.to_account_info())
    } else {
        (a.wsol_mint.to_account_info(), a.mint.to_account_info())
    };
    let mut data = IX_INITIALIZE.to_vec();
    data.extend_from_slice(&amt0.to_le_bytes());
    data.extend_from_slice(&amt1.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    let metas = vec![
        AccountMeta::new(a.sol_vault.key(), true),
        AccountMeta::new_readonly(a.amm_config.key(), false),
        AccountMeta::new_readonly(a.ray_authority.key(), false),
        AccountMeta::new(a.ray_pool.key(), false),
        AccountMeta::new_readonly(m0.key(), false),
        AccountMeta::new_readonly(m1.key(), false),
        AccountMeta::new(a.lp_mint.key(), false),
        AccountMeta::new(c0.key(), false),
        AccountMeta::new(c1.key(), false),
        AccountMeta::new(a.creator_lp_token.key(), false),
        AccountMeta::new(a.ray_vault_0.key(), false),
        AccountMeta::new(a.ray_vault_1.key(), false),
        AccountMeta::new(a.create_pool_fee.key(), false),
        AccountMeta::new(a.observation.key(), false),
        AccountMeta::new_readonly(a.token_program.key(), false),
        AccountMeta::new_readonly(a.token_program.key(), false),
        AccountMeta::new_readonly(a.token_program.key(), false),
        AccountMeta::new_readonly(a.associated_token_program.key(), false),
        AccountMeta::new_readonly(a.system_program.key(), false),
        AccountMeta::new_readonly(a.rent.key(), false),
    ];
    let sv_seeds: &[&[u8]] = &[SOL_VAULT_SEED, mint_key.as_ref(), &[snapshot.sol_vault_bump]];
    invoke_signed(
        &Instruction { program_id: RAYDIUM_CPMM_ID, accounts: metas, data },
        &[
            a.sol_vault.to_account_info(),
            a.amm_config.to_account_info(),
            a.ray_authority.to_account_info(),
            a.ray_pool.to_account_info(),
            m0,
            m1,
            a.lp_mint.to_account_info(),
            c0,
            c1,
            a.creator_lp_token.to_account_info(),
            a.ray_vault_0.to_account_info(),
            a.ray_vault_1.to_account_info(),
            a.create_pool_fee.to_account_info(),
            a.observation.to_account_info(),
            a.token_program.to_account_info(),
            a.associated_token_program.to_account_info(),
            a.system_program.to_account_info(),
            a.rent.to_account_info(),
            a.raydium_program.to_account_info(),
        ],
        &[sv_seeds],
    )?;

    // leftovers (unspent rent reserve, dust) go to the engine
    a.settle_token.reload()?;
    a.settle_wsol.reload()?;
    let dust_tok = a.settle_token.amount;
    let dust_sol = a.settle_wsol.amount;
    let sv_signer: &[&[&[u8]]] = &[sv_seeds];
    if dust_tok > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                a.token_program.to_account_info(),
                token::Transfer { from: a.settle_token.to_account_info(), to: a.engine_token.to_account_info(), authority: a.sol_vault.to_account_info() },
                sv_signer,
            ),
            dust_tok,
        )?;
    }
    if dust_sol > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                a.token_program.to_account_info(),
                token::Transfer { from: a.settle_wsol.to_account_info(), to: a.engine_wsol.to_account_info(), authority: a.sol_vault.to_account_info() },
                sv_signer,
            ),
            dust_sol,
        )?;
    }
    let keep = snapshot
        .sol_vault_base
        .checked_add(snapshot.creator_fees_accrued)
        .and_then(|v| v.checked_add(snapshot.protocol_fees_accrued))
        .ok_or(LpError::MathOverflow)?;
    let extra = a.sol_vault.lamports().saturating_sub(keep);
    vault_pay(&a.sol_vault.to_account_info(), &a.engine_wsol.to_account_info(), &a.system_program.to_account_info(), &snapshot, extra)?;
    if extra > 0 {
        token::sync_native(CpiContext::new(a.token_program.to_account_info(), token::SyncNative { account: a.engine_wsol.to_account_info() }))?;
    }

    let slot = Clock::get()?.slot;
    let pool = &mut a.pool;
    pool.raydium_pool = a.ray_pool.key();
    pool.raydium_sol_reserved = 0;
    pool.raydium_token_reserved = 0;
    pool.engine_sol = pool.engine_sol.checked_add(extra).and_then(|v| v.checked_add(dust_sol)).ok_or(LpError::MathOverflow)?;
    pool.engine_token = pool.engine_token.checked_add(dust_tok).ok_or(LpError::MathOverflow)?;
    emit!(RaydiumSettled { mint: mint_key, raydium_pool: pool.raydium_pool, sol_to_pool: sol_in - dust_sol, tokens_to_pool: tok_in - dust_tok, slot });
    Ok(())
}

/// Price (PRICE_SCALE) of the CPMM pool from its vault balances.
pub fn ray_price(vault_token: &AccountInfo, vault_wsol: &AccountInfo) -> Result<u128> {
    let t = token_amount(vault_token)?;
    let s = token_amount(vault_wsol)?;
    require!(t > 0, LpError::MathOverflow);
    mul_div(s as u128, PRICE_SCALE, t as u128)
}

pub fn token_amount(acc: &AccountInfo) -> Result<u64> {
    require_keys_eq!(*acc.owner, token::ID, LpError::AccountMismatch);
    let d = acc.try_borrow_data()?;
    let s = d.get(64..72).ok_or(LpError::AccountMismatch)?;
    Ok(u64::from_le_bytes(s.try_into().unwrap()))
}

/// Remaining accounts layout for Raydium in engine_tick:
/// [amm_config, authority, pool_state, vault_token, vault_wsol, observation, raydium_program]
pub fn ray_swap<'info>(
    rem: &[AccountInfo<'info>],
    payer: &AccountInfo<'info>,
    input: &AccountInfo<'info>,
    output: &AccountInfo<'info>,
    sol_to_token: bool,
    token_program: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    wsol_mint: &AccountInfo<'info>,
    amount_in: u64,
    min_out: u64,
    signers: &[&[&[u8]]],
) -> Result<()> {
    let (in_vault, out_vault, in_mint, out_mint) = if sol_to_token {
        (&rem[4], &rem[3], wsol_mint, mint)
    } else {
        (&rem[3], &rem[4], mint, wsol_mint)
    };
    let mut data = IX_SWAP_BASE_INPUT.to_vec();
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    let metas = vec![
        AccountMeta::new_readonly(payer.key(), true),
        AccountMeta::new_readonly(rem[1].key(), false),
        AccountMeta::new_readonly(rem[0].key(), false),
        AccountMeta::new(rem[2].key(), false),
        AccountMeta::new(input.key(), false),
        AccountMeta::new(output.key(), false),
        AccountMeta::new(in_vault.key(), false),
        AccountMeta::new(out_vault.key(), false),
        AccountMeta::new_readonly(token_program.key(), false),
        AccountMeta::new_readonly(token_program.key(), false),
        AccountMeta::new_readonly(in_mint.key(), false),
        AccountMeta::new_readonly(out_mint.key(), false),
        AccountMeta::new(rem[5].key(), false),
    ];
    invoke_signed(
        &Instruction { program_id: RAYDIUM_CPMM_ID, accounts: metas, data },
        &[
            payer.clone(),
            rem[1].clone(),
            rem[0].clone(),
            rem[2].clone(),
            input.clone(),
            output.clone(),
            in_vault.clone(),
            out_vault.clone(),
            token_program.clone(),
            in_mint.clone(),
            out_mint.clone(),
            rem[5].clone(),
            rem[6].clone(),
        ],
        signers,
    )?;
    Ok(())
}

/// Validate the Raydium remaining accounts against the pool record.
pub fn check_ray_accounts(pool: &Pool, rem: &[AccountInfo]) -> Result<bool> {
    if pool.raydium_pool == Pubkey::default() || rem.len() < 7 {
        return Ok(false);
    }
    require_keys_eq!(rem[2].key(), pool.raydium_pool, LpError::AccountMismatch);
    require_keys_eq!(rem[1].key(), ray_authority_pda(), LpError::AccountMismatch);
    require_keys_eq!(rem[3].key(), ray_vault(&pool.raydium_pool, &pool.mint), LpError::AccountMismatch);
    require_keys_eq!(rem[4].key(), ray_vault(&pool.raydium_pool, &WSOL_MINT), LpError::AccountMismatch);
    require_keys_eq!(rem[5].key(), ray_observation(&pool.raydium_pool), LpError::AccountMismatch);
    require_keys_eq!(rem[6].key(), RAYDIUM_CPMM_ID, LpError::AccountMismatch);
    require_keys_eq!(*rem[0].owner, RAYDIUM_CPMM_ID, LpError::AccountMismatch);
    Ok(true)
}
