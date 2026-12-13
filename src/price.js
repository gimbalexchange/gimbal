// SOL/USD from several public sources. A price is only trusted when at least two sources
// answer and agree within 2%; the median of the answers is used.
const SOURCES = [
  ['jupiter', 'https://lite-api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112', (j) => j?.So11111111111111111111111111111111111111112?.usdPrice],
  ['coinbase', 'https://api.coinbase.com/v2/prices/SOL-USD/spot', (j) => j?.data?.amount],
  ['kraken', 'https://api.kraken.com/0/public/Ticker?pair=SOLUSD', (j) => j?.result && Object.values(j.result)[0]?.c?.[0]],
  ['binance', 'https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT', (j) => j?.price],
  ['coingecko', 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', (j) => j?.solana?.usd],
];
const MAX_SPREAD = 0.02;
const CACHE_MS = 60_000;

let cache = null;

const median = (v) => {
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Keeps the answers within MAX_SPREAD of the median. Returns null unless two or more remain.
export function agree(quotes) {
  const ok = quotes.filter((q) => Number.isFinite(q.usd) && q.usd > 0);
  if (ok.length < 2) return null;
  const mid = median(ok.map((q) => q.usd));
  const close = ok.filter((q) => Math.abs(q.usd / mid - 1) <= MAX_SPREAD);
  if (close.length < 2) return null;
  return { usd: median(close.map((q) => q.usd)), sources: close.map((q) => q.source) };
}

async function ask([source, url, pick], fetchImpl) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(8_000) });
    if (!r.ok) return null;
    return { source, usd: Number(pick(await r.json())) };
  } catch { return null; }
}

// { usd, sources } or null when the sources do not agree.
export async function solUsdChecked({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (cache && now() - cache.at < CACHE_MS) return cache.value;
  const answers = (await Promise.all(SOURCES.map((s) => ask(s, fetchImpl)))).filter(Boolean);
  const value = agree(answers);
  if (value) cache = { value, at: now() };
  return value;
}
