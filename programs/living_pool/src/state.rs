use anchor_lang::prelude::*;

pub const CONFIG_SEED: &[u8] = b"config";
pub const POOL_SEED: &[u8] = b"pool";
pub const SOL_VAULT_SEED: &[u8] = b"sol_vault";
pub const ENGINE_TOKEN_SEED: &[u8] = b"engine_token";
pub const ENGINE_WSOL_SEED: &[u8] = b"engine_wsol";
pub const UNWRAP_SEED: &[u8] = b"unwrap";
pub const POSITION_NFT_SEED: &[u8] = b"position_nft";
pub const PAIR_SEED: &[u8] = b"pair";

pub const TOKEN_DECIMALS: u8 = 6;
pub const TOTAL_SUPPLY: u64 = 1_000_000_000 * 1_000_000;

pub const VENUE_CURVE: u8 = 0;
pub const VENUE_DAMM: u8 = 1;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, InitSpace, PartialEq)]
pub struct EngineParams {
    pub catch_drop_bps: u16,
    pub release_rise_bps: u16,
    pub catch_max_bps: u16,
    pub release_max_bps: u16,
    pub anchor_window_slots: u64,
    pub drip_bps: u16,
    pub burn_bps: u16,
}

impl Default for EngineParams {
    fn default() -> Self {
        Self {
            catch_drop_bps: 150,
            release_rise_bps: 150,
            catch_max_bps: 5000,
            release_max_bps: 5000,
            anchor_window_slots: 38, // ~15s at 400ms slots
            drip_bps: 100,
            burn_bps: 2000,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, InitSpace)]
pub struct ConfigArgs {
    pub protocol_treasury: Pubkey,
    pub fee_bps: u16,
    pub creator_share_bps: u16,
    pub protocol_share_bps: u16,
    pub engine_share_bps: u16,
    pub settle_target_lamports: u64,
    pub initial_virtual_sol: u64,
    pub initial_virtual_token: u64,
    pub curve_token_supply: u64,
    pub burn_min_lamports: u64,
    pub tick_tip_lamports: u64,
    pub settle_rent_lamports: u64,
    pub tick_max_trade_bps: u16,
    pub tick_slippage_bps: u16,
    pub raydium_split_bps: u16,
    pub damm_config: Pubkey,
    pub engine: EngineParams,
    pub paused: bool,
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub protocol_treasury: Pubkey,
    pub fee_bps: u16,
    pub creator_share_bps: u16,
    pub protocol_share_bps: u16,
    pub engine_share_bps: u16,
    pub settle_target_lamports: u64,
    pub initial_virtual_sol: u64,
    pub initial_virtual_token: u64,
    pub curve_token_supply: u64,
    pub burn_min_lamports: u64,
    pub tick_tip_lamports: u64,
    pub settle_rent_lamports: u64,
    pub tick_max_trade_bps: u16,
    pub tick_slippage_bps: u16,
    pub raydium_split_bps: u16,
    pub damm_config: Pubkey,
    pub engine: EngineParams,
    pub paused: bool,
    pub coins_created: u64,
    pub bump: u8,
    pub reserved: [u8; 64],
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, InitSpace, PartialEq, Eq)]
pub enum Phase {
    Curve,
    Settled,
}

#[account]
#[derive(InitSpace)]
pub struct Pool {
    pub mint: Pubkey,
    pub creator: Pubkey,
    pub virtual_sol: u64,
    pub virtual_token: u64,
    pub real_sol: u64,
    pub real_token: u64,
    /// k = virtual_sol * virtual_token at creation (reference)
    pub k: u128,
    pub anchor_price: u128,
    pub anchor_slot: u64,
    pub engine_sol: u64,
    pub engine_token: u64,
    pub burn_tank_lamports: u64,
    pub creator_fees_accrued: u64,
    pub protocol_fees_accrued: u64,
    pub total_burned: u64,
    pub catches: u64,
    pub releases: u64,
    pub burns: u64,
    pub ticks: u64,
    pub volume_sol: u64,
    pub phase: Phase,
    pub damm_pool: Pubkey,
    pub damm_position: Pubkey,
    pub position_nft_mint: Pubkey,
    pub raydium_pool: Pubkey,
    pub raydium_sol_reserved: u64,
    pub raydium_token_reserved: u64,
    pub params: EngineParams,
    pub sol_vault_base: u64,
    pub created_slot: u64,
    pub settled_slot: u64,
    pub bump: u8,
    pub sol_vault_bump: u8,
    pub engine_token_bump: u8,
    /// quote token of a custom pair pool; default (all zero) means the pool trades against native SOL.
    /// For pair pools every *_sol field above is counted in raw units of this quote token.
    pub quote_mint: Pubkey,
    /// token program of the quote mint (Token or Token-2022)
    pub quote_program: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, InitSpace)]
pub struct PairArgs {
    pub initial_virtual_quote: u64,
    pub settle_target: u64,
    pub burn_min: u64,
    pub enabled: bool,
}

/// A quote token coins can launch against, with the curve numbers for it.
#[account]
#[derive(InitSpace)]
pub struct PairConfig {
    pub quote_mint: Pubkey,
    pub quote_program: Pubkey,
    pub decimals: u8,
    pub initial_virtual_quote: u64,
    pub settle_target: u64,
    pub burn_min: u64,
    pub enabled: bool,
    pub coins_created: u64,
    pub bump: u8,
    pub reserved: [u8; 64],
}
