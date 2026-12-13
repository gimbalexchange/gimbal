// Launches the coin on Raydium LaunchLab with the dev buy inside the launch transaction.
// Ported from the owner's working shortflare launch.js. Same method, same instruction builders:
//   prepare()  the dry run. Reads the chain, works out the exact cost, hosts the image, builds and simulates. Sends nothing.
//   launch()   the same dry run again, then sends.
// The mint key is saved insert only (storage.backupKey) before it is ever used, and every later run uses that same key.
// The Raydium SDK is loaded lazily so the app starts without it; only dry run and launch need it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import BN from 'bn.js';
import { Keypair, PublicKey, Transaction, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction, createCloseAccountInstruction,
} from '@solana/spl-token';
import { COIN } from './coin.js';
import { sendLegacy, sol } from './sol.js';

const TOKEN = { name: COIN.name, symbol: COIN.symbol, description: COIN.description, imageFile: COIN.imageFile };
const DEV_BUY_PERCENT = COIN.devBuyPercent;
export const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
export const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const CP_CONFIG = new PublicKey('2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB');   // after bonding (CPMM) config, same as shortflare
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');
let R = null;
export function setRaydium(mod) { R = mod; }   // tests inject a stand in
export async function loadRaydium() { if (!R) R = await import('@raydium-io/raydium-sdk-v2'); return R; }
let PROG;
const GLOBAL_CONFIG = new PublicKey('6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX');   // SOL quote, constant product curve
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
const bn = (v) => new BN(String(v));
const ceilDiv = (a, b) => (a + b - 1n) / b;
const ATA = (owner, mint) => getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM);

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

// ---------------------------------------------------------------- image and details hosting
// First choice: Arweave through ArDrive Turbo (free, permanent). If that does not work from here, the site hosts them itself.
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
// ed25519 through node:crypto (same signature bytes as tweetnacl), so no extra package is needed.
function edKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { publicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url'), privateKey };
}
export function dataItem(data, contentType, signer = edKeyPair()) {
  const owner = Buffer.from(signer.publicKey);
  const tags = [{ name: 'Content-Type', value: contentType }];
  const tagBytes = avroTags(tags);
  const msg = deepHash([Buffer.from('dataitem'), Buffer.from('1'), Buffer.from('2'), owner, Buffer.alloc(0), Buffer.alloc(0), tagBytes, data]);
  const sig = crypto.sign(null, msg, signer.privateKey);
  const raw = Buffer.concat([Buffer.from([2, 0]), sig, owner, Buffer.from([0]), Buffer.from([0]), u64le(tags.length), u64le(tagBytes.length), tagBytes, data]);
  const id = crypto.createHash('sha256').update(sig).digest('base64url');
  return { raw, id };
}
async function upload(data, contentType, fetch = globalThis.fetch) {
  if (data.length > 100_000) throw new Error('file is ' + data.length + ' bytes, the free upload takes up to about 100 KB');
  const item = dataItem(data, contentType);
  const res = await fetch('https://upload.ardrive.io/v1/tx', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: item.raw, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error('upload answered ' + res.status + ' ' + (await res.text()).slice(0, 120));
  const url = 'https://turbo-gateway.com/' + item.id;
  for (let i = 0; i < 10; i++) {
    const got = await fetch(url, { signal: AbortSignal.timeout(8_000) }).catch(() => null);
    if (got && got.ok) return url;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error('uploaded but ' + url + ' is not serving yet');
}
export const tokenImage = () => fs.readFileSync(path.join(PUBLIC, TOKEN.imageFile));
export function tokenMeta(imageUrl, siteUrl = COIN.siteUrl) {
  const links = {};
  if (COIN.xUrl) links.twitter = COIN.xUrl;
  if (siteUrl) links.website = siteUrl;
  return { name: TOKEN.name, symbol: TOKEN.symbol, description: TOKEN.description, ...(siteUrl ? { createdOn: siteUrl } : {}), image: imageUrl, ...links, extensions: links };
}
export async function hostMeta(say, bases, fetch = globalThis.fetch) {
  try {
    const imageUrl = await upload(tokenImage(), 'image/png', fetch);
    const uri = await upload(Buffer.from(JSON.stringify(tokenMeta(imageUrl, bases.filter(Boolean)[0]))), 'application/json', fetch);
    say('hosting   image and details stored on Arweave');
    return { imageUrl, uri };
  } catch (e) {
    say('hosting   Arweave did not work from here (' + (e?.message || e) + '), the site will host the image and details');
    for (const base of bases.filter(Boolean)) {
      const j = await fetch(base + '/token.json', { cache: 'no-store', signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const img = j?.symbol === TOKEN.symbol && j?.image ? await fetch(base + '/token.png', { cache: 'no-store', signal: AbortSignal.timeout(10_000) }).then((r) => r.ok && String(r.headers.get('content-type') || '').startsWith('image/')).catch(() => false) : false;
      if (img) { say('hosting   served from ' + base); return { imageUrl: base + '/token.png', uri: base + '/token.json' }; }
    }
    throw new Error('nowhere to host the image: Arweave failed and the site did not answer at ' + bases.filter(Boolean).join(' or '));
  }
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
export function platformIxs(admin, platformId, platformFee, imageUrl, siteUrl = '') {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    R.createPlatformConfig(
      PROG, admin, admin, admin, admin, platformId, CP_CONFIG, admin,
      { platformScale: bn(1_000_000), creatorScale: bn(0), burnScale: bn(0) },
      bn(platformFee), bn(CREATOR_CURVE_FEE),
      TOKEN.name, siteUrl, imageUrl, bn(0),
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

// Simulates as the wallet without signing and returns what the wallet would spend.
async function simulate(conn, ixs, me, label, limit, say) {
  const tx = new Transaction();
  tx.feePayer = me; tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash; tx.add(...ixs);
  const before = BigInt(await conn.getBalance(me));
  const sim = await conn.simulateTransaction(tx, undefined, [me]);
  if (sim.value.err) throw new Error(label + ' dry run failed: ' + JSON.stringify(sim.value.err) + ' ' + (sim.value.logs || []).slice(-6).join(' | '));
  const spent = before - BigInt(sim.value.accounts?.[0]?.lamports ?? 0);
  say('dry run   ' + label + ' passes, the wallet spends ' + sol(spent));
  if (spent > limit) throw new Error(label + ' spends more than expected (' + sol(spent) + ' against ' + sol(limit) + ')');
}

// The dry run. `wallet` needs only a publicKey here. Nothing is sent.
export async function prepare({ conn, wallet, store, say, bases = [], host = hostMeta, fetch = globalThis.fetch }) {
  const R = await loadRaydium(); PROG = R.LAUNCHPAD_PROGRAM;
  const me = wallet.publicKey;
  let L = (await store.getState()).launch || null;
  if (L?.status === 'done') throw new Error('this coin is already launched: ' + L.mint + '. Start a new launch to make another.');

  // 1. live chain values
  const [balance, gcInfo, cpInfo] = await Promise.all([conn.getBalance(me), conn.getAccountInfo(GLOBAL_CONFIG), conn.getAccountInfo(CP_CONFIG)]);
  if (!gcInfo) throw new Error('LaunchLab global config not found on this RPC (is RPC_URL mainnet?)');
  if (!cpInfo || cpInfo.owner.toBase58() !== CPMM_PROGRAM) throw new Error('after bonding config is not owned by the Raydium CPMM program');
  const raydiumFee = BigInt(R.LaunchpadConfig.decode(gcInfo.data).tradeFeeRate.toString());
  if (R.CpmmConfigInfoLayout.decode(cpInfo.data).disableCreatePool) throw new Error('after bonding config has pool creation disabled');
  const platformFee = TOTAL_CURVE_FEE - raydiumFee - CREATOR_CURVE_FEE;
  if (platformFee < 0n) throw new Error('Raydium curve fee is now ' + raydiumFee + ', above the 2.5% total');

  // 2. the mint key: made once, saved before use, reused on every later run
  let mintKp;
  if (L?.mint) {
    const k = await store.getKey('mint:' + L.mint);
    if (!k) throw new Error('the saved mint key for ' + L.mint + ' is missing');
    mintKp = Keypair.fromSecretKey(Uint8Array.from(k.secretKey));
    if (mintKp.publicKey.toBase58() !== L.mint) throw new Error('the saved mint key does not match ' + L.mint);
  } else {
    mintKp = Keypair.generate();
    await store.insertKey('mint:' + mintKp.publicKey.toBase58(), { address: mintKp.publicKey.toBase58(), secretKey: [...mintKp.secretKey] });
    L = { mint: mintKp.publicKey.toBase58(), status: 'pending', at: new Date() };
    await store.setState({ launch: L });
  }
  const mint = mintKp.publicKey;
  const a = accountsFor(me, mint);
  const platformInfo = await conn.getAccountInfo(a.platformId);
  let livePlatformFee = platformFee, liveCreatorFee = CREATOR_CURVE_FEE;
  if (platformInfo) {
    const p = R.PlatformConfig.decode(platformInfo.data);
    livePlatformFee = BigInt(p.feeRate.toString());
    liveCreatorFee = BigInt((p.creatorFeeRate ?? 0).toString());
    if (p.cpConfigId.toBase58() !== CP_CONFIG.toBase58()) throw new Error('this wallet already has a platform with a different after bonding config (' + p.cpConfigId.toBase58() + '). Use a fresh wallet.');
  }
  const totalRate = raydiumFee + livePlatformFee + liveCreatorFee;
  const tokens = (SUPPLY * BigInt(DEV_BUY_PERCENT)) / 100n;
  const c = curve(tokens, totalRate);
  const need = c.gross + EXTRA_LAMPORTS + (platformInfo ? 0n : 6_000_000n);
  say('coin      ' + TOKEN.name + ' ($' + TOKEN.symbol + ')');
  say('mint (CA) ' + mint.toBase58());
  say('dev buy   ' + DEV_BUY_PERCENT + '% = ' + (Number(tokens) / 1e6).toLocaleString('en-US') + ' ' + TOKEN.symbol + ' for ' + sol(c.gross) + ' (curve fee ' + Number(totalRate) / 10000 + '%)');
  say('platform  ' + (platformInfo ? 'exists' : 'will be created') + '  ' + a.platformId.toBase58());
  say('balance   wallet has ' + sol(balance) + ', launch needs ' + sol(need));
  if (BigInt(balance) < need) throw new Error('the wallet needs ' + sol(need - BigInt(balance)) + ' more');

  // 3. image and details (hosted once, then kept)
  if (!L.uri) {
    const h = await host(say, bases, fetch);
    L = { ...L, imageUrl: h.imageUrl, uri: h.uri };
    await store.setState({ launch: L });
  }
  say('image     ' + L.imageUrl);
  say('details   ' + L.uri);

  // 4. build everything and simulate what can be simulated
  const ok = new Set([PROG.toBase58(), ComputeBudgetProgram.programId.toBase58(), SystemProgram.programId.toBase58(), TOKEN_PROGRAM.toBase58(), 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL']);
  const pIxs = platformInfo ? null : platformIxs(me, a.platformId, platformFee, L.imageUrl, bases.filter(Boolean)[0] || '');
  const ixs = launchIxs(me, mint, a, L.uri, c.gross, c.minTokens);
  for (const ix of ixs) if (!ok.has(ix.programId.toBase58())) throw new Error('unexpected program in the launch transaction: ' + ix.programId.toBase58());
  let launchSimulated = false;
  if (pIxs) {
    await simulate(conn, pIxs, me, 'platform transaction', 20_000_000n, say);
    say('dry run   launch transaction is built (' + ixs.length + ' instructions). It is simulated right after the platform exists, before it is sent');
  } else {
    await simulate(conn, ixs, me, 'launch transaction', need, say);
    launchSimulated = true;
  }
  return { mint, mintKp, a, ixs, pIxs, need, cost: c.gross, launchSimulated, launch: L };
}

// The real thing. Runs the dry run again first, then sends.
export async function launch({ conn, wallet, store, say, bases, host, fetch }) {
  const p = await prepare({ conn, wallet, store, say, bases, host, fetch });
  const me = wallet.publicKey;
  if (p.pIxs) { const sig = await sendLegacy(conn, p.pIxs, wallet, 'platform'); say('platform  created  ' + sig); }
  if (!p.launchSimulated) await simulate(conn, p.ixs, me, 'launch transaction', p.need, say);
  const signature = await sendLegacy(conn, p.ixs, [wallet, p.mintKp], 'launch');
  const done = { ...p.launch, status: 'done', signature, launchedAt: new Date() };
  await store.setState({ launch: done });
  say('LAUNCHED  ' + p.mint.toBase58());
  say('page      https://raydium.io/launchpad/token/?mint=' + p.mint.toBase58());
  say('tx        https://solscan.io/tx/' + signature);
  return done;
}
