use anchor_lang::prelude::*;

#[event]
pub struct CoinCreated {
    pub mint: Pubkey,
    pub pool: Pubkey,
    pub creator: Pubkey,
    pub name: String,
    pub symbol: String,
    pub uri: String,
    pub virtual_sol: u64,
    pub virtual_token: u64,
    pub slot: u64,
}

#[event]
pub struct Trade {
    pub mint: Pubkey,
    pub trader: Pubkey,
    pub is_buy: bool,
    pub sol_amount: u64,
    pub token_amount: u64,
    pub fee: u64,
    pub virtual_sol: u64,
    pub virtual_token: u64,
    pub real_sol: u64,
    pub price: u128,
    pub anchor_price: u128,
    pub slot: u64,
}

#[event]
pub struct Catch {
    pub mint: Pubkey,
    pub sol_spent: u64,
    pub tokens_bought: u64,
    pub price_before: u128,
    pub price_after: u128,
    pub anchor_price: u128,
    pub venue: u8,
    pub slot: u64,
}

#[event]
pub struct Release {
    pub mint: Pubkey,
    pub tokens_sold: u64,
    pub sol_received: u64,
    pub price_before: u128,
    pub price_after: u128,
    pub anchor_price: u128,
    pub venue: u8,
    pub slot: u64,
}

#[event]
pub struct Burn {
    pub mint: Pubkey,
    pub sol_spent: u64,
    pub tokens_burned: u64,
    pub total_burned: u64,
    pub venue: u8,
    pub slot: u64,
}

#[event]
pub struct Settled {
    pub mint: Pubkey,
    pub damm_pool: Pubkey,
    pub damm_position: Pubkey,
    pub position_nft_mint: Pubkey,
    pub sol_to_pool: u64,
    pub tokens_to_pool: u64,
    pub tokens_burned: u64,
    pub sqrt_price: u128,
    pub liquidity: u128,
    pub slot: u64,
}

#[event]
pub struct RaydiumSettled {
    pub mint: Pubkey,
    pub raydium_pool: Pubkey,
    pub sol_to_pool: u64,
    pub tokens_to_pool: u64,
    pub slot: u64,
}

#[event]
pub struct EngineTick {
    pub mint: Pubkey,
    pub caller: Pubkey,
    pub fees_claimed: u64,
    pub action: u8, // 0 none, 1 catch, 2 release, 3 drip, 4 venue gap correction
    pub price: u128,
    pub anchor_price: u128,
    pub engine_sol: u64,
    pub engine_token: u64,
    pub tip: u64,
    pub slot: u64,
}

#[event]
pub struct FeesClaimed {
    pub mint: Pubkey,
    pub recipient: Pubkey,
    pub is_creator: bool,
    pub amount: u64,
    pub slot: u64,
}

#[event]
pub struct PairCoinCreated {
    pub mint: Pubkey,
    pub quote_mint: Pubkey,
}
