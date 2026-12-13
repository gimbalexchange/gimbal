# Gimbal on-chain program (`living_pool`)

Anchor 0.31.1 program in `programs/living_pool`. Program id `HuTF5qWuTxGofJ2Mcy6UMC6KfPrDboeLoTqWQfFnZehN`,
baked into the build via `declare_id!`. The matching keypair is `artifacts/living_pool-keypair.json`; the backend
must deploy `artifacts/living_pool.so` with exactly that keypair as the program account (any other keypair
gives a program whose id check fails).

## PDA seeds (program = living_pool unless noted)
| Account | Seeds |
|---|---|
| Config | `["config"]` |
| Pool | `["pool", mint]` |
| SOL vault (system owned, holds curve SOL and fees, pays venue rent) | `["sol_vault", mint]` |
| Token vault | ATA(pool, mint) |
| Engine token inventory (token account, authority Pool) | `["engine_token", mint]` |
| Engine WSOL (after settle, authority Pool) | `["engine_wsol", mint]` |
| Temp unwrap WSOL (created and closed inside engine_tick) | `["unwrap", mint]` |
| DAMM v2 position NFT mint | `["position_nft", mint]` |
| Settle staging accounts | ATA(sol_vault, mint), ATA(sol_vault, WSOL) |
| Metaplex metadata | `["metadata", metaplex, mint]` under Metaplex |
| DAMM v2 pool / position / NFT account / vaults / event authority | cp-amm seeds `["pool", damm_config, max(mint,wsol), min(mint,wsol)]`, `["position", nft_mint]`, `["position_nft_account", nft_mint]`, `["token_vault", token_mint, damm_pool]`, `["__event_authority"]` |
| Raydium CPMM pool / lp mint / vaults / observation / authority | `["pool", amm_config, token0, token1]`, `["pool_lp_mint", pool]`, `["pool_vault", pool, mint]`, `["observation", pool]`, `["vault_and_lp_mint_auth_seed"]` |

## Accounts
- **Config**: admin, protocol_treasury, fee_bps (100), creator/protocol/engine share bps (4000/3000/3000), settle_target_lamports (85 SOL), initial_virtual_sol (30 SOL), initial_virtual_token (1.073B), curve_token_supply (793.1M), burn_min_lamports (0.01 SOL), tick_tip_lamports, settle_rent_lamports (0.06 SOL kept back for venue account rent), tick_max_trade_bps (200 = engine trade cap, % of DAMM vault depth), tick_slippage_bps (1000), raydium_split_bps (0 = DAMM only, max 5000), damm_config (`AeLtDKgw3XnXbr3Kgfbcb7KiZULVCQ5mXaFDiG9n7EgW`, 1% fee, fees in SOL, full range), engine defaults, paused, coins_created.
- **Pool**: mint, creator, virtual/real reserves, k, anchor_price (price × 1e18, lamports per base unit), anchor_slot, engine_sol, engine_token, burn_tank_lamports, creator/protocol fees accrued, total_burned, catches, releases, burns, ticks, volume_sol, phase (Curve | Settled), damm_pool, damm_position, position_nft_mint, raydium_pool, raydium reserves, params (catch_drop_bps 150, release_rise_bps 150, catch_max_bps 5000, release_max_bps 5000, anchor_window_slots 38, drip_bps 100, burn_bps 2000), sol_vault_base, slots, bumps.
- Token: 6 decimals, 1B supply minted to the token vault, mint authority revoked, no freeze authority, immutable Metaplex metadata.

## Instructions
- `initialize_config(protocol_treasury)` / `update_config(ConfigArgs)` / `transfer_admin(new_admin)`: admin.
- `create_coin(name, symbol, uri)`: signers creator + new mint keypair.
- `buy(sol_in, min_tokens_out)` / `sell(tokens_in, min_sol_out)`: constant product on virtual reserves, fee in SOL split creator/protocol/engine (burn_bps of the engine share goes to the burn tank). In the same instruction: anchor roll (time weighted: moves toward the pre-trade price by elapsed_slots / anchor_window_slots, fully once the window has passed), **catch** on sells (engine buys up to catch_max_bps of the sold size when the post-trade price is ≥ catch_drop_bps under max(anchor, pre-trade price)), **release** on buys (engine sells up to release_max_bps of the buy size when the post-trade price is ≥ release_rise_bps over min(anchor, pre-trade price) and the engine is coin heavy). In engine_tick the catch/release decision uses the anchor before it rolls., **burn** (burn tank buys on the curve and burns when ≥ burn_min_lamports). The final buy is capped to the tokens left on the curve.
- `claim_creator_fees` (creator signs), `claim_protocol_fees` (anyone, pays config.protocol_treasury).
- `settle`: permissionless once real_sol ≥ settle_target. Creates the Meteora DAMM v2 pool (mint = token A, WSOL = token B) by CPI `initialize_pool` with the SOL vault PDA as payer and the **Pool PDA as position owner**; price carried over from the curve. Unsold remainder is burned, dust and the unspent rent reserve go to the engine, engine SOL is wrapped into engine WSOL. Client must create ATA(sol_vault, mint) and ATA(sol_vault, WSOL) idempotently in the same transaction and request ~1.4M CU.
- `settle_raydium`: permissionless when raydium_split_bps > 0 left a reserve; creates the Raydium CPMM pool (`CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C`, note the real id ends in `P1C`) from the reserved split, LP held by the SOL vault PDA. Pass the amm config (index 0: `D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2`).
- `engine_tick`: permissionless after settle. Claims DAMM v2 position fees (SOL), splits them per config, pays the caller tip, then catch / release / drip by CPI swaps on DAMM v2, venue gap correction against Raydium when the Raydium accounts are passed as remaining accounts `[amm_config, authority, pool_state(w), vault_token(w), vault_wsol(w), observation(w), cpmm_program]`, then burn via swap + burn.

## Events
`CoinCreated`, `Trade`, `Catch`, `Release`, `Burn`, `Settled`, `RaydiumSettled`, `EngineTick` (action 0 none, 1 catch, 2 release, 3 drip, 4 gap correction), `FeesClaimed`. `venue` on Catch/Release/Burn: 0 curve, 1 DAMM v2.

## Build and test
```
# toolchain: agave 4.3.0 (cargo-build-sbf, platform-tools v1.57), anchor-cli 0.31.1
# mainnet only accepts sBPFv3 deployments (SIMD-0500), so build for v3:
anchor build --no-idl -- --arch v3   # -> target/deploy/living_pool.so (ELF flags 0x3)
anchor idl build -o target/idl/living_pool.json
cp target/deploy/living_pool.so target/idl/living_pool.json artifacts/
node tests/run.mjs                 # same as: anchor run test
```
`tests/run.mjs` starts `solana-test-validator` with DAMM v2, Metaplex Token Metadata and Raydium CPMM programs plus the DAMM config, Raydium amm config and Raydium fee receiver, all dumped from mainnet into `tests/fixtures` (re-dumped automatically if missing), loads `living_pool.so` at the program id, and runs `tests/living_pool.test.mjs` (node:test, plain JS, uses the root node_modules). Rust unit tests for the fixed point math: `cargo test -p living_pool --lib`.
