# Living Pool — build spec (shared by all agents)

Working name only. Do not brand anything; the product name is chosen later. Use `living_pool` / `livingpool` as identifiers.

## What it is
A Solana launchpad running on our own AMM program. Each coin launches on a "living pool": a bonding-curve AMM whose engine rules run **inside every trade instruction** (no bot needed for the core moves). When a coin reaches its settle target, the program moves liquidity into Meteora DAMM v2 (required) and optionally Raydium CPMM, and the engine keeps defending the coin there via a permissionless crank.

## Repo layout (single Railway service, repo root = Node app)
```
/package.json            Node ESM app (plain JavaScript, no TypeScript), "start" script at root
/.env.example            ONLY values with no default in code: MONGO_URI, TOKEN_CA
/.gitignore              node_modules, .env, target, test-ledger, _to_delete/ ...
/src/...                 backend (Express API, indexer, crank, wallet bootstrap, deployer)
/programs/living_pool/   Anchor program (Rust)
/Anchor.toml, /Cargo.toml
/tests/                  program tests (local validator with mainnet programs cloned)
/artifacts/              built living_pool.so + idl json committed for the backend's self-deploy
SPEC.md
```

## On-chain program `living_pool` (Anchor)

### Accounts
- `Config` (PDA ["config"]): admin, protocol_treasury, fee_bps (total trade fee, default 100 = 1%), split bps: creator / protocol / engine (default 40/30/30 of the fee), settle_target_lamports (default 85 SOL), engine params defaults, paused flag.
- `Pool` (PDA ["pool", mint]): mint, creator, virtual_sol, virtual_token, real_sol, real_token, k-curve state, anchor_price (rolling reference price, fixed point), anchor_slot, engine_sol (lamports held for engine), engine_token (inventory), burn_tank_lamports, creator_fees_accrued, protocol_fees_accrued, total_burned, catches, releases, phase (Curve | Settled), damm_pool, damm_position, raydium_pool (optional), params (catch_drop_bps default 150, release_rise_bps default 150, catch_max_bps default 5000 = up to half of sold size, release_max_bps 5000, anchor_window_slots ~ 15s worth, drip, burn_bps of engine income default 2000).
- Vaults: SOL vault PDA, token vault ATA owned by pool PDA, engine token ATA owned by pool PDA.

### Instructions
- `initialize_config`, `update_config` (admin).
- `create_coin(name, symbol, uri)`: creates the SPL mint (Token program, 6 decimals, 1B supply minted to the pool vault, mint authority revoked after mint), Metaplex metadata, Pool. Creator = signer.
- `buy(sol_in, min_tokens_out)` / `sell(tokens_in, min_sol_out)`: constant-product on virtual reserves. Fee taken in SOL and split creator / protocol / engine. **Engine rules run in the same instruction:**
  - **Catch**: on a sell, if post-trade price is ≥ catch_drop_bps below anchor_price (anchor within window), engine uses engine_sol to buy back up to catch_max_bps of the sold amount at curve price; bought tokens go to engine_token inventory.
  - **Release**: on a buy, if post-trade price ≥ release_rise_bps above anchor, and engine is coin-heavy (engine_token value > engine_sol), engine sells up to release_max_bps of the buy size from inventory into the curve; SOL back to engine_sol.
  - **Burn**: burn_bps of every engine fee income goes to burn_tank; when burn_tank ≥ a minimum, it buys tokens on the curve and burns them (same instruction).
  - Anchor price update: rolls toward current price when the window has passed.
  - Emit events: `Trade`, `Catch`, `Release`, `Burn`, `Settled`, `EngineTick`, `FeesClaimed`.
- `claim_creator_fees`, `claim_protocol_fees`.
- `settle()`: permissionless once real_sol ≥ settle_target. CPIs into **Meteora DAMM v2** (cp-amm, program `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`) to create a pool for mint/WSOL with the curve's real SOL + remaining tokens; the position (NFT) is owned by the Pool PDA. Optional split into **Raydium CPMM** (`CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP8C`). phase = Settled; trading on our curve stops.
- `engine_tick()`: permissionless crank after settle. Claims DAMM v2 position fees to the Pool PDA, splits them per config (creator / protocol / engine), then runs catch / release / burn / drip by CPI swaps on the DAMM v2 (and Raydium if present) pool, comparing pool price vs anchor. Pays the caller a small tip from engine_sol. If both venues exist, also corrects price gap between them.

### Testing
Local `solana-test-validator` with Meteora DAMM v2, Raydium CPMM, Metaplex Token Metadata and their config accounts cloned from mainnet (`--clone-upgradeable-program` / `--clone`; mainnet RPC `https://api.mainnet-beta.solana.com` works from this workspace). Tests in plain JS (mocha or node:test) covering create, buy, sell, catch, release, burn, fee claims, settle into DAMM v2, engine_tick after settle.

## Backend (Node ESM, plain JS)
- Env: only `MONGO_URI` and `TOKEN_CA` (our own platform token, launched separately on Raydium LaunchLab). Everything else has defaults in code (RPC list with fallback, cluster, etc.) and overrides are documented in README, not in .env.example.
- On boot: creates the deployer / crank / treasury wallets itself and stores them in Mongo (**insert only, never overwrite a key; every key also written to a backup collection**). Prints in logs which wallet needs funding and how much (program deploy rent + buffer, crank fees). Once funded, deploys the program itself from `/artifacts/living_pool.so` (upgradeable loader: buffer write + deploy, done in JS), runs `initialize_config`, and stores program id in Mongo. No CLI needed on Railway.
- Indexer: subscribes/polls program logs, decodes Anchor events, stores coins, trades, catches, releases, burns, settles in Mongo (own collections with a unique prefix; never touch other data in the shared cluster).
- Crank: calls `settle` when a pool is eligible and `engine_tick` on settled pools on an interval.
- Protocol treasury: periodically uses protocol fees to buy and burn TOKEN_CA (via Raydium LaunchLab before graduation, Raydium CPMM/Jupiter after). Our own token's creator fee is untouched.
- API (Express): `/api/health`, `/api/coins`, `/api/coins/:mint`, `/api/coins/:mint/trades`, `/api/coins/:mint/engine` (moves with tx sigs), `/api/stats`, `/api/tx/create`, `/api/tx/buy`, `/api/tx/sell` (return unsigned txs for the user's wallet to sign). No-store cache headers. Nothing is returned for config-dependent fields until config exists (no placeholder words like "soon", "loading", "TBA", "not deployed").
- No `mongodb-memory-server` or anything that downloads mongod in package.json. For tests, a real MongoDB may be installed in this workspace outside the repo.
- Never commit/push git. No co-author lines.

## LARP-check requirements (an AI bot checks whether the project is real)
Every claim in README / API must be backed by code. Program must be real Rust with real instructions, tests that run, events that are emitted, explorer-linkable addresses. No mock data paths in production code.
