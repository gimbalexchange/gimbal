use anchor_lang::prelude::*;

#[error_code]
pub enum LpError {
    #[msg("math overflow")]
    MathOverflow,
    #[msg("program is paused")]
    Paused,
    #[msg("invalid fee configuration")]
    InvalidFeeConfig,
    #[msg("slippage exceeded")]
    Slippage,
    #[msg("amount must be greater than zero")]
    ZeroAmount,
    #[msg("pool is not in the curve phase")]
    NotCurve,
    #[msg("pool is not settled")]
    NotSettled,
    #[msg("settle target not reached")]
    SettleTargetNotReached,
    #[msg("not enough tokens left on the curve")]
    CurveExhausted,
    #[msg("nothing to claim")]
    NothingToClaim,
    #[msg("account does not match pool state")]
    AccountMismatch,
    #[msg("invalid string length")]
    InvalidString,
    #[msg("raydium split not pending")]
    RaydiumNotPending,
    #[msg("instruction does not match the pool's pair")]
    WrongPair,
    #[msg("pair is not enabled")]
    PairDisabled,
    #[msg("invalid token account")]
    BadTokenAccount,
}
