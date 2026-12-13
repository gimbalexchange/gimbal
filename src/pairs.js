// Custom pairs: the quote tokens coins can launch against besides SOL.
// The list lives on chain (one PairConfig account per quote). This module reads it, adds token
// names, icons and USD prices from Jupiter, and lets the config admin add pairs. A new pair gets
// the same curve as a SOL coin, priced in the quote: 30 SOL of virtual depth and graduation at the
// SOL settle target, both converted at the current prices.
import { PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getMint, getExtensionTypes, ExtensionType, getTransferHook } from '@solana/spl-token';
import anchor from '@coral-xyz/anchor';
import { config } from './config.js';
import { withRpc } from './rpc.js';
import { sendSigned } from './send.js';
import { log } from './log.js';
import { runtime } from './bootstrap.js';
import { getProgram, pdas, plain } from './program.js';
import { solUsd, programConfig } from './market.js';

const { BN } = anchor;
const DAMM = new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG');
const ACCESS_REGISTRY_SEED = 'token_badge';

// The starting list, like the big launchpads: stablecoins, majors, gold and tokenized stocks.
export const DEFAULT_PAIRS = [
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB', // USD1
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // WBTC
  'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', // cbBTC
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // WETH
  'AymATz4TCL9sWNEEV9Kvyz45CHVhDZ6kUgjTJPzLpU9P', // XAUt0 (gold)
  'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', // NVDAx
  'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', // TSLAx
  'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', // SPYx
  'Xsv9hRk1z5ystj9MhnA7Lq4vjSsLwzL2nxrwmwtD3re', // GLDx
];
// more tokenized stocks are looked up by symbol at boot
const DEFAULT_SYMBOLS = ['AAPLx', 'METAx', 'GOOGLx', 'AMZNx', 'MSFTx', 'COINx', 'MSTRx', 'QQQx', 'HOODx', 'CRCLx'];

const TTL_INFO = 6 * 3600_000;
const TTL_PRICE = 60_000;
const infoCache = new Map();
let priceCache = { at: 0, v: {} };
let listCache = { at: 0, v: null };

async function jup(path) {
  const r = await fetch(`https://lite-api.jup.ag${path}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`jupiter ${r.status} ${path.split('?')[0]}`);
  return r.json();
}

// name, symbol, icon, decimals for a mint
export async function tokenInfo(mint) {
  const hit = infoCache.get(mint);
  if (hit && Date.now() - hit.at < TTL_INFO) return hit.v;
  const rows = await jup(`/tokens/v2/search?query=${mint}`).catch(() => []);
  const t = rows.find((x) => x.id === mint);
  const v = t ? { mint, name: t.name, symbol: t.symbol, icon: t.icon || null, decimals: t.decimals } : null;
  if (v) infoCache.set(mint, { at: Date.now(), v });
  return v;
}

async function symbolMint(symbol) {
  const rows = await jup(`/tokens/v2/search?query=${encodeURIComponent(symbol)}`).catch(() => []);
  const t = rows.find((x) => x.symbol === symbol && x.isVerified !== false);
  return t?.id || null;
}

// USD price per whole token for each mint
export async function usdPrices(mints) {
  const want = [...new Set(mints)];
  const fresh = Date.now() - priceCache.at < TTL_PRICE;
  const missing = fresh ? want.filter((m) => !(m in priceCache.v)) : want;
  if (missing.length) {
    const v = fresh ? { ...priceCache.v } : {};
    for (let i = 0; i < missing.length; i += 50) {
      const j = await jup(`/price/v3?ids=${missing.slice(i, i + 50).join(',')}`).catch(() => ({}));
      for (const [k, x] of Object.entries(j)) if (Number(x?.usdPrice) > 0) v[k] = Number(x.usdPrice);
    }
    // Jupiter rate limits shared hosts; DexScreener's deepest pool covers what it missed
    const rest = missing.filter((m) => !(v[m] > 0));
    for (let i = 0; i < rest.length; i += 30) Object.assign(v, await dexPrices(rest.slice(i, i + 30)));
    priceCache = { at: fresh ? priceCache.at : Date.now(), v };
  }
  return Object.fromEntries(want.map((m) => [m, priceCache.v[m] ?? null]));
}

async function dexPrices(mints) {
  const out = {};
  try {
    const r = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mints.join(',')}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return out;
    const best = {};
    for (const p of await r.json()) {
      const m = p?.baseToken?.address;
      const liq = Number(p?.liquidity?.usd || 0);
      if (!mints.includes(m) || !(Number(p.priceUsd) > 0)) continue;
      if (!best[m] || liq > best[m].liq) best[m] = { liq, usd: Number(p.priceUsd) };
    }
    for (const [m, b] of Object.entries(best)) out[m] = b.usd;
  } catch { /* no price this time */ }
  return out;
}

// DAMM v2 takes classic tokens and plain Token-2022 mints on its own; other Token-2022 mints need
// a token badge, which settle passes along. Mints whose transfers take a fee or call a hook would
// break the pool's books, so they are not accepted.
export async function checkQuoteMint(mintStr) {
  const mint = new PublicKey(mintStr);
  const info = await withRpc((c) => c.getAccountInfo(mint), { label: 'quoteMint' });
  if (!info) throw new Error('mint not found');
  if (info.owner.equals(TOKEN_PROGRAM_ID)) return { program: TOKEN_PROGRAM_ID, badge: null, decimals: info.data[44] };
  if (!info.owner.equals(TOKEN_2022_PROGRAM_ID)) throw new Error('not a token mint');
  const m = await withRpc((c) => getMint(c, mint, config.commitment, TOKEN_2022_PROGRAM_ID), { label: 'quoteMint2022' });
  const ext = getExtensionTypes(m.tlvData);
  if (ext.includes(ExtensionType.TransferFeeConfig)) throw new Error('mints with a transfer fee are not supported');
  const hook = getTransferHook(m);
  if (hook && !hook.programId.equals(PublicKey.default)) throw new Error('mints with a transfer hook are not supported');
  const plainOk = ext.every((e) => [ExtensionType.MetadataPointer, ExtensionType.TokenMetadata, ExtensionType.TransferHook].includes(e));
  const badge = plainOk ? null : await tokenBadge(mint);
  if (!plainOk && !badge) throw new Error('this token cannot graduate to Meteora yet');
  return { program: TOKEN_2022_PROGRAM_ID, badge, decimals: m.decimals };
}

// the DAMM v2 token badge for a mint, if Meteora issued one
export async function tokenBadge(mint) {
  const pda = PublicKey.findProgramAddressSync([Buffer.from(ACCESS_REGISTRY_SEED), new PublicKey(mint).toBuffer()], DAMM)[0];
  const info = await withRpc((c) => c.getAccountInfo(pda), { label: 'badge' });
  return info ? pda : null;
}

const pairPda = (mint) => PublicKey.findProgramAddressSync([Buffer.from('pair'), new PublicKey(mint).toBuffer()], runtime.programId)[0];

// Every pair on chain with its token info and USD price. Disabled pairs are left out unless asked.
export async function listPairs({ all = false } = {}) {
  if (!listCache.v || Date.now() - listCache.at > 30_000) {
    const program = getProgram(runtime.programId);
    const rows = await withRpc(() => program.account.pairConfig.all(), { label: 'pairs' }).catch(() => []);
    listCache = { at: Date.now(), v: rows.map(({ publicKey, account }) => ({ address: publicKey.toBase58(), ...plain(account) })) };
  }
  const pairs = listCache.v.filter((p) => all || p.enabled);
  const [prices, infos] = await Promise.all([
    usdPrices(pairs.map((p) => p.quoteMint)),
    Promise.all(pairs.map((p) => tokenInfo(p.quoteMint))),
  ]);
  const rank = (m) => { const i = DEFAULT_PAIRS.indexOf(m); return i < 0 ? 100 : i; };
  return pairs.map((p, i) => ({
    ...p,
    symbol: infos[i]?.symbol || p.quoteMint.slice(0, 4),
    name: infos[i]?.name || '',
    icon: infos[i]?.icon || null,
    usd: prices[p.quoteMint],
  })).sort((a, b) => rank(a.quoteMint) - rank(b.quoteMint) || a.symbol.localeCompare(b.symbol));
}

export async function pairFor(quoteMint) {
  if (!quoteMint || quoteMint === PublicKey.default.toBase58()) return null;
  return (await listPairs({ all: true })).find((p) => p.quoteMint === quoteMint) || null;
}

// The SOL curve's numbers converted into the quote at today's prices.
export async function pairParams(mint, decimals) {
  const WSOL = 'So11111111111111111111111111111111111111112';
  const cfg = await programConfig();
  let prices = await usdPrices([mint, WSOL]);
  if (!prices[mint] || !prices[WSOL]) {
    // one fresh try straight from Jupiter, skipping the cache
    const j = await jup(`/price/v3?ids=${mint},${WSOL}`).catch((e) => { log.warn(`pair price: ${e.message}`); return {}; });
    prices = { [mint]: Number(j?.[mint]?.usdPrice) || prices[mint], [WSOL]: Number(j?.[WSOL]?.usdPrice) || prices[WSOL] };
  }
  const sUsd = prices[WSOL] || (await solUsd());
  const qUsd = prices[mint];
  if (!sUsd || !qUsd) throw new Error(`no price for this token right now (sol ${sUsd}, token ${qUsd})`);
  const toQuote = (lamports) => BigInt(Math.max(1, Math.round((Number(lamports) / 1e9) * sUsd / qUsd * 10 ** decimals)));
  return {
    initialVirtualQuote: toQuote(cfg.initialVirtualSol),
    settleTarget: toQuote(cfg.settleTargetLamports),
    burnMin: toQuote(cfg.burnMinLamports),
  };
}

function adminWallet() {
  return runtime.wallets?.deployer || null;
}

// Adds a quote token to the pair list. Needs the config admin key on this server.
export async function addPair(mintStr) {
  const admin = adminWallet();
  const program = getProgram(runtime.programId);
  const cfg = await programConfig();
  if (!admin || cfg.admin !== admin.publicKey.toBase58()) throw new Error('this server does not hold the admin key');
  const mint = new PublicKey(mintStr);
  const pair = pairPda(mint);
  if (await withRpc((c) => c.getAccountInfo(pair), { label: 'pair' })) throw new Error('pair already exists');
  const q = await checkQuoteMint(mintStr);
  const p = await pairParams(mint.toBase58(), q.decimals);
  const ixn = await program.methods.addPair({
    initialVirtualQuote: new BN(p.initialVirtualQuote.toString()),
    settleTarget: new BN(p.settleTarget.toString()),
    burnMin: new BN(p.burnMin.toString()),
    enabled: true,
  }).accountsPartial({ admin: admin.publicKey, config: pdas(runtime.programId).config, quoteMint: mint, pair, systemProgram: SystemProgram.programId }).instruction();
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }), ixn);
  const sig = await sendSigned(tx, [admin], `add pair ${mintStr}`);
  listCache.at = 0;
  return { mint: mintStr, pair: pair.toBase58(), signature: sig, ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.toString()])) };
}

// Turns a pair on or off without touching its curve numbers.
export async function setPairEnabled(mintStr, enabled) {
  const admin = adminWallet();
  const program = getProgram(runtime.programId);
  const pair = pairPda(mintStr);
  const cur = await program.account.pairConfig.fetch(pair);
  const ixn = await program.methods.updatePair({ initialVirtualQuote: cur.initialVirtualQuote, settleTarget: cur.settleTarget, burnMin: cur.burnMin, enabled: !!enabled })
    .accountsPartial({ admin: admin.publicKey, config: pdas(runtime.programId).config, pair }).instruction();
  const sig = await sendSigned(new Transaction().add(ixn), [admin], `pair ${mintStr} ${enabled ? 'on' : 'off'}`);
  listCache.at = 0;
  return sig;
}

// At boot: any default pair not on chain yet is added, once, when this server holds the admin key.
export async function ensureDefaultPairs() {
  const admin = adminWallet();
  if (!admin || !runtime.configReady) return;
  const cfg = await programConfig().catch(() => null);
  if (!cfg || cfg.admin !== admin.publicKey.toBase58()) return;
  const program = getProgram(runtime.programId);
  if (!program.idl.instructions.some((i) => i.name === 'add_pair' || i.name === 'addPair')) return;
  // the deployed program must already have the pair instructions
  if (!(await pairInstructionsLive(program, admin))) return;
  const extra = (await Promise.all(DEFAULT_SYMBOLS.map(symbolMint))).filter(Boolean);
  for (const m of [...DEFAULT_PAIRS, ...extra]) {
    if (await withRpc((c) => c.getAccountInfo(pairPda(m)), { label: 'pair' }).catch(() => true)) continue;
    try {
      const r = await addPair(m);
      log.info(`pair added ${m} ${r.signature}`);
    } catch (e) {
      log.warn(`pair ${m} not added: ${e.message}`);
    }
  }
}

// True once the deployed program knows add_pair (an older build rejects the instruction itself).
async function pairInstructionsLive(program, admin) {
  const m = new PublicKey(DEFAULT_PAIRS[0]);
  const ixn = await program.methods.addPair({ initialVirtualQuote: new BN(1), settleTarget: new BN(1), burnMin: new BN(0), enabled: false })
    .accountsPartial({ admin: admin.publicKey, config: pdas(runtime.programId).config, quoteMint: m, pair: pairPda(m), systemProgram: SystemProgram.programId }).instruction();
  const tx = new Transaction().add(ixn);
  tx.feePayer = admin.publicKey;
  tx.recentBlockhash = (await withRpc((c) => c.getLatestBlockhash(), { label: 'blockhash' })).blockhash;
  const sim = await withRpc((c) => c.simulateTransaction(tx), { label: 'probe add_pair' }).catch(() => null);
  const logs = sim?.value?.logs || [];
  return !logs.some((l) => /InstructionFallbackNotFound|Error Number: 101\b/.test(l));
}
