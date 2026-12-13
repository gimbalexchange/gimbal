// Launches Gimbal's own token on Raydium LaunchLab from the private launch page, with the first buy
// inside the launch transaction. Same instructions and numbers as the local tool in launch/ (and the
// Merkle launch page this is ported from):
//   prepare()  the dry run. Reads the chain, works out the exact cost, hosts the image and details,
//              builds and simulates. Sends nothing.
//   launch()   the same dry run again, then sends.
// The fee wallet is the creator and the LaunchLab platform admin, so every fee the token earns is its to claim.
// The mint key is saved insert only before it is ever used, and every later run uses that same key.
import BN from 'bn.js';
import * as R from '@raydium-io/raydium-sdk-v2';
import { Keypair, PublicKey, Transaction, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction, createCloseAccountInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { config } from '../config.js';
import { withRpc } from '../rpc.js';
import { sendSigned } from '../send.js';
import { upload } from '../upload.js';
import { COIN, PLATFORM } from './coin.js';

const PROG = R.LAUNCHPAD_PROGRAM;
const WSOL = NATIVE_MINT;
export const GLOBAL_CONFIG = new PublicKey('6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX');   // SOL quote, constant product curve
export const CP_CONFIG = new PublicKey('2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB');       // after bonding (CPMM) config
const CPMM_PROGRAM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const DECIMALS = 6;
const SUPPLY = 1_000_000_000_000_000n;      // 1,000,000,000 tokens
const TOTAL_SELL = 793_100_000_000_000n;    // sold on the curve
const RAISE_LAMPORTS = 85_000_000_000n;     // bonds at 85 SOL
const FEE_DENOM = 1_000_000n;
const TOTAL_CURVE_FEE = 25_000n;            // 2.5% in total on the curve
const CREATOR_CURVE_FEE = 0n;
const SLIPPAGE_BPS = 50n;
const EXTRA_LAMPORTS = 50_000_000n;         // rents, Metaplex fee, network fees, margin (0.05 SOL)
export const PLATFORM_LAMPORTS = 6_000_000n; // creating the LaunchLab platform, the first time only
const DRY_RUN_PROGRAMS = new Set([PROG.toBase58(), ComputeBudgetProgram.programId.toBase58(), SystemProgram.programId.toBase58(), TOKEN_PROGRAM_ID.toBase58(), 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL']);
const bn = (v) => new BN(String(v));
const ceilDiv = (a, b) => (a + b - 1n) / b;
export const sol = (l) => `${(Number(l) / 1e9).toFixed(6)} SOL`;
const ATA = (owner, mint) => getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM_ID);

// Curve maths, the same integer steps as the program: the SOL a buy of `tokens` costs at `totalRate`.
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
  return { gross, out, minTokens: (out * (10_000n - SLIPPAGE_BPS)) / 10_000n };
}

export const devBuyTokens = () => (SUPPLY * BigInt(COIN.devBuyPercent)) / 100n;

// What the fee wallet needs to launch: the first buy at the 2.5% curve fee, rents and fees, and the platform.
export function launchNeed({ platformExists = false } = {}) {
  return curve(devBuyTokens(), TOTAL_CURVE_FEE).gross + EXTRA_LAMPORTS + (platformExists ? 0n : PLATFORM_LAMPORTS);
}

// ---------------------------------------------------------------- image and details
export function tokenMeta(imageUrl) {
  const links = { website: COIN.siteUrl, twitter: COIN.xUrl };
  return { name: COIN.name, symbol: COIN.symbol, description: COIN.description, createdOn: COIN.siteUrl, image: imageUrl, ...links, extensions: links };
}

// Arweave through ArDrive Turbo on mainnet. Elsewhere (a local or test cluster) the app serves the
// image and details itself at /token.png and /token.json under `selfBase`.
async function hostMeta({ image, selfBase, say }) {
  if (config.cluster !== 'mainnet-beta') {
    say(`hosting   ${config.cluster}: image and details are served at ${selfBase}`);
    return { imageUrl: `${selfBase}/token.png`, uri: `${selfBase}/token.json` };
  }
  const imageUrl = await upload(image.bytes, image.type);
  const uri = await upload(Buffer.from(JSON.stringify(tokenMeta(imageUrl))), 'application/json');
  say('hosting   image and details stored on Arweave');
  return { imageUrl, uri };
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

function platformIxs(admin, platformId, platformFee, imageUrl) {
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

function launchIxs(creator, mint, a, uri, devBuyLamports, minTokens) {
  const init = R.initializeV2(
    PROG, creator, creator, GLOBAL_CONFIG, a.platformId, a.auth, a.pool, mint, WSOL, a.vaultA, a.vaultB, a.metadata, TOKEN_PROGRAM_ID,
    DECIMALS, COIN.name, COIN.symbol, uri,
    { type: 'ConstantCurve', totalSellA: bn(TOTAL_SELL), migrateType: 'cpmm', supply: bn(SUPPLY), totalFundRaisingB: bn(RAISE_LAMPORTS) },
    bn(0), bn(0), bn(0), 0,
  );
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    init,
    createAssociatedTokenAccountIdempotentInstruction(creator, a.creatorAtaA, creator, mint, TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(creator, a.creatorWsol, creator, WSOL, TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: creator, toPubkey: a.creatorWsol, lamports: devBuyLamports }),
    createSyncNativeInstruction(a.creatorWsol),
    R.buyExactInInstruction(
      PROG, creator, a.auth, GLOBAL_CONFIG, a.platformId, a.pool, a.creatorAtaA, a.creatorWsol, a.vaultA, a.vaultB, mint, WSOL,
      TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, a.platformFeeVault, a.creatorFeeVault, bn(devBuyLamports), bn(minTokens), bn(0),
    ),
    createCloseAccountInstruction(a.creatorWsol, creator, creator),
  ];
}

// Simulates as the wallet (signed by `signers`) and returns what the wallet would spend.
async function simulate(ixs, signers, label, limit, say) {
  const me = signers[0].publicKey;
  const { blockhash } = await withRpc((c) => c.getLatestBlockhash(config.commitment), { label: 'blockhash' });
  const tx = new Transaction().add(...ixs);
  tx.feePayer = me; tx.recentBlockhash = blockhash;
  tx.sign(...signers);
  const before = BigInt(await withRpc((c) => c.getBalance(me, config.commitment), { label: 'balance' }));
  const sim = await withRpc((c) => c.simulateTransaction(tx, undefined, [me]), { label: `simulate ${label}` });
  if (sim.value.err) throw new Error(`${label} dry run failed: ${JSON.stringify(sim.value.err)} ${(sim.value.logs || []).slice(-6).join(' | ')}`);
  const spent = before - BigInt(sim.value.accounts?.[0]?.lamports ?? 0);
  say(`dry run   ${label} passes, the wallet spends ${sol(spent)}`);
  if (spent > limit) throw new Error(`${label} spends more than expected (${sol(spent)} against ${sol(limit)})`);
}

// The dry run. Nothing is sent. `image` is { bytes, type } and is only needed the first time.
export async function prepare({ wallet, store, say, image = null, selfBase }) {
  const me = wallet.publicKey;
  let L = (await store.getState()).launch || null;
  if (L?.status === 'done') throw new Error(`this token is already launched: ${L.mint}. Start a new launch to make another.`);

  // 1. live chain values
  const [balance, gcInfo, cpInfo] = await withRpc((c) => Promise.all([c.getBalance(me), c.getAccountInfo(GLOBAL_CONFIG), c.getAccountInfo(CP_CONFIG)]), { label: 'launch reads' });
  if (!gcInfo) throw new Error('LaunchLab global config not found on this network');
  if (!cpInfo || cpInfo.owner.toBase58() !== CPMM_PROGRAM) throw new Error('after bonding config is not owned by the Raydium CPMM program');
  const raydiumFee = BigInt(R.LaunchpadConfig.decode(gcInfo.data).tradeFeeRate.toString());
  if (R.CpmmConfigInfoLayout.decode(cpInfo.data).disableCreatePool) throw new Error('after bonding config has pool creation disabled');
  const platformFee = TOTAL_CURVE_FEE - raydiumFee - CREATOR_CURVE_FEE;
  if (platformFee < 0n) throw new Error(`Raydium curve fee is now ${raydiumFee}, above the 2.5% total`);

  // 2. the mint key: made once, saved before use, reused on every later run
  let mintKp;
  if (L?.mint) {
    mintKp = await store.getMintKey(L.mint);
    if (!mintKp) throw new Error(`the saved mint key for ${L.mint} is missing`);
  } else {
    mintKp = Keypair.generate();
    await store.saveMintKey(mintKp);
    L = { mint: mintKp.publicKey.toBase58(), status: 'pending', at: new Date().toISOString() };
    await store.setState({ launch: L });
  }
  const mint = mintKp.publicKey;
  const a = accountsFor(me, mint);
  const platformInfo = await withRpc((c) => c.getAccountInfo(a.platformId), { label: 'platform' });
  let livePlatformFee = platformFee, liveCreatorFee = CREATOR_CURVE_FEE;
  if (platformInfo) {
    const p = R.PlatformConfig.decode(platformInfo.data);
    livePlatformFee = BigInt(p.feeRate.toString());
    liveCreatorFee = BigInt((p.creatorFeeRate ?? 0).toString());
    if (p.cpConfigId.toBase58() !== CP_CONFIG.toBase58()) throw new Error(`this wallet already has a platform with a different after bonding config (${p.cpConfigId.toBase58()})`);
  }
  const totalRate = raydiumFee + livePlatformFee + liveCreatorFee;
  const tokens = devBuyTokens();
  const c = curve(tokens, totalRate);
  const need = c.gross + EXTRA_LAMPORTS + (platformInfo ? 0n : PLATFORM_LAMPORTS);
  say(`token     ${COIN.name} ($${COIN.symbol})`);
  say(`mint (CA) ${mint.toBase58()}`);
  say(`first buy ${COIN.devBuyPercent}% = ${(Number(tokens) / 1e6).toLocaleString('en-US')} ${COIN.symbol} for ${sol(c.gross)} (curve fee ${Number(totalRate) / 10000}%)`);
  say(`platform  ${platformInfo ? 'exists' : 'will be created'}  ${a.platformId.toBase58()}`);
  say(`balance   fee wallet has ${sol(balance)}, launch needs ${sol(need)}`);
  if (BigInt(balance) < need) throw new Error(`the fee wallet ${me.toBase58()} needs ${sol(need - BigInt(balance))} more`);

  // 3. image and details (hosted once, then kept)
  if (!L.uri) {
    if (!image) throw new Error('pick the token image first');
    const h = await hostMeta({ image, selfBase, say });
    L = { ...L, imageUrl: h.imageUrl, uri: h.uri };
    await store.setState({ launch: L });
  }
  say(`image     ${L.imageUrl}`);
  say(`details   ${L.uri}`);

  // 4. build everything and simulate what can be simulated
  const pIxs = platformInfo ? null : platformIxs(me, a.platformId, platformFee, L.imageUrl);
  const ixs = launchIxs(me, mint, a, L.uri, c.gross, c.minTokens);
  for (const ix of ixs) if (!DRY_RUN_PROGRAMS.has(ix.programId.toBase58())) throw new Error(`unexpected program in the launch transaction: ${ix.programId.toBase58()}`);
  let launchSimulated = false;
  if (pIxs) {
    await simulate(pIxs, [wallet], 'platform transaction', 20_000_000n, say);
    say(`dry run   launch transaction is built (${ixs.length} instructions). It is simulated right after the platform exists, before it is sent`);
  } else {
    await simulate(ixs, [wallet, mintKp], 'launch transaction', need, say);
    launchSimulated = true;
  }
  return { mint, mintKp, ixs, pIxs, need, launchSimulated, launch: L };
}

// The real thing. Runs the dry run again first, then sends.
export async function launch({ wallet, store, say, selfBase }) {
  const p = await prepare({ wallet, store, say, selfBase });
  if (p.pIxs) say(`platform  created  ${await sendSigned(new Transaction().add(...p.pIxs), [wallet], 'platform')}`);
  if (!p.launchSimulated) await simulate(p.ixs, [wallet, p.mintKp], 'launch transaction', p.need, say);
  const signature = await sendSigned(new Transaction().add(...p.ixs), [wallet, p.mintKp], 'launch');
  const done = { ...p.launch, status: 'done', signature, launchedAt: new Date().toISOString() };
  await store.setState({ launch: done });
  say(`LAUNCHED  ${p.mint.toBase58()}`);
  say(`page      https://raydium.io/launchpad/token/?mint=${p.mint.toBase58()}`);
  say(`tx        ${signature}`);
  return done;
}
