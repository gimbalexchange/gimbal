# Gimbal

Gimbal ([gimbal.exchange](https://gimbal.exchange), [x.com/gimbalexchange](https://x.com/gimbalexchange)) is a Solana launchpad running on its own AMM program (`programs/living_pool`). This repo root is one Node service (Railway): API, indexer, crank, protocol treasury, and the program's self-deploy.

## Run

```
npm install
npm start
```

`.env` needs two values: `MONGO_URI` and `TOKEN_CA`. Nothing else.

## What happens on boot (`src/bootstrap.js`)

1. Creates the `deployer`, `crank` and `treasury` keypairs and stores them in Mongo. Insert only: a key is written to `lp_wallet_backups` first, then inserted into `lp_wallets` (unique per role). No code path updates or deletes a stored key (`src/wallets.js`).
2. Imports the program keypair from `artifacts/living_pool-keypair.json` (its address is the program's declared id) the same way.
3. Reads `artifacts/living_pool.so`, works out the exact deploy cost with `getMinimumBalanceForRentExemption` (buffer, programdata at 1.25x the binary size (`MAX_DATA_LEN_FACTOR`), program account) plus write tx fees and a 0.05 SOL buffer, and logs lines like
   `FUND DEPLOYER <address> with <n> SOL ...` and `FUND CRANK <address> with 0.05 SOL ...` every 15 s until funded.
4. Deploys the program through the BPF upgradeable loader in plain JS (`src/deployer.js`): create buffer, write chunks, verify the buffer byte for byte, `DeployWithMaxDataLen`. A restart resumes: only chunks that differ on chain are rewritten.
5. Calls `initialize_config` with the treasury wallet as `protocol_treasury` (fee split, settle target and engine settings are the program's defaults, see PROGRAM.md), stores the program id in Mongo, then starts the indexer, crank and treasury.

The upgrade authority and config admin is the deployer wallet.

## Services

- **Indexer** (`src/indexer.js`): websocket `onLogs` on the program plus polling `getSignaturesForAddress` as fallback. Decodes Anchor events (`CoinCreated`, `Trade`, `Catch`, `Release`, `Burn`, `Settled`, `RaydiumSettled`, `EngineTick`, `FeesClaimed`) and mirrors every `Pool` account into `lp_coins`.
- **Crank** (`src/crank.js`): every 20 s calls `settle` on pools whose real SOL reached the config's settle target (creating the SOL vault token accounts in the same tx), `settle_raydium` when the config's Raydium split is above 0, and `engine_tick` on settled pools (with the Raydium accounts once that pool exists). Every crank tx is simulated first, and an `engine_tick` that would do nothing is not sent.
- **Protocol treasury** (`src/treasury.js`): every 10 min claims protocol fees from each pool into the treasury wallet, spends treasury SOL above 0.01 SOL (once it is at least 0.05 SOL) on `TOKEN_CA`, and burns every `TOKEN_CA` the treasury holds. Before bonding it buys on Raydium LaunchLab with the raw `buyExactInInstruction` (SDK pinned `0.2.87-alpha`, legacy tx); after bonding it swaps on the coin's Raydium CPMM pool, whose id is derived from CPMM config `2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB`. Phase is detected by whether that CPMM pool exists. Every transaction is simulated before it is sent; wrapped SOL accounts are closed. The token's own fee claims (LaunchLab platform vault, CPMM creator fee, Fee Key NFT) are never touched by the backend.

## API

All responses carry `Cache-Control: no-store`. Every address and signature comes with a Solscan link field next to it. Until the on-chain config exists, `/api/health` returns only `ok`, `service`, `site`, `x`, `cluster`, `time` (and the token if set) and every other route answers 503.

| Route | |
| --- | --- |
| `GET /api/health` | program, config, treasury, crank (with links), deploy tx, crank last run |
| `GET /api/coins?limit&offset&sort=volume` | coins with pool state, price in SOL and USD, market cap |
| `GET /api/coins/:mint` | one coin with counts and its settle record |
| `GET /api/coins/:mint/trades` | trades with tx links |
| `GET /api/coins/:mint/engine` | catches, releases, burns, engine ticks, settles with tx links |
| `GET /api/stats` | totals and volume |
| `GET /api/coins/:mint/candles?interval` | OHLC candles from indexed trades plus absorption, distribution and burn markers (interval picked automatically when omitted) |
| `GET /api/coins/:mint/quote?side&amount` | output amount for a buy (lamports in) or sell (base units in) |
| `GET /api/wallet/:address?mint` | SOL balance and, with `mint`, token balance |
| `POST /api/upload/metadata` `{name,symbol,description,image,website,twitter,telegram}` | uploads the image (data URL, up to 100 KB) and metadata JSON to Arweave through ArDrive Turbo, returns `uri` |
| `POST /api/tx/create` `{wallet,name,symbol,uri,solIn?}` | unsigned `create_coin` tx (mint key signed in) + mint address; with `solIn` the first buy is in the same tx |
| `POST /api/tx/buy` `{wallet,mint,solIn,slippageBps?,minTokensOut?}` | unsigned `buy` tx, quote and min out |
| `POST /api/tx/sell` `{wallet,mint,tokensIn,slippageBps?,minSolOut?}` | unsigned `sell` tx, quote and min out |
| `POST /api/tx/send` `{transaction,blockhash,lastValidBlockHeight}` | relays a wallet signed tx and waits for confirmation |

Transactions are base64 legacy transactions for the user's wallet to sign and send. Amounts are raw units (lamports, token base units with 6 decimals).

## Frontend

Server rendered pages with clean URLs, from the same service (`src/server.js`, `src/web/`):

- `/` landing with the three.js dot cloud scene (`public/js/scene.js`), facts from `/api/stats` (zero values are left out)
- `/app` coin board, `/app/<mint>` coin terminal (candles, engine feed, trades, buy and sell), `/app/launch` launch flow
- `/docs`

Shared read queries live in `src/market.js` and are used by both the pages and the API. Formatting and card markup in `public/js/format.js` are imported by the server and the browser. Wallets connect through the Wallet Standard (`public/js/wallet.js`, no adapter framework). three.js is served from `node_modules/three/build` at `/vendor/three/`. The token box (CA, copy, Buy link to Raydium LaunchLab) renders only when `TOKEN_CA` is set; its symbol is read from the token's Metaplex metadata (`src/token.js`).

## Mongo

The cluster is shared. This app only uses collections starting with `lp_` in database `livingpool`: `wallets`, `wallet_backups`, `state`, `coins`, `trades`, `catches`, `releases`, `burns`, `settles`, `engine_ticks`, `fee_claims`, `treasury_burns`, `cursor`.

## Overrides (optional env values, all have defaults in `src/config.js`)

| Name | Default |
| --- | --- |
| `PORT` | 3000 |
| `CLUSTER` | `mainnet-beta` |
| `RPC_URLS` (or `RPC_URL`) | 8 public mainnet RPCs, comma separated, tried in order with automatic fallback |
| `DEV_PRIVATE_KEY` | none: the app makes its own wallets. When set, the dev wallet deploys the program, funds the crank, launches the token with its 5% first buy and receives its fees |
| `AUTO_CLAIM` | off. Set to 1 to let the app claim fees and recycle them into the engine |
| `ENGINE_ON` | off. Set to 1 to let the token engine trade |
| `ENGINE_TICK_MS`, `ENGINE_BEAT_MS`, `ENGINE_SLOW_MS`, `FEE_CLAIM_MS`, `FEE_RECYCLE_MS` | 1000, 250, 30000, 600000, 60000 |
| `WS_URL` | websocket of the active RPC |
| `DB_NAME` / `COLLECTION_PREFIX` | `livingpool` / `lp_` |
| `PROGRAM_SO_PATH` / `PROGRAM_IDL_PATH` | `artifacts/living_pool.so` / `artifacts/living_pool.json` |
| `FUNDING_POLL_MS`, `INDEXER_POLL_MS`, `CRANK_INTERVAL_MS`, `TREASURY_INTERVAL_MS` | 15000, 5000, 20000, 600000 |
| `TREASURY_MIN_SOL`, `TREASURY_KEEP_SOL`, `TREASURY_SLIPPAGE_BPS` | 0.05, 0.01, 300 |
| `CRANK_FUND_SOL`, `DEPLOY_BUFFER_SOL` | 0.05, 0.05 |
| `WRITE_CHUNK_BYTES`, `WRITE_CONCURRENCY`, `PRIORITY_MICRO_LAMPORTS`, `MAX_DATA_LEN_FACTOR` | 900, 16, 20000, 1.25 |
| `RAYDIUM_AMM_CONFIG` | `D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2` (CPMM config index 0, for `settle_raydium`) |

## Gimbal's own token (`src/platform/`)

Launched from a private launch page in the app (path and passcode printed in the logs on every boot). The app makes the fee wallet (insert only, backed up in `lp_wallet_backups`, private key printed once in the logs when made and exportable from the page with EXPORT) and the engine wallet. Until launch it logs `FUND FEE WALLET <address> with <n> SOL`. Page actions: dry run (with the image), Launch (type LAUNCH), Put CA on site, Check fees, Claim (type CLAIM), Export key, Pause/Resume engine.

Fee rules (fixed in `src/platform/strategy.js`): every fee is claimed into the fee wallet (LaunchLab platform and creator vaults before bonding, CPMM creator fee and locked liquidity fees after), each claim simulated and skipped under 0.005 SOL. The first 300 USD of SOL (price agreed by at least two sources, `src/price.js`) stays in the fee wallet; only the excess moves to the engine. The engine trades from 5 SOL. At most 15 SOL ever moves; then auto claiming stops for good (stored in `lp_platform`). The engine's own creator fee is sent back to it (recycle) without touching the 300 USD. Engine moves: `GET /api/token/engine`.

## Platform token launch tool (`launch/`)

A separate local tool that runs on your PC, not on Railway (it has its own `package.json`; the root app never imports it and `.railwayignore` leaves it out). It launches the platform token on Raydium LaunchLab with a 10% dev buy in the launch transaction and claims that token's fees.

```
cd launch
npm install
node selftest.mjs     offline check of the curve maths and tx sizes
npm run check         dry run, sends nothing
npm run launch        dry run, then type LAUNCH to send
npm run claim         claims curve fees, CPMM creator fee and locked liquidity fees
```

1. Fill in the `TOKEN` and `PLATFORM` blocks at the top of `launch/launch.js` and put the image (under 100 KB) in `launch/`. The tool refuses to check or launch while any of those fields are empty.
2. Create `launch/.env` with `DEV_PRIVATE_KEY` and `RPC_URL` (mainnet).
3. Fund the dev wallet with about 3.25 SOL (plus 0.0055 SOL if the wallet has no LaunchLab platform yet).
4. The mint key and journal are written to `launch/backups/` and never overwritten. After launch, set `TOKEN_CA` on Railway to the printed CA.
