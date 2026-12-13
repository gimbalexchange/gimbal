//! Hand-written CPI layer for Meteora DAMM v2 (cp-amm).
//! Layouts follow the program's published IDL (cp_amm 0.2.0).
use crate::errors::LpError;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

pub const DAMM_PROGRAM_ID: Pubkey = pubkey!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
pub const DAMM_POOL_AUTHORITY: Pubkey = pubkey!("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC");
pub const TOKEN_2022_ID: Pubkey = pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const WSOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

pub const MIN_SQRT_PRICE: u128 = 4295048016;
pub const MAX_SQRT_PRICE: u128 = 79226673521066979257578248091;

const IX_INITIALIZE_POOL: [u8; 8] = [95, 180, 10, 172, 84, 174, 232, 40];
const IX_SWAP: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];
const IX_CLAIM_POSITION_FEE: [u8; 8] = [180, 38, 154, 17, 133, 33, 162, 211];

// Pool account byte offsets (including the 8 byte discriminator)
const POOL_TOKEN_A_MINT: usize = 168;
const POOL_TOKEN_B_MINT: usize = 200;
const POOL_TOKEN_A_VAULT: usize = 232;
const POOL_TOKEN_B_VAULT: usize = 264;
const POOL_SQRT_MIN: usize = 424;
const POOL_SQRT_MAX: usize = 440;
const POOL_SQRT_PRICE: usize = 456;
// Config account offsets
const CONFIG_SQRT_MIN: usize = 216;
const CONFIG_SQRT_MAX: usize = 232;

pub fn damm_pool_pda(config: &Pubkey, a: &Pubkey, b: &Pubkey) -> Pubkey {
    let (hi, lo) = if a > b { (a, b) } else { (b, a) };
    Pubkey::find_program_address(&[b"pool", config.as_ref(), hi.as_ref(), lo.as_ref()], &DAMM_PROGRAM_ID).0
}
pub fn damm_position_pda(nft_mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"position", nft_mint.as_ref()], &DAMM_PROGRAM_ID).0
}
pub fn damm_position_nft_account_pda(nft_mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"position_nft_account", nft_mint.as_ref()], &DAMM_PROGRAM_ID).0
}
pub fn damm_vault_pda(mint: &Pubkey, pool: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"token_vault", mint.as_ref(), pool.as_ref()], &DAMM_PROGRAM_ID).0
}
pub fn damm_event_authority_pda() -> Pubkey {
    Pubkey::find_program_address(&[b"__event_authority"], &DAMM_PROGRAM_ID).0
}

fn read_u128(d: &[u8], o: usize) -> Result<u128> {
    let s = d.get(o..o + 16).ok_or(LpError::AccountMismatch)?;
    Ok(u128::from_le_bytes(s.try_into().unwrap()))
}
fn read_key(d: &[u8], o: usize) -> Result<Pubkey> {
    let s = d.get(o..o + 32).ok_or(LpError::AccountMismatch)?;
    Ok(Pubkey::new_from_array(s.try_into().unwrap()))
}

pub struct DammPoolView {
    pub token_a_mint: Pubkey,
    pub token_b_mint: Pubkey,
    pub token_a_vault: Pubkey,
    pub token_b_vault: Pubkey,
    pub sqrt_min: u128,
    pub sqrt_max: u128,
    pub sqrt_price: u128,
}

pub fn read_pool(acc: &AccountInfo) -> Result<DammPoolView> {
    require_keys_eq!(*acc.owner, DAMM_PROGRAM_ID, LpError::AccountMismatch);
    let d = acc.try_borrow_data()?;
    Ok(DammPoolView {
        token_a_mint: read_key(&d, POOL_TOKEN_A_MINT)?,
        token_b_mint: read_key(&d, POOL_TOKEN_B_MINT)?,
        token_a_vault: read_key(&d, POOL_TOKEN_A_VAULT)?,
        token_b_vault: read_key(&d, POOL_TOKEN_B_VAULT)?,
        sqrt_min: read_u128(&d, POOL_SQRT_MIN)?,
        sqrt_max: read_u128(&d, POOL_SQRT_MAX)?,
        sqrt_price: read_u128(&d, POOL_SQRT_PRICE)?,
    })
}

pub fn read_config_range(acc: &AccountInfo) -> Result<(u128, u128)> {
    require_keys_eq!(*acc.owner, DAMM_PROGRAM_ID, LpError::AccountMismatch);
    let d = acc.try_borrow_data()?;
    Ok((read_u128(&d, CONFIG_SQRT_MIN)?, read_u128(&d, CONFIG_SQRT_MAX)?))
}

pub struct InitializePoolAccounts<'a, 'info> {
    pub creator: &'a AccountInfo<'info>,
    pub position_nft_mint: &'a AccountInfo<'info>,
    pub position_nft_account: &'a AccountInfo<'info>,
    pub payer: &'a AccountInfo<'info>,
    pub config: &'a AccountInfo<'info>,
    pub pool_authority: &'a AccountInfo<'info>,
    pub pool: &'a AccountInfo<'info>,
    pub position: &'a AccountInfo<'info>,
    pub token_a_mint: &'a AccountInfo<'info>,
    pub token_b_mint: &'a AccountInfo<'info>,
    pub token_a_vault: &'a AccountInfo<'info>,
    pub token_b_vault: &'a AccountInfo<'info>,
    pub payer_token_a: &'a AccountInfo<'info>,
    pub payer_token_b: &'a AccountInfo<'info>,
    pub token_a_program: &'a AccountInfo<'info>,
    pub token_b_program: &'a AccountInfo<'info>,
    pub token_2022_program: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
    pub event_authority: &'a AccountInfo<'info>,
    pub program: &'a AccountInfo<'info>,
}

pub fn initialize_pool(
    a: InitializePoolAccounts,
    liquidity: u128,
    sqrt_price: u128,
    signers: &[&[&[u8]]],
) -> Result<()> {
    initialize_pool_with(a, liquidity, sqrt_price, signers, &[])
}

/// initialize_pool with extra accounts after the fixed ones: DAMM reads them as the token
/// badges of mint A and mint B, needed for Token-2022 mints with extensions it does not
/// accept on its own.
pub fn initialize_pool_with<'a, 'info>(
    a: InitializePoolAccounts<'a, 'info>,
    liquidity: u128,
    sqrt_price: u128,
    signers: &[&[&[u8]]],
    extra: &[AccountInfo<'info>],
) -> Result<()> {
    let mut data = IX_INITIALIZE_POOL.to_vec();
    data.extend_from_slice(&liquidity.to_le_bytes());
    data.extend_from_slice(&sqrt_price.to_le_bytes());
    data.push(0); // activation_point: None
    let metas = vec![
        AccountMeta::new_readonly(*a.creator.key, false),
        AccountMeta::new(*a.position_nft_mint.key, true),
        AccountMeta::new(*a.position_nft_account.key, false),
        AccountMeta::new(*a.payer.key, true),
        AccountMeta::new_readonly(*a.config.key, false),
        AccountMeta::new_readonly(*a.pool_authority.key, false),
        AccountMeta::new(*a.pool.key, false),
        AccountMeta::new(*a.position.key, false),
        AccountMeta::new_readonly(*a.token_a_mint.key, false),
        AccountMeta::new_readonly(*a.token_b_mint.key, false),
        AccountMeta::new(*a.token_a_vault.key, false),
        AccountMeta::new(*a.token_b_vault.key, false),
        AccountMeta::new(*a.payer_token_a.key, false),
        AccountMeta::new(*a.payer_token_b.key, false),
        AccountMeta::new_readonly(*a.token_a_program.key, false),
        AccountMeta::new_readonly(*a.token_b_program.key, false),
        AccountMeta::new_readonly(*a.token_2022_program.key, false),
        AccountMeta::new_readonly(*a.system_program.key, false),
        AccountMeta::new_readonly(*a.event_authority.key, false),
        AccountMeta::new_readonly(*a.program.key, false),
    ];
    let mut metas = metas;
    metas.extend(extra.iter().map(|x| AccountMeta::new_readonly(*x.key, false)));
    let ix = Instruction { program_id: DAMM_PROGRAM_ID, accounts: metas, data };
    let mut infos = vec![
            a.creator.clone(),
            a.position_nft_mint.clone(),
            a.position_nft_account.clone(),
            a.payer.clone(),
            a.config.clone(),
            a.pool_authority.clone(),
            a.pool.clone(),
            a.position.clone(),
            a.token_a_mint.clone(),
            a.token_b_mint.clone(),
            a.token_a_vault.clone(),
            a.token_b_vault.clone(),
            a.payer_token_a.clone(),
            a.payer_token_b.clone(),
            a.token_a_program.clone(),
            a.token_b_program.clone(),
            a.token_2022_program.clone(),
            a.system_program.clone(),
            a.event_authority.clone(),
            a.program.clone(),
    ];
    infos.extend(extra.iter().cloned());
    invoke_signed(&ix, &infos, signers)?;
    Ok(())
}

pub struct SwapAccounts<'a, 'info> {
    pub pool_authority: &'a AccountInfo<'info>,
    pub pool: &'a AccountInfo<'info>,
    pub input_token_account: &'a AccountInfo<'info>,
    pub output_token_account: &'a AccountInfo<'info>,
    pub token_a_vault: &'a AccountInfo<'info>,
    pub token_b_vault: &'a AccountInfo<'info>,
    pub token_a_mint: &'a AccountInfo<'info>,
    pub token_b_mint: &'a AccountInfo<'info>,
    pub payer: &'a AccountInfo<'info>,
    pub token_a_program: &'a AccountInfo<'info>,
    pub token_b_program: &'a AccountInfo<'info>,
    pub event_authority: &'a AccountInfo<'info>,
    pub program: &'a AccountInfo<'info>,
}

pub fn swap(a: &SwapAccounts, amount_in: u64, minimum_amount_out: u64, signers: &[&[&[u8]]]) -> Result<()> {
    let mut data = IX_SWAP.to_vec();
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&minimum_amount_out.to_le_bytes());
    let metas = vec![
        AccountMeta::new_readonly(*a.pool_authority.key, false),
        AccountMeta::new(*a.pool.key, false),
        AccountMeta::new(*a.input_token_account.key, false),
        AccountMeta::new(*a.output_token_account.key, false),
        AccountMeta::new(*a.token_a_vault.key, false),
        AccountMeta::new(*a.token_b_vault.key, false),
        AccountMeta::new_readonly(*a.token_a_mint.key, false),
        AccountMeta::new_readonly(*a.token_b_mint.key, false),
        AccountMeta::new_readonly(*a.payer.key, true),
        AccountMeta::new_readonly(*a.token_a_program.key, false),
        AccountMeta::new_readonly(*a.token_b_program.key, false),
        // referral_token_account: None (program id placeholder)
        AccountMeta::new_readonly(DAMM_PROGRAM_ID, false),
        AccountMeta::new_readonly(*a.event_authority.key, false),
        AccountMeta::new_readonly(*a.program.key, false),
    ];
    let ix = Instruction { program_id: DAMM_PROGRAM_ID, accounts: metas, data };
    invoke_signed(
        &ix,
        &[
            a.pool_authority.clone(),
            a.pool.clone(),
            a.input_token_account.clone(),
            a.output_token_account.clone(),
            a.token_a_vault.clone(),
            a.token_b_vault.clone(),
            a.token_a_mint.clone(),
            a.token_b_mint.clone(),
            a.payer.clone(),
            a.token_a_program.clone(),
            a.token_b_program.clone(),
            a.program.clone(),
            a.event_authority.clone(),
        ],
        signers,
    )?;
    Ok(())
}

pub struct ClaimFeeAccounts<'a, 'info> {
    pub pool_authority: &'a AccountInfo<'info>,
    pub pool: &'a AccountInfo<'info>,
    pub position: &'a AccountInfo<'info>,
    pub token_a_account: &'a AccountInfo<'info>,
    pub token_b_account: &'a AccountInfo<'info>,
    pub token_a_vault: &'a AccountInfo<'info>,
    pub token_b_vault: &'a AccountInfo<'info>,
    pub token_a_mint: &'a AccountInfo<'info>,
    pub token_b_mint: &'a AccountInfo<'info>,
    pub position_nft_account: &'a AccountInfo<'info>,
    pub owner: &'a AccountInfo<'info>,
    pub token_a_program: &'a AccountInfo<'info>,
    pub token_b_program: &'a AccountInfo<'info>,
    pub event_authority: &'a AccountInfo<'info>,
    pub program: &'a AccountInfo<'info>,
}

pub fn claim_position_fee(a: &ClaimFeeAccounts, signers: &[&[&[u8]]]) -> Result<()> {
    let metas = vec![
        AccountMeta::new_readonly(*a.pool_authority.key, false),
        AccountMeta::new_readonly(*a.pool.key, false),
        AccountMeta::new(*a.position.key, false),
        AccountMeta::new(*a.token_a_account.key, false),
        AccountMeta::new(*a.token_b_account.key, false),
        AccountMeta::new(*a.token_a_vault.key, false),
        AccountMeta::new(*a.token_b_vault.key, false),
        AccountMeta::new_readonly(*a.token_a_mint.key, false),
        AccountMeta::new_readonly(*a.token_b_mint.key, false),
        AccountMeta::new_readonly(*a.position_nft_account.key, false),
        AccountMeta::new_readonly(*a.owner.key, true),
        AccountMeta::new_readonly(*a.token_a_program.key, false),
        AccountMeta::new_readonly(*a.token_b_program.key, false),
        AccountMeta::new_readonly(*a.event_authority.key, false),
        AccountMeta::new_readonly(*a.program.key, false),
    ];
    let ix = Instruction { program_id: DAMM_PROGRAM_ID, accounts: metas, data: IX_CLAIM_POSITION_FEE.to_vec() };
    invoke_signed(
        &ix,
        &[
            a.pool_authority.clone(),
            a.pool.clone(),
            a.position.clone(),
            a.token_a_account.clone(),
            a.token_b_account.clone(),
            a.token_a_vault.clone(),
            a.token_b_vault.clone(),
            a.token_a_mint.clone(),
            a.token_b_mint.clone(),
            a.position_nft_account.clone(),
            a.owner.clone(),
            a.token_a_program.clone(),
            a.token_b_program.clone(),
            a.event_authority.clone(),
            a.program.clone(),
        ],
        signers,
    )?;
    Ok(())
}
