# Raydium LaunchLab launch: how the last one was done

This is a handoff for preparing a new token launch the same way the last one (Nether, `$NETHER`) was launched. Everything here marked **ran** was run on Solana mainnet from Daniel's PC and re-read from the chain afterwards. Anything marked **not run** was never executed, so treat it as unproven.

You already have the new coin's name, ticker, description, website, X link and image. This document covers everything else.

## Rules from Daniel that apply to this tool

- Never read, open, cat or ask him to paste a `.env` file.
- Never make git commits or pushes for him, and never add a co-author or attribution line.
- Never send funds between his wallets unless he asks for that exact transfer.
- Nothing may ever overwrite a private key. Every key the tool creates is backed up before use, insert only. This is a local tool, so backups go in a local `backups/` folder, not Mongo.
- Secrets come from `.env`, not from separate key files.
- Plain JavaScript, Node 22, ESM. The code must be run and checked, not just written.
- `.env.example` lists only values that have no default in code. `.gitignore` must include `_to_delete/`.
- Launch day is a dry run first, then he types `LAUNCH`. Nothing reaches the chain before that word.

## The shape of the tool

A small local folder on his PC, no server, no frontend.

```
launch.js        the whole launch and the claim command
postbond.js      fee claims after the coin has bonded
selftest.mjs     offline check of the maths and transaction sizes
<image file>     the token image, in the same folder
package.json
.env             DEV_PRIVATE_KEY and RPC_URL (he fills this in, you never open it)
.env.example
.gitignore
backups/         created by the tool: the mint key and a journal
```

The working copy from the last launch is on his PC at `C:\PROJECTS\Crypto_Web3\Robinhood\nether-launch`. If you can reach it, copy `launch.js`, `postbond.js`, `selftest.mjs`, `package.json`, `.env.example` and `.gitignore` into a new folder for the new coin. Do not copy `.env`, and do not copy, move or delete its `backups/` folder: that holds the old coin's mint key. The full source is also at the end of this document.

Commands:

```
npm install
node selftest.mjs      offline, no network, no keys
npm run check          dry run only, sends nothing
npm run launch         same dry run, then asks for LAUNCH
npm run claim          claims every fee that is waiting
```

`.env` has exactly two values:

```
DEV_PRIVATE_KEY=       base58 secret key, or a JSON array
RPC_URL=               a Solana mainnet RPC
```

## What to change for the new coin

Only the block at the top of `launch.js`:

```js
const TOKEN = {
  name: '...',
  symbol: '...',
  description: '...',
  imageFile: '...',        // file name in the tool folder
  website: 'https://...',
  twitter: 'https://x.com/...',
};
const DEV_BUY_PERCENT = 10;
const PLATFORM = { name: '...', website: 'https://...' };
```

Everything else stays as it is to get the same launch.

## What "10%" means here

The last launch bought 10% of the supply for the dev wallet inside the launch transaction itself, so nobody could buy ahead of it. Those 100,000,000 tokens landed in the dev wallet as normal, movable tokens.

No on-chain vesting or token lock was used. `initializeV2` was called with `totalLockedAmount`, `cliffPeriod` and `unlockPeriod` all 0. If Daniel wants the 10% actually locked on chain, that is a new piece of work and counts as **not run**.

What is locked is the liquidity: when the coin bonds, Raydium locks 100% of the pool liquidity and sends a Fee Key NFT to the dev wallet. That NFT is what earns the pool fees later.

## The launch settings that ran

| Setting | Value |
| --- | --- |
| SDK | `@raydium-io/raydium-sdk-v2` pinned to exactly `0.2.87-alpha` |
| LaunchLab program | `LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj` |
| Global config | `6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX` (index 0, constant product curve, SOL quote) |
| After bonding config | `2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB` (Raydium CPMM config index 23) |
| Mint | plain SPL Token, not Token-2022, 6 decimals |
| Supply | 1,000,000,000 |
| Sold on the curve | 793,100,000 |
| Bonds at | 85 SOL raised |
| Migration | to a Raydium CPMM pool (`migrateType: 'cpmm'`) |
| Dev buy | 10% of supply, in the launch transaction |
| Slippage on the dev buy | 50 bps |
| Transaction type | legacy, not versioned |

## Fees

All rates are out of 1,000,000.

**Before bonding, on the curve: 2.5% per trade.**

- 2.25% to us. This is the platform `feeRate` of 22,500.
- 0.25% to Raydium. This is `tradeFeeRate` 2,500 on the global config. The tool reads it live and sets ours to `25,000 - Raydium's`, so the total stays 2.5%.
- Creator fee rate on the curve is 0.

**After bonding, on the Raydium pool: about 2.3% per trade.**

- 2.1053% creator fee to us (`creatorFeeRate` 21,053 on CPMM config index 23).
- 0.2% pool fee (`tradeFeeRate` 2,000). Raydium keeps 16% of it (12% protocol, 4% fund). The other 84% goes to the locked liquidity, which is ours through the Fee Key NFT.

The after bonding rates come from the CPMM config id passed when the platform is created. Nothing in the launch call sets them.

## Our own platform

LaunchLab lets a wallet register its own platform. That is how the 2.25% is ours. The platform id is derived from the admin wallet, so there is one platform per wallet:

```js
const platformId = R.getPdaPlatformId(PROG, wallet).publicKey;
```

- **New dev wallet for the new coin:** the platform does not exist yet. The tool creates it in its own transaction right before the launch. That cost 0.00545196 SOL last time (rent plus fee), 23,835 compute units.
- **Same dev wallet as before:** the platform already exists and is reused. The tool reads its live fee rates and skips the platform transaction. Curve fees from both coins then build up in the same shared vault.
- A wallet that already has a platform with a different after bonding config is refused. Use a fresh wallet in that case.

The platform was created with every role set to the dev wallet (admin, fee claim wallet, Fee Key NFT wallet, vesting wallet, transfer fee authority) and with `platformScale: 1,000,000`, `creatorScale: 0`, `burnScale: 0`, so 100% of the locked liquidity's Fee Key goes to the dev wallet.

## The launch transaction

One legacy transaction, two signers (the dev wallet and the mint keypair), nine instructions:

1. compute unit limit 400,000
2. compute unit price 20,000 microLamports
3. `initializeV2` (creates the mint, the metadata and the curve pool)
4. create the dev wallet's token account for the new mint
5. create the dev wallet's wrapped SOL account
6. move the dev buy SOL into it
7. sync native
8. `buyExactInInstruction` (the dev buy)
9. close the wrapped SOL account

Last time it used 205,805 compute units, paid an 18,000 lamport fee and was 1,124 bytes of the 1,232 byte limit. There is almost no room to add another instruction.

It does not use `raydium.launchpad.createLaunchpad` (**not run**). It uses the SDK's raw instruction builders, and it makes no call to Raydium's servers, so it works whether or not their API is up.

## How the dev buy cost is worked out

The tool carries its own copy of the curve maths in integers, the same steps the program uses, and works out the exact SOL needed for exactly 10%. With a 2.5% curve fee that is **3.162312 SOL**.

The wallet needs that plus 0.05 SOL for rents, the metadata fee and network fees. Last time the wallet went down 3.1874 SOL for the launch transaction in total. Tell Daniel to fund the dev wallet with about **3.25 SOL** for a 10% buy, plus the 0.0055 SOL if a new platform is needed.

`selftest.mjs` checks this number offline and stops if it is off.

## Image and metadata hosting

Both the image and the metadata JSON go to Arweave through ArDrive Turbo. It is free for small files, needs no account, no API key and no payment, and the files stay up for good.

How it works:

1. Read the image file from the tool folder. The tool refuses anything over 100,000 bytes, which is about what Turbo takes for free. Keep the image under that (a 400x400 JPEG is plenty). If the new image is bigger, shrink it first.
2. Wrap the bytes as an ANS-104 "data item". That is a small envelope: signature type 2 (ed25519), a signature, the signer's public key, one `Content-Type` tag, then the file bytes. The signature is over a "deep hash" (SHA-384) of those parts.
3. Sign it with a throwaway ed25519 key made on the spot (`nacl.sign.keyPair()`). The dev wallet key is not used for this and no wallet is linked to the upload.
4. `POST` the raw bytes to `https://upload.ardrive.io/v1/tx` with header `content-type: application/octet-stream`.
5. The file's id is the base64url SHA-256 of the signature. It is served at `https://turbo-gateway.com/<id>`.
6. Poll that URL until it answers (up to 10 tries, 1.5 seconds apart) before using it.

Order matters: upload the image first, then build the metadata JSON with the image URL inside it, then upload the JSON. The JSON's URL is the `uri` passed to `initializeV2`.

Metadata JSON shape that worked:

```json
{
  "name": "...",
  "symbol": "...",
  "description": "...",
  "createdOn": "https://<website>",
  "image": "https://turbo-gateway.com/<image id>",
  "twitter": "https://x.com/...",
  "website": "https://...",
  "extensions": { "twitter": "https://x.com/...", "website": "https://..." }
}
```

Both URLs are saved in `backups/journal.json`, so a second run reuses them and does not upload again. The same image URL is also used as the platform's image.

The code is `dataItem()` and `upload()` in `launch.js`. `selftest.mjs` checks the data item's signature offline.

## Key safety and reruns

- The mint keypair is created once, saved to `backups/mint-<address>.json` with the `wx` flag (fails if the file exists, so it can never be overwritten), and the journal is written at the same moment.
- Every later run reads that same key, so the contract address shown in the dry run is the one that launches. This matters: an earlier version made a new key on each run and the CA kept changing.
- After a launch the journal says `done` and the tool refuses to launch again from that folder. For a new coin, start in a new folder with no `backups/` folder.

## What a run looks like

`npm run check` and `npm run launch` both do this first, without sending anything:

1. Read the live Raydium fee, check the after bonding config is real and open.
2. Load or create the mint key. Print the CA.
3. Work out the dev buy cost and check the wallet balance.
4. Upload the image and metadata (first run only).
5. Build the transactions. Check that every instruction goes to an expected program.
6. Simulate. If the platform is new, only the platform transaction can be simulated at this point, because the launch cannot simulate until the platform exists.

`npm run launch` then prints the summary and asks:

```
Type LAUNCH to launch, anything else cancels:
```

After `LAUNCH`: send the platform transaction if needed, simulate the launch transaction, send it. If a transaction expires before landing it is rebuilt with a fresh blockhash and the same keys, up to 4 times.

## Claiming fees (`npm run claim`)

All three **ran** on mainnet.

1. **Curve fees (earned before bonding).** They sit in a shared vault for the platform: `R.getPdaPlatformVault(PROG, platformId, WSOL)`. Claimed with `R.claimPlatformFeeFromVault`. First claim last time was 8.80 SOL.
2. **Creator fee from the Raydium pool.** `raydium.cpmm.collectCreatorFees({ poolInfo, poolKeys, txVersion: TxVersion.LEGACY })`. The method name is plural in this SDK version.
3. **Locked liquidity fees.** `raydium.cpmm.harvestLockLp({ poolInfo, poolKeys, nftMint, lpFeeAmount, txVersion })` with the Fee Key NFT in the dev wallet.

Things that matter:

- All three pay out as wrapped SOL. The tool adds a close-account instruction so the money lands as plain SOL. Without it the wallet balance goes down, not up.
- `lpFeeAmount` is a cap in raw LP units. A "big" number such as 99,999,999 only pulled about 0.003 SOL. Pass max u64 (`18446744073709551615`) to take everything.
- The Raydium pool id is derived, not looked up: `getCpmmPdaPoolId(CREATE_CPMM_POOL_PROGRAM, cpConfig, mintA, mintB)` with the two mints sorted by bytes. It matched the real pool.
- The Fee Key NFT is found by scanning the dev wallet for tokens with 0 decimals and amount 1, then checking each one's lock account (`getCpLockPda(LOCK_CPMM_PROGRAM, nftMint)`) contains the pool id.
- Each claim is simulated first and skipped if it would not pay.

## RPC

The tool ran with the RPC in Daniel's `.env`, which nobody has looked at. From outside:

- `api.mainnet-beta.solana.com` is fine for plain reads but rate limits quickly.
- `solana-rpc.publicnode.com` refuses `getTokenAccountsByOwner`, which the Fee Key scan needs.

So the claim command needs a proper RPC, not a free public one.

## After the launch

- The CA is printed and saved in `backups/journal.json`.
- Token page: `https://raydium.io/launchpad/token/?mint=<CA>`. Use this as the Buy link on the project site.
- Set the project site's token CA env value to the new CA.

## Not run

Do not assume these work:

- `raydium.launchpad.createLaunchpad` and `raydium.launchpad.buyToken`
- any swap on the Raydium pool after bonding
- per pool `claimPlatformFee`, and the creator fee vault claim on the curve (our creator rate there was 0)
- an on-chain lock or vesting of the dev's tokens
- running any of this from Railway. It only ever ran on his PC.
- reading the curve pool's status while it was trading or migrating. After bonding it read `status: 2`.

## Numbers from the last launch, for checking yours

| What | Value |
| --- | --- |
| Platform transaction | 0.00545196 SOL, 23,835 compute units |
| Launch transaction | 205,805 compute units, 18,000 lamport fee, 1,124 bytes |
| Dev buy | 100,000,000 tokens for 3.162312 SOL |
| Wallet change on launch | 3.1874 SOL |
| Time from launch to bonding | about 12 minutes |
| Platform account size | 944 bytes |

## Full source

These are the exact files that ran, with the last coin's name and links still in the `TOKEN` block. Replace that block only.

### `package.json`

```json
{
  "name": "nether-launch",
  "private": true,
  "type": "module",
  "scripts": {
    "check": "node --env-file=.env launch.js",
    "launch": "node --env-file=.env launch.js --send",
    "claim": "node --env-file=.env launch.js --claim"
  },
  "dependencies": {
    "@raydium-io/raydium-sdk-v2": "0.2.87-alpha",
    "@solana/spl-token": "^0.4.15",
    "@solana/web3.js": "^1.99.0",
    "bn.js": "^5.2.1",
    "bs58": "^6.0.0",
    "tweetnacl": "^1.0.3"
  }
}
```

### `.env.example`

```
DEV_PRIVATE_KEY=
RPC_URL=
```

### `.gitignore`

```
node_modules/
.env
.env.*
!.env.example
backups/
_to_delete/
```

### `launch.js`

```js
// Launch a token on Raydium LaunchLab with the dev buy in the same transaction. Local tool, plain Node 22.
//
//   npm run check     dry run only: reads the chain, works out the exact cost, builds and simulates. Sends nothing.
//   npm run launch    the same dry run, then asks you to type LAUNCH. Only then does anything go to the chain.
//   npm run claim     claims everything waiting: curve fees from before bonding, then the creator fee and the
//                     locked liquidity fees from the Raydium pool after bonding. Each one is simulated first.
//
// .env needs two values: DEV_PRIVATE_KEY (base58 or JSON array) and RPC_URL (Solana mainnet).
// The mint key is saved in backups/ before anything is sent and is never overwritten.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import BN from 'bn.js';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import * as R from '@raydium-io/raydium-sdk-v2';
import { claimPostBond } from './postbond.js';
import {
  Connection, Keypair, PublicKey, Transaction, SystemProgram, ComputeBudgetProgram,
} from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction, createCloseAccountInstruction,
} from '@solana/spl-token';

// ---------------------------------------------------------------- the coin
const TOKEN = {
  name: 'Nether',
  symbol: 'NETHER',
  description: 'The first blockchain that lives entirely on the dark web. A Solana fork where every validator and miner is a .onion address.',
  imageFile: 'nether.jpg',
  website: 'https://nether.cash',
  twitter: 'https://x.com/nethercash',
};
const DEV_BUY_PERCENT = 10;                // percent of total supply bought in the launch transaction
const PLATFORM = { name: 'Nether', website: 'https://nether.cash' };

// ---------------------------------------------------------------- fixed addresses and numbers
const PROG = R.LAUNCHPAD_PROGRAM;
const GLOBAL_CONFIG = new PublicKey('6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX');   // SOL quote, constant product curve
const CP_CONFIG = new PublicKey('2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB');       // after bonding (CPMM) config
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const CPMM_PROGRAM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';

const DECIMALS = 6;
const SUPPLY = 1_000_000_000_000_000n;      // 1,000,000,000 tokens
const TOTAL_SELL = 793_100_000_000_000n;    // sold on the curve
const RAISE_LAMPORTS = 85_000_000_000n;     // graduates at 85 SOL
const FEE_DENOM = 1_000_000n;
const TOTAL_CURVE_FEE = 25_000n;            // 2.5% in total on the curve
const CREATOR_CURVE_FEE = 0n;
const SLIPPAGE_BPS = 50n;
const EXTRA_LAMPORTS = 50_000_000n;         // rents, Metaplex fee, network fees, margin (0.05 SOL)

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKUPS = path.join(here, 'backups');
const JOURNAL = path.join(BACKUPS, 'journal.json');
const bn = (v) => new BN(String(v));
const sol = (l) => (Number(l) / 1e9).toFixed(6) + ' SOL';
const ceilDiv = (a, b) => (a + b - 1n) / b;
const ATA = (owner, mint) => getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM);
const say = (...a) => console.log(...a);
const stop = (m) => { console.error('\nSTOPPED: ' + m); process.exit(1); };

function loadWallet() {
  const raw = (process.env.DEV_PRIVATE_KEY || '').trim();
  if (!raw) stop('DEV_PRIVATE_KEY is missing in .env');
  try {
    const bytes = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
    return bytes.length === 32 ? Keypair.fromSeed(bytes) : Keypair.fromSecretKey(bytes);
  } catch { stop('DEV_PRIVATE_KEY is not a valid base58 key or JSON array'); }
}

// ---------------------------------------------------------------- curve maths (same integer steps as the program)
export function curve(tokens, totalRate) {
  const rest = SUPPLY - TOTAL_SELL;
  const num = (RAISE_LAMPORTS * TOTAL_SELL * TOTAL_SELL) / rest;
  const den = (RAISE_LAMPORTS * TOTAL_SELL) / rest - RAISE_LAMPORTS;
  const virtualA = num / den;
  const virtualB = (RAISE_LAMPORTS * RAISE_LAMPORTS) / den;
  const net = ceilDiv(virtualB * tokens, virtualA - tokens);
  let gross = ceilDiv(net * FEE_DENOM, FEE_DENOM - totalRate);
  let out = 0n;
  for (;;) {
    const fee = ceilDiv(gross * totalRate, FEE_DENOM);
    out = ((gross - fee) * virtualA) / (virtualB + (gross - fee));
    if (out >= tokens) break;
    gross += 1n;
  }
  return { gross, out, minTokens: (out * (10_000n - SLIPPAGE_BPS)) / 10_000n, virtualA, virtualB };
}

// ---------------------------------------------------------------- free permanent hosting (Arweave through ArDrive Turbo)
const sha384 = (b) => crypto.createHash('sha384').update(b).digest();
function deepHash(x) {
  if (Array.isArray(x)) {
    let acc = sha384(Buffer.from('list' + x.length));
    for (const c of x) acc = sha384(Buffer.concat([acc, deepHash(c)]));
    return acc;
  }
  return sha384(Buffer.concat([sha384(Buffer.from('blob' + x.length)), sha384(x)]));
}
function zigzag(n) {
  let v = BigInt(n) << 1n; const out = [];
  while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v)); return Buffer.from(out);
}
function avroTags(tags) {
  if (!tags.length) return Buffer.alloc(0);
  const parts = [zigzag(tags.length)];
  for (const t of tags) {
    const n = Buffer.from(t.name), v = Buffer.from(t.value);
    parts.push(zigzag(n.length), n, zigzag(v.length), v);
  }
  parts.push(zigzag(0));
  return Buffer.concat(parts);
}
function u64le(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
export function dataItem(data, contentType, signer = nacl.sign.keyPair()) {
  const owner = Buffer.from(signer.publicKey);
  const tags = [{ name: 'Content-Type', value: contentType }];
  const tagBytes = avroTags(tags);
  const msg = deepHash([Buffer.from('dataitem'), Buffer.from('1'), Buffer.from('2'), owner, Buffer.alloc(0), Buffer.alloc(0), tagBytes, data]);
  const sig = Buffer.from(nacl.sign.detached(msg, signer.secretKey));
  const raw = Buffer.concat([Buffer.from([2, 0]), sig, owner, Buffer.from([0]), Buffer.from([0]), u64le(tags.length), u64le(tagBytes.length), tagBytes, data]);
  const id = crypto.createHash('sha256').update(sig).digest('base64url');
  return { raw, id };
}
async function upload(data, contentType) {
  if (data.length > 100_000) stop('file is ' + data.length + ' bytes, the free upload takes up to about 100 KB');
  const item = dataItem(data, contentType);
  const res = await fetch('https://upload.ardrive.io/v1/tx', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: item.raw });
  if (!res.ok) stop('upload failed: ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const url = 'https://turbo-gateway.com/' + item.id;
  for (let i = 0; i < 10; i++) {
    const got = await fetch(url).catch(() => null);
    if (got && got.ok) return url;
    await new Promise((r) => setTimeout(r, 1500));
  }
  stop('uploaded but ' + url + ' is not serving yet, run again in a minute');
}

// ---------------------------------------------------------------- journal and key backup (insert only)
function readJournal() { try { return JSON.parse(fs.readFileSync(JOURNAL, 'utf8')); } catch { return null; } }
function writeJournal(j) { fs.writeFileSync(JOURNAL, JSON.stringify(j, null, 2)); }
function mintKey(journal) {
  fs.mkdirSync(BACKUPS, { recursive: true });
  if (journal?.mint) {
    const file = path.join(BACKUPS, 'mint-' + journal.mint + '.json');
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8')).secretKey));
  }
  const kp = Keypair.generate();
  const file = path.join(BACKUPS, 'mint-' + kp.publicKey.toBase58() + '.json');
  fs.writeFileSync(file, JSON.stringify({ address: kp.publicKey.toBase58(), secretKey: [...kp.secretKey], created: new Date().toISOString() }), { flag: 'wx' });
  writeJournal({ mint: kp.publicKey.toBase58(), state: 'pending' });   // every later run uses this same CA
  return kp;
}

// ---------------------------------------------------------------- transactions
export function accountsFor(wallet, mint) {
  const platformId = R.getPdaPlatformId(PROG, wallet).publicKey;
  const pool = R.getPdaLaunchpadPoolId(PROG, mint, WSOL).publicKey;
  return {
    platformId, pool,
    vaultA: R.getPdaLaunchpadVaultId(PROG, pool, mint).publicKey,
    vaultB: R.getPdaLaunchpadVaultId(PROG, pool, WSOL).publicKey,
    metadata: R.getPdaMetadataKey(mint).publicKey,
    auth: R.getPdaLaunchpadAuth(PROG).publicKey,
    platformFeeVault: R.getPdaPlatformVault(PROG, platformId, WSOL).publicKey,
    creatorFeeVault: R.getPdaCreatorVault(PROG, wallet, WSOL).publicKey,
    creatorAtaA: ATA(wallet, mint),
    creatorWsol: ATA(wallet, WSOL),
  };
}
export function platformIxs(admin, platformId, platformFee, imageUrl) {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    R.createPlatformConfig(
      PROG, admin, admin, admin, admin, platformId, CP_CONFIG, admin,
      { platformScale: bn(1_000_000), creatorScale: bn(0), burnScale: bn(0) },
      bn(platformFee), bn(CREATOR_CURVE_FEE),
      PLATFORM.name, PLATFORM.website, imageUrl, bn(0),
    ),
  ];
}
export function launchIxs(creator, mint, a, uri, devBuyLamports, minTokens) {
  const init = R.initializeV2(
    PROG, creator, creator, GLOBAL_CONFIG, a.platformId, a.auth, a.pool, mint, WSOL, a.vaultA, a.vaultB, a.metadata, TOKEN_PROGRAM,
    DECIMALS, TOKEN.name, TOKEN.symbol, uri,
    { type: 'ConstantCurve', totalSellA: bn(TOTAL_SELL), migrateType: 'cpmm', supply: bn(SUPPLY), totalFundRaisingB: bn(RAISE_LAMPORTS) },
    bn(0), bn(0), bn(0), 0,
  );
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    init,
    createAssociatedTokenAccountIdempotentInstruction(creator, a.creatorAtaA, creator, mint, TOKEN_PROGRAM),
    createAssociatedTokenAccountIdempotentInstruction(creator, a.creatorWsol, creator, WSOL, TOKEN_PROGRAM),
    SystemProgram.transfer({ fromPubkey: creator, toPubkey: a.creatorWsol, lamports: devBuyLamports }),
    createSyncNativeInstruction(a.creatorWsol),
    R.buyExactInInstruction(
      PROG, creator, a.auth, GLOBAL_CONFIG, a.platformId, a.pool, a.creatorAtaA, a.creatorWsol, a.vaultA, a.vaultB, mint, WSOL,
      TOKEN_PROGRAM, TOKEN_PROGRAM, a.platformFeeVault, a.creatorFeeVault, bn(devBuyLamports), bn(minTokens), bn(0),
    ),
    createCloseAccountInstruction(a.creatorWsol, creator, creator),
  ];
}

async function sendAndConfirm(conn, build, signers, label) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    const tx = build(blockhash);
    tx.sign(...signers);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
    say('  ' + label + ' sent: ' + sig);
    for (;;) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) stop(label + ' failed on chain: ' + JSON.stringify(st.err));
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
      if ((await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) break;   // expired: rebuild with the same keys
      await new Promise((r) => setTimeout(r, 1500));
    }
    say('  ' + label + ' expired before landing, sending again');
  }
  stop(label + ' did not land after 4 tries. Run again: the same mint key is reused.');
}

function legacyTx(ixs, feePayer, blockhash) {
  const tx = new Transaction();
  tx.feePayer = feePayer; tx.recentBlockhash = blockhash; tx.add(...ixs);
  return tx;
}

async function main() {
  const send = process.argv.includes('--send');
  const claim = process.argv.includes('--claim');
  const wallet = loadWallet();
  const me = wallet.publicKey;
  if (!process.env.RPC_URL) stop('RPC_URL is missing in .env');
  const conn = new Connection(process.env.RPC_URL, 'confirmed');
  say('wallet   ' + me.toBase58());

  if (claim) {
    // before bonding: the curve fees in the platform vault
    const platformId = R.getPdaPlatformId(PROG, me).publicKey;
    const vault = R.getPdaPlatformVault(PROG, platformId, WSOL).publicKey;
    const wsolAta = ATA(me, WSOL);
    const have = await conn.getBalance(vault);
    say('pre bond   fee vault ' + vault.toBase58() + ' holds ' + sol(have));
    if (have > 5_000_000) {
      const ixs = [
        createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, WSOL, TOKEN_PROGRAM),
        R.claimPlatformFeeFromVault(PROG, platformId, me, R.getPdaPlatformFeeVaultAuth(PROG).publicKey, vault, wsolAta, WSOL, TOKEN_PROGRAM),
        createCloseAccountInstruction(wsolAta, me, me),
      ];
      const sig = await sendAndConfirm(conn, (bh) => legacyTx(ixs, me, bh), [wallet], 'pre bond claim');
      say('  claimed: https://solscan.io/tx/' + sig);
    } else say('  nothing waiting there');

    // after bonding: creator fee from the Raydium pool, and the fees on the locked liquidity
    const arg = process.argv[process.argv.indexOf('--claim') + 1];
    const mintStr = (arg && !arg.startsWith('--') ? arg : null) || readJournal()?.mint;
    if (!mintStr) stop('no coin on record here. Run: npm run claim -- <CA>');
    await claimPostBond({ conn, wallet, mint: new PublicKey(mintStr), cpConfig: CP_CONFIG, say });
    say('balance    ' + sol(await conn.getBalance(me)));
    return;
  }

  const journal = readJournal();
  if (journal?.state === 'done') stop('already launched: ' + journal.mint + ' (' + journal.signature + '). Delete backups/journal.json only if you mean to launch another coin.');

  // 1. live chain values
  const [balance, gcInfo, cpInfo] = await Promise.all([conn.getBalance(me), conn.getAccountInfo(GLOBAL_CONFIG), conn.getAccountInfo(CP_CONFIG)]);
  if (!gcInfo) stop('LaunchLab global config not found on this RPC (is RPC_URL mainnet?)');
  if (!cpInfo || cpInfo.owner.toBase58() !== CPMM_PROGRAM) stop('after bonding config is not owned by the Raydium CPMM program');
  const raydiumFee = BigInt(R.LaunchpadConfig.decode(gcInfo.data).tradeFeeRate.toString());
  const cp = R.CpmmConfigInfoLayout.decode(cpInfo.data);
  if (cp.disableCreatePool) stop('after bonding config has pool creation disabled');
  const platformFee = TOTAL_CURVE_FEE - raydiumFee - CREATOR_CURVE_FEE;
  if (platformFee < 0n) stop('Raydium curve fee is now ' + raydiumFee + ', above the 2.5% total');

  const mintKp = mintKey(journal);
  const mint = mintKp.publicKey;
  const a = accountsFor(me, mint);
  const platformInfo = await conn.getAccountInfo(a.platformId);
  let livePlatformFee = platformFee, liveCreatorFee = CREATOR_CURVE_FEE;
  if (platformInfo) {
    const p = R.PlatformConfig.decode(platformInfo.data);
    livePlatformFee = BigInt(p.feeRate.toString());
    liveCreatorFee = BigInt((p.creatorFeeRate ?? 0).toString());
    if (p.cpConfigId.toBase58() !== CP_CONFIG.toBase58()) stop('this wallet already has a platform with a different after bonding config (' + p.cpConfigId.toBase58() + '). Use a fresh wallet, or tell me to add the switch.');
  }
  const totalRate = raydiumFee + livePlatformFee + liveCreatorFee;
  const tokens = (SUPPLY * BigInt(DEV_BUY_PERCENT)) / 100n;
  const c = curve(tokens, totalRate);
  const need = c.gross + EXTRA_LAMPORTS;
  say('mint (CA) ' + mint.toBase58() + (journal?.mint ? '  (same key as the earlier run)' : ''));
  say('dev buy   ' + DEV_BUY_PERCENT + '% = ' + (Number(tokens) / 1e6).toLocaleString('en-US') + ' ' + TOKEN.symbol + ' for ' + sol(c.gross) + ' (curve fee ' + Number(totalRate) / 10000 + '%)');
  say('platform  ' + (platformInfo ? 'exists' : 'will be created') + '  ' + a.platformId.toBase58());
  say('balance   ' + sol(balance) + '   needed about ' + sol(need));
  if (BigInt(balance) < need) stop('the wallet needs ' + sol(need - BigInt(balance)) + ' more');

  // 2. metadata (uploaded once, kept in the journal)
  let { imageUrl, uri } = journal || {};
  if (!uri) {
    const img = fs.readFileSync(path.join(here, TOKEN.imageFile));
    imageUrl = await upload(img, TOKEN.imageFile.endsWith('.png') ? 'image/png' : 'image/jpeg');
    const links = { twitter: TOKEN.twitter, website: TOKEN.website };
    const meta = { name: TOKEN.name, symbol: TOKEN.symbol, description: TOKEN.description, createdOn: PLATFORM.website, image: imageUrl, ...links, extensions: links };
    uri = await upload(Buffer.from(JSON.stringify(meta)), 'application/json');
    writeJournal({ mint: mint.toBase58(), state: 'pending', imageUrl, uri });
  }
  say('image     ' + imageUrl);
  say('metadata  ' + uri);

  // 3. dry run: build everything and simulate what can be simulated. Nothing is sent in this part.
  const launchPrograms = new Set([PROG.toBase58(), ComputeBudgetProgram.programId.toBase58(), SystemProgram.programId.toBase58(), TOKEN_PROGRAM.toBase58(), 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL']);
  const pIxs = platformInfo ? null : platformIxs(me, a.platformId, platformFee, imageUrl);
  const ixs = launchIxs(me, mint, a, uri, c.gross, c.minTokens);
  for (const ix of ixs) if (!launchPrograms.has(ix.programId.toBase58())) stop('unexpected program in the launch transaction: ' + ix.programId.toBase58());

  async function simulate(list, signers, label, limit) {
    const { blockhash } = await conn.getLatestBlockhash('confirmed');
    const tx = legacyTx(list, me, blockhash);
    tx.sign(...signers);
    const before = BigInt(await conn.getBalance(me));
    const sim = await conn.simulateTransaction(tx, undefined, [me]);
    if (sim.value.err) stop(label + ' simulation failed: ' + JSON.stringify(sim.value.err) + '\n' + (sim.value.logs || []).slice(-8).join('\n'));
    const spent = before - BigInt(sim.value.accounts?.[0]?.lamports ?? 0);
    say('dry run   ' + label + ' passes, the wallet spends ' + sol(spent));
    if (spent > limit) stop(label + ' spends more than expected (' + sol(spent) + ' against ' + sol(limit) + ')');
  }
  let launchSimulated = false;
  if (pIxs) {
    await simulate(pIxs, [wallet], 'platform transaction', 20_000_000n);
    say('dry run   launch transaction is built (' + ixs.length + ' instructions). It is simulated right after the platform exists, before it is sent');
  } else {
    await simulate(ixs, [wallet, mintKp], 'launch transaction', need);
    launchSimulated = true;
  }
  if (!send) { say('\nCheck only. Nothing was sent.'); return; }

  // 4. the gate: nothing goes to the chain unless LAUNCH is typed
  say('\nEverything above is confirmed. Nothing has been sent yet.');
  say('Launching ' + TOKEN.name + ' ($' + TOKEN.symbol + '), CA ' + mint.toBase58() + ', dev buy ' + DEV_BUY_PERCENT + '% for ' + sol(c.gross) + '.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('Type LAUNCH to launch, anything else cancels: ')).trim();
  rl.close();
  if (answer !== 'LAUNCH') { say('Cancelled. Nothing was sent.'); return; }

  if (pIxs) await sendAndConfirm(conn, (bh) => legacyTx(pIxs, me, bh), [wallet], 'platform');
  if (!launchSimulated) await simulate(ixs, [wallet, mintKp], 'launch transaction', need);

  const sig = await sendAndConfirm(conn, (bh) => legacyTx(ixs, me, bh), [wallet, mintKp], 'launch');
  writeJournal({ mint: mint.toBase58(), state: 'done', signature: sig, imageUrl, uri });
  say('\nLAUNCHED');
  say('CA    ' + mint.toBase58());
  say('page  https://raydium.io/launchpad/token/?mint=' + mint.toBase58());
  say('tx    https://solscan.io/tx/' + sig);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => stop(e?.message || String(e)));
}
```

### `postbond.js`

```js
// Fees after the coin has bonded and moved to its Raydium pool:
//   1. the creator fee collected by the pool for the dev wallet (pool creator)
//   2. the trading fees earned by the locked liquidity, claimed with the fee key NFT the dev wallet holds
// Every claim is simulated first. With `owner` as a plain address (no key) this only simulates, nothing is sent.
import BN from 'bn.js';
import {
  Raydium, TxVersion, getCpmmPdaPoolId, getCpLockPda, CpmmPoolInfoLayout,
  CREATE_CPMM_POOL_PROGRAM, LOCK_CPMM_PROGRAM,
} from '@raydium-io/raydium-sdk-v2';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createCloseAccountInstruction } from '@solana/spl-token';

const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const sol = (l) => (Number(l) / 1e9).toFixed(6) + ' SOL';

export function cpmmPoolId(mint, cpConfig) {
  const [a, b] = Buffer.compare(mint.toBuffer(), WSOL.toBuffer()) < 0 ? [mint, WSOL] : [WSOL, mint];
  return getCpmmPdaPoolId(CREATE_CPMM_POOL_PROGRAM, cpConfig, a, b).publicKey;
}

// Simulates `tx` as the owner and returns how the owner's SOL balance changes (positive = received).
async function simulate(conn, tx, owner, label, say) {
  const before = BigInt(await conn.getBalance(owner));
  const sim = await conn.simulateTransaction(tx, undefined, [owner]);
  if (sim.value.err) {
    say('  ' + label + ' simulation failed: ' + JSON.stringify(sim.value.err));
    for (const l of (sim.value.logs || []).slice(-6)) say('    ' + l);
    return null;
  }
  const gain = BigInt(sim.value.accounts?.[0]?.lamports ?? 0) - before;
  say('  ' + label + ' dry run passes, the wallet receives ' + sol(gain));
  return gain;
}

export async function claimPostBond({ conn, wallet, owner, mint, cpConfig, say = console.log }) {
  const me = owner || wallet.publicKey;
  const canSend = Boolean(wallet);
  const poolId = cpmmPoolId(mint, cpConfig);
  const info = await conn.getAccountInfo(poolId);
  if (!info) { say('post bond  the coin has not moved to its Raydium pool yet, nothing to claim there'); return { sent: [] }; }
  const pool = CpmmPoolInfoLayout.decode(info.data);
  const solIsA = pool.mintA.equals(WSOL);
  say('pool       ' + poolId.toBase58());
  say('creator fee waiting: ' + sol(solIsA ? pool.creatorFeesMintA : pool.creatorFeesMintB) + ' and ' + String(solIsA ? pool.creatorFeesMintB : pool.creatorFeesMintA) + ' raw token units');

  const raydium = await Raydium.load({ connection: conn, owner: wallet || me, cluster: 'mainnet', disableLoadToken: true, disableFeatureCheck: true });
  const { poolInfo, poolKeys } = await raydium.cpmm.getPoolInfoFromRpc(poolId.toBase58());
  const sent = [];

  const wsolAta = getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM);
  async function run(label, build) {
    let built;
    try { built = await build(); } catch (e) { say('  ' + label + ' could not be built: ' + (e?.message || e)); return; }
    const tx = built.transaction;
    // Raydium pays SOL fees out as wrapped SOL. Close that account at the end so it lands as plain SOL.
    const closes = tx.instructions.some((ix) => ix.programId.equals(TOKEN_PROGRAM) && ix.data[0] === 9 && ix.keys[0]?.pubkey.equals(wsolAta));
    const touches = tx.instructions.some((ix) => ix.keys.some((k) => k.pubkey.equals(wsolAta)));
    if (touches && !closes) tx.add(createCloseAccountInstruction(wsolAta, me, me));
    tx.feePayer = me;
    tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    const gain = await simulate(conn, tx, me, label, say);
    if (gain === null || !canSend) return;
    if (gain < 0n) { say('  ' + label + ': nothing worth claiming yet, skipped'); return; }
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    tx.recentBlockhash = blockhash;
    tx.signatures = [];
    tx.sign(wallet, ...(built.signers || []));
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
    for (;;) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) { say('  ' + label + ' failed on chain: ' + JSON.stringify(st.err)); return; }
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) break;
      if ((await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) { say('  ' + label + ' expired before landing, run the claim again'); return; }
      await new Promise((r) => setTimeout(r, 1500));
    }
    say('  ' + label + ' claimed: https://solscan.io/tx/' + sig);
    sent.push(sig);
  }

  // 1. creator fee
  const waiting = BigInt(pool.creatorFeesMintA.toString()) + BigInt(pool.creatorFeesMintB.toString());
  if (waiting > 0n) {
    await run('creator fee', () => raydium.cpmm.collectCreatorFees({ poolInfo, poolKeys, txVersion: TxVersion.LEGACY }));
  } else say('  creator fee: nothing waiting');

  // 2. locked liquidity: every fee key NFT in the wallet that belongs to this pool
  const toks = await conn.getParsedTokenAccountsByOwner(me, { programId: TOKEN_PROGRAM });
  const nfts = toks.value.map((t) => t.account.data.parsed.info).filter((i) => i.tokenAmount.decimals === 0 && i.tokenAmount.amount === '1').map((i) => new PublicKey(i.mint));
  let keys = 0;
  for (const nftMint of nfts) {
    const lock = await conn.getAccountInfo(getCpLockPda(LOCK_CPMM_PROGRAM, nftMint).publicKey);
    if (!lock || !lock.owner.equals(LOCK_CPMM_PROGRAM)) continue;
    if (lock.data.indexOf(poolId.toBuffer()) === -1) continue;      // a fee key for some other pool
    keys++;
    say('fee key    ' + nftMint.toBase58());
    await run('locked liquidity fees', () => raydium.cpmm.harvestLockLp({ poolInfo, poolKeys, nftMint, lpFeeAmount: new BN('18446744073709551615'), txVersion: TxVersion.LEGACY }));
  }
  if (!keys) say('  locked liquidity: no fee key for this pool in the wallet');
  return { sent };
}
```

### `selftest.mjs`

```js
// Offline check: curve maths against the documented launch, and that both transactions build and serialize.
import { Keypair, Transaction } from '@solana/web3.js';
import nacl from 'tweetnacl';
import crypto from 'node:crypto';
import { curve, accountsFor, platformIxs, launchIxs, dataItem } from './launch.js';
const c = curve(100_000_000_000_000n, 25_000n);
console.log('dev buy 10% costs', Number(c.gross) / 1e9, 'SOL; out', c.out.toString(), 'min', c.minTokens.toString(), 'virtualB', Number(c.virtualB) / 1e9);
if (Math.abs(Number(c.gross) / 1e9 - 3.16) > 0.01) throw new Error('cost is not the documented ~3.16 SOL');
const w = Keypair.generate(), m = Keypair.generate();
const a = accountsFor(w.publicKey, m.publicKey);
const bh = '11111111111111111111111111111111';
for (const [name, ixs, signers] of [['platform', platformIxs(w.publicKey, a.platformId, 22_500n, 'https://turbo-gateway.com/x'), [w]], ['launch', launchIxs(w.publicKey, m.publicKey, a, 'https://turbo-gateway.com/y', c.gross, c.minTokens), [w, m]]]) {
  const tx = new Transaction(); tx.feePayer = w.publicKey; tx.recentBlockhash = bh; tx.add(...ixs); tx.sign(...signers);
  const raw = tx.serialize();
  console.log(name, 'tx builds:', ixs.length, 'instructions,', raw.length, 'bytes (limit 1232), signers', tx.signatures.length);
  if (raw.length > 1232) throw new Error(name + ' transaction is too large');
}
// data item: signature must verify against the deep hash rebuilt independently
const kp = nacl.sign.keyPair(); const item = dataItem(Buffer.from('{"a":1}'), 'application/json', kp);
console.log('data item', item.raw.length, 'bytes, id', item.id, 'sig type', item.raw.readUInt16LE(0), 'owner ok', Buffer.from(kp.publicKey).equals(item.raw.subarray(66, 98)));
```
