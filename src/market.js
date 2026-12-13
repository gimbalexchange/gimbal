// Read model shared by the JSON API and the server rendered pages.
import { PublicKey } from '@solana/web3.js';
import { acct, txLink, LAMPORTS } from './config.js';
import { db } from './db.js';
import { withRpc } from './rpc.js';
import { runtime } from './bootstrap.js';
import { getProgram, pdas, plain } from './program.js';
import { solUsdChecked } from './price.js';

export const TOKEN_DECIMALS = 6;
export const TOKEN_SUPPLY = 1_000_000_000;
const UNIT = 10 ** TOKEN_DECIMALS;
const ENGINE_SINKS = ['catches', 'releases', 'burns'];

const SIG_FIELDS = ['signature'];
const ADDR_FIELDS = ['mint', 'pool', 'creator', 'user', 'trader', 'buyer', 'seller', 'dammPool', 'dammPosition', 'raydiumPool', 'caller', 'cranker', 'recipient'];

function isPk(s) {
  try { return typeof s === 'string' && s.length >= 32 && Boolean(new PublicKey(s)); } catch { return false; }
}

// Every address and signature in a response gets an explorer link next to it.
export function linkify(doc) {
  if (!doc) return doc;
  const out = { ...doc };
  delete out._id;
  for (const f of SIG_FIELDS) if (out[f]) out[`${f}Link`] = txLink(out[f]).explorer;
  for (const [k, v] of Object.entries(out)) {
    if (ADDR_FIELDS.includes(k) && isPk(v) && v !== PublicKey.default.toBase58()) out[`${k}Link`] = acct(v).explorer;
  }
  return out;
}

// SOL per whole token from virtual reserves (lamports, base units).
export function reservePrice(virtualSol, virtualToken) {
  const vs = Number(virtualSol ?? 0);
  const vt = Number(virtualToken ?? 0);
  if (!vs || !vt) return null;
  return (vs / LAMPORTS) / (vt / UNIT);
}

// SOL/USD agreed by at least two public sources (src/price.js); the last good value covers a gap.
export async function solUsd() {
  const p = await solUsdChecked().catch(() => null);
  if (p) solUsd.last = p.usd;
  return p ? p.usd : solUsd.last ?? null;
}

// On-chain Config account, cached briefly: settle target, initial reserves, fee.
export async function programConfig() {
  const cached = programConfig.cache;
  if (cached && Date.now() - cached.at < 60000) return cached.v;
  const program = getProgram(runtime.programId);
  const c = plain(await withRpc(() => program.account.config.fetch(pdas(runtime.programId).config), { label: 'config' }));
  programConfig.cache = { v: c, at: Date.now() };
  return c;
}

export const isSettled = (state) => String(state?.phase || '').toLowerCase() === 'settled';

// The coin's image comes from its metadata file; it is read once and kept with the coin.
const imageLookups = new Set();
function loadImage(c) {
  if (c.image || !c.uri || imageLookups.has(c.mint)) return;
  imageLookups.add(c.mint);
  fetch(c.uri, { signal: AbortSignal.timeout(8000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      const image = typeof j?.image === 'string' && /^https:\/\//.test(j.image) ? j.image : null;
      if (image) return db.coins.updateOne({ mint: c.mint }, { $set: { image } });
      return null;
    })
    .catch(() => {})
    .finally(() => setTimeout(() => imageLookups.delete(c.mint), 60_000));
}

export function coinView(c, usd, cfg) {
  loadImage(c);
  const priceSol = reservePrice(c.state?.virtualSol, c.state?.virtualToken);
  const v = {
    mint: c.mint, mintLink: acct(c.mint).explorer,
    pool: c.pool, poolLink: c.pool ? acct(c.pool).explorer : undefined,
    name: c.name, symbol: c.symbol, uri: c.uri, image: c.image || undefined,
    createdAt: c.createdAt,
    state: c.state,
  };
  if (c.state?.creator) v.creatorLink = acct(c.state.creator).explorer;
  if (priceSol) {
    v.priceSol = priceSol;
    if (usd) { v.priceUsd = priceSol * usd; v.marketCapUsd = priceSol * usd * TOKEN_SUPPLY; }
  }
  if (cfg && c.state) {
    v.settled = isSettled(c.state);
    v.progress = v.settled ? 1 : Math.min(1, Number(c.state.realSol || 0) / Number(cfg.settleTargetLamports || 1));
  }
  for (const k of ['dammPool', 'raydiumPool', 'dammPosition']) {
    const a = c.state?.[k];
    if (a && a !== PublicKey.default.toBase58()) v[`${k}Link`] = acct(a).explorer;
  }
  return v;
}

// Latest engine move (absorption, distribution or burn) per mint.
async function lastMoves(mints) {
  const rows = await Promise.all(ENGINE_SINKS.map((n) => db[n].aggregate([
    { $match: { mint: { $in: mints } } },
    { $sort: { blockTime: -1 } },
    { $group: { _id: '$mint', doc: { $first: '$$ROOT' } } },
  ]).toArray()));
  const out = {};
  for (const { _id, doc } of rows.flat()) {
    if (!out[_id] || new Date(doc.blockTime) > new Date(out[_id].blockTime)) out[_id] = doc;
  }
  return out;
}

// Recent trade prices per mint for sparklines and the 24h change.
async function recentPrices(mints) {
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const rows = await db.trades.aggregate([
    { $match: { mint: { $in: mints } } },
    { $sort: { blockTime: -1, eventIndex: -1 } },
    { $group: { _id: '$mint', recent: { $push: { vs: '$virtualSol', vt: '$virtualToken', t: '$blockTime' } } } },
    { $project: { recent: { $slice: ['$recent', 40] } } },
  ]).toArray();
  const before = await db.trades.aggregate([
    { $match: { mint: { $in: mints }, blockTime: { $lt: since } } },
    { $sort: { blockTime: -1, eventIndex: -1 } },
    { $group: { _id: '$mint', vs: { $first: '$virtualSol' }, vt: { $first: '$virtualToken' } } },
  ]).toArray();
  const base = Object.fromEntries(before.map((b) => [b._id, reservePrice(b.vs, b.vt)]));
  return Object.fromEntries(rows.map((r) => [r._id, {
    spark: r.recent.reverse().map((p) => reservePrice(p.vs, p.vt)).filter(Boolean),
    base: base[r._id],
  }]));
}

export async function listCoins({ limit = 50, offset = 0, sort } = {}) {
  const order = sort === 'volume' ? { 'state.realSol': -1 } : { createdAt: -1 };
  const coins = await db.coins.find({ state: { $exists: true } }).sort(order).skip(offset).limit(limit).toArray();
  if (!coins.length) return [];
  const mints = coins.map((c) => c.mint);
  const [usd, cfg, moves, prices] = await Promise.all([solUsd(), programConfig(), lastMoves(mints), recentPrices(mints)]);
  const launchPrice = reservePrice(cfg.initialVirtualSol, cfg.initialVirtualToken);
  return coins.map((c) => {
    const v = coinView(c, usd, cfg);
    const p = prices[c.mint];
    if (p?.spark.length) v.spark = p.spark;
    const ref = p?.base ?? launchPrice;
    if (ref && v.priceSol) v.change24h = v.priceSol / ref - 1;
    if (moves[c.mint]) v.lastMove = linkify(moves[c.mint]);
    return v;
  });
}

export async function getCoin(mint) {
  const c = await db.coins.findOne({ mint, state: { $exists: true } });
  if (!c) return null;
  const [usd, cfg] = await Promise.all([solUsd(), programConfig()]);
  const [trades, catches, releases, burns] = await Promise.all(['trades', 'catches', 'releases', 'burns'].map((n) => db[n].countDocuments({ mint })));
  const settle = await db.settles.findOne({ mint });
  return { coin: coinView(c, usd, cfg), counts: { trades, catches, releases, burns }, settle: settle ? linkify(settle) : undefined };
}

export async function listTrades(mint, limit = 100) {
  const rows = await db.trades.find({ mint }).sort({ blockTime: -1, eventIndex: -1 }).limit(limit).toArray();
  return rows.map(linkify);
}

export async function listEngineMoves(mint, limit = 100) {
  const q = { mint };
  const groups = await Promise.all(
    [...ENGINE_SINKS, 'engine_ticks', 'settles'].map((n) => db[n].find(q).sort({ blockTime: -1 }).limit(limit).toArray()),
  );
  return groups.flat()
    .sort((a, b) => new Date(b.blockTime) - new Date(a.blockTime))
    .slice(0, limit)
    .map(linkify);
}

// OHLC candles from indexed trades, plus engine moves to mark on the chart.
const INTERVALS = [5, 15, 60, 300, 900, 3600, 14400, 86400];

// Picks the smallest interval that keeps the chart near 60 candles.
function autoInterval(trades) {
  if (trades.length < 2) return 60;
  const span = (new Date(trades[trades.length - 1].blockTime) - new Date(trades[0].blockTime)) / 1000;
  return INTERVALS.find((s) => span / s <= 60) ?? INTERVALS[INTERVALS.length - 1];
}

export async function getCandles(mint, intervalSec) {
  const trades = await db.trades.find({ mint }).sort({ blockTime: 1, eventIndex: 1 }).limit(5000).toArray();
  const step = (INTERVALS.includes(Number(intervalSec)) ? Number(intervalSec) : autoInterval(trades)) * 1000;
  const cfg = await programConfig();
  let prev = reservePrice(cfg.initialVirtualSol, cfg.initialVirtualToken);
  const candles = [];
  for (const t of trades) {
    const price = reservePrice(t.virtualSol, t.virtualToken);
    if (!price) continue;
    const bucket = Math.floor(new Date(t.blockTime).getTime() / step) * step;
    let c = candles[candles.length - 1];
    if (!c || c.t !== bucket) {
      c = { t: bucket, o: prev, h: Math.max(prev, price), l: Math.min(prev, price), c: price, v: 0 };
      candles.push(c);
    }
    c.h = Math.max(c.h, price);
    c.l = Math.min(c.l, price);
    c.c = price;
    c.v += Number(t.solAmount || 0) / LAMPORTS;
    prev = price;
  }
  const kinds = { catches: 'absorption', releases: 'distribution', burns: 'burn' };
  const groups = await Promise.all(ENGINE_SINKS.map((n) => db[n].find({ mint }).sort({ blockTime: 1 }).limit(2000).toArray()));
  const markers = groups.flatMap((rows, i) => rows.map((m) => ({
    t: new Date(m.blockTime).getTime(),
    kind: kinds[ENGINE_SINKS[i]],
    signature: m.signature,
    signatureLink: txLink(m.signature).explorer,
  })));
  return { interval: step / 1000, candles, markers };
}

export async function getStats() {
  const [coins, trades, catches, releases, burns, settles, ticks] = await Promise.all(
    ['coins', 'trades', 'catches', 'releases', 'burns', 'settles', 'engine_ticks'].map((n) => db[n].estimatedDocumentCount()),
  );
  const [vol, burned, treasury] = await Promise.all([
    db.trades.aggregate([{ $group: { _id: null, v: { $sum: { $toDecimal: { $ifNull: ['$solAmount', '0'] } } } } }]).toArray(),
    db.burns.aggregate([{ $group: { _id: null, v: { $sum: { $toDecimal: { $ifNull: ['$tokensBurned', '0'] } } } } }]).toArray(),
    db.treasury_burns.aggregate([{ $group: { _id: null, sol: { $sum: '$solSpent' }, n: { $sum: 1 } } }]).toArray(),
  ]);
  const out = { coins, trades, catches, releases, burns, settles, engineTicks: ticks };
  const volumeLamports = vol[0] ? Number(vol[0].v.toString()) : 0;
  if (volumeLamports) out.volumeSol = volumeLamports / LAMPORTS;
  const burnedUnits = burned[0] ? Number(burned[0].v.toString()) : 0;
  if (burnedUnits) out.tokensBurned = burnedUnits / UNIT;
  if (treasury[0]?.n) { out.platformTokenBuyBurns = treasury[0].n; out.platformTokenBuyBurnSol = treasury[0].sol / LAMPORTS; }
  return out;
}

// Constant product quotes on the pool's virtual reserves, fee in SOL.
export function quoteBuy(pool, solIn, feeBps) {
  const fee = (solIn * feeBps) / 10000n;
  const vs = BigInt(pool.virtualSol); const vt = BigInt(pool.virtualToken);
  let out = vt - (vs * vt) / (vs + solIn - fee);
  const realToken = BigInt(pool.realToken);
  if (out > realToken) out = realToken; // the last buy on the curve takes what is left
  return { out, fee };
}

export function quoteSell(pool, tokensIn, feeBps) {
  const vs = BigInt(pool.virtualSol); const vt = BigInt(pool.virtualToken);
  const gross = vs - (vs * vt) / (vt + tokensIn);
  const fee = (gross * feeBps) / 10000n;
  return { out: gross - fee, fee };
}
