// Coin terminal: chart, engine feed, trades and the buy/sell box.
import { esc, qty, tokens, usd, price, tradeRow, moveRow } from './format.js';
import { drawChart } from './chart.js';
import { connect, address, onChange, signAndSend, postJson } from './wallet.js';
import { toast } from './common.js';

const root = document.querySelector('.terminal');
const coin = JSON.parse(root.dataset.coin);
const Q = coin.quote || { symbol: 'SOL', decimals: 9 };
const sol = (u) => qty(u, Q);
const canvas = document.getElementById('chart');
const REFRESH_MS = 8000;
let chartData = null;

// Decimal string to integer base units without floating point loss.
function toUnits(value, decimals) {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(String(value).trim());
  if (!m || (!m[1] && !m[2])) return null;
  const units = BigInt(m[1] || '0') * 10n ** BigInt(decimals) + BigInt(((m[2] || '') + '0'.repeat(decimals)).slice(0, decimals) || '0');
  return units > 0n ? units.toString() : null;
}

const getJson = (url) => fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);

async function loadChart() {
  const data = await getJson(`/api/coins/${coin.mint}/candles`);
  if (data) { chartData = data; drawChart(canvas, chartData, coin.mcapPerSol, Q.symbol); }
}
new ResizeObserver(() => chartData && drawChart(canvas, chartData, coin.mcapPerSol, Q.symbol)).observe(canvas);

async function refresh() {
  const [info, trades, engine] = await Promise.all([
    getJson(`/api/coins/${coin.mint}`),
    getJson(`/api/coins/${coin.mint}/trades?limit=30`),
    getJson(`/api/coins/${coin.mint}/engine?limit=30`),
  ]);
  if (trades?.trades.length) document.getElementById('trades').innerHTML = trades.trades.map((t) => tradeRow(t, coin.symbol, Q)).join('');
  if (engine?.moves.length) document.getElementById('feed').innerHTML = engine.moves.map((m) => moveRow(m, coin.symbol, Q)).join('');
  if (info?.coin) {
    const c = info.coin;
    const stats = [
      ['Price', c.priceUsd ? price(c.priceUsd, '$') : price(c.priceSol, Q.symbol)],
      ['Market cap', c.marketCapUsd ? usd(c.marketCapUsd) : ''],
      ['Pair', Q.symbol !== 'SOL' ? `${coin.symbol} / ${Q.symbol}` : ''],
      ['Graduation', c.settled ? 'Graduated' : `${Math.round((c.progress ?? 0) * 100)}%`],
      ['Absorptions', info.counts.catches ? String(info.counts.catches) : ''],
      ['Burns', info.counts.burns ? String(info.counts.burns) : ''],
    ].filter(([, v]) => v);
    document.getElementById('stats').innerHTML = stats.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('');
    if (c.settled && !coin.settled) location.reload();
  }
  await loadChart();
}

loadChart();
setInterval(refresh, REFRESH_MS);

// ---- trade box ----
const form = document.getElementById('trade');
if (form) {
  const amount = form.querySelector('#amount');
  const unit = form.querySelector('#unit');
  const hint = form.querySelector('#hint');
  const go = form.querySelector('#go');
  const tabs = form.querySelector('.tabs');
  const inputs = [tabs, amount.parentElement, hint, go];
  let side = 'buy';
  let built = null;
  let balance = null;
  let quoteTimer;

  const label = () => (address() ? `${side === 'buy' ? 'Buy' : 'Sell'} $${coin.symbol}` : 'Connect wallet');
  const decimals = () => (side === 'buy' ? Q.decimals : 6);

  async function loadBalance() {
    balance = address() ? await getJson(`/api/wallet/${address()}?mint=${coin.mint}${Q.mint ? `&quote=${Q.mint}` : ''}`) : null;
    paintHint();
  }

  function paintHint(quote) {
    const parts = [];
    if (balance) {
      const have = side === 'buy' ? sol(Q.mint ? balance.quote : balance.lamports) : `${tokens(balance.tokens)} ${coin.symbol}`;
      parts.push(`<span>Balance ${esc(have)}</span>`);
      if (side === 'sell' && Number(balance.tokens) > 0) parts.push('<button type="button" class="max">Max</button>');
    }
    if (quote) parts.push(`<span class="q">${esc(side === 'buy' ? `${tokens(quote)} ${coin.symbol}` : sol(quote))}</span>`);
    hint.innerHTML = parts.join('');
  }

  function quoteSoon() {
    clearTimeout(quoteTimer);
    const units = toUnits(amount.value, decimals());
    if (!units) { paintHint(); return; }
    quoteTimer = setTimeout(async () => {
      const q = await getJson(`/api/coins/${coin.mint}/quote?side=${side}&amount=${units}`);
      if (q && q.amountIn === units) paintHint(q.amountOut);
    }, 250);
  }

  function setSide(s) {
    side = s;
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.side === s));
    unit.textContent = s === 'buy' ? Q.symbol : coin.symbol;
    amount.value = '';
    go.textContent = label();
    paintHint();
  }

  function showInput() {
    built = null;
    form.querySelector('.review')?.remove();
    inputs.forEach((el) => { el.hidden = false; });
    go.disabled = false;
    go.textContent = label();
  }

  // Final step: the only place the trade fee is shown.
  function showReview(res, units) {
    inputs.forEach((el) => { el.hidden = true; });
    const rows = side === 'buy'
      ? [['You pay', sol(units)], ['You receive', `${tokens(res.quoteTokensOut)} ${coin.symbol}`], ['Minimum received', `${tokens(res.minTokensOut)} ${coin.symbol}`], ['Trade fee', sol(res.feeLamports)]]
      : [['You sell', `${tokens(units)} ${coin.symbol}`], ['You receive', sol(res.quoteSolOut)], ['Minimum received', sol(res.minSolOut)], ['Trade fee', sol(res.feeLamports)]];
    const el = document.createElement('div');
    el.className = 'review';
    el.innerHTML = `${rows.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}<button type="button" class="btn wide confirm">Confirm</button><button type="button" class="btn ghost wide back">Back</button>`;
    form.append(el);
    el.querySelector('.back').addEventListener('click', showInput);
    el.querySelector('.confirm').addEventListener('click', async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      b.textContent = 'Approve in your wallet';
      try {
        const sent = await signAndSend(built);
        toast(side === 'buy' ? `Bought $${coin.symbol}` : `Sold $${coin.symbol}`, sent.signatureLink);
        amount.value = '';
        showInput();
        loadBalance();
        refresh();
      } catch (err) {
        toast(err.message || 'Transaction rejected');
        b.disabled = false;
        b.textContent = 'Confirm';
      }
    });
  }

  tabs.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setSide(b.dataset.side); });
  amount.addEventListener('input', quoteSoon);
  hint.addEventListener('click', (e) => {
    if (!e.target.closest('.max') || !balance) return;
    amount.value = (Number(balance.tokens) / 1e6).toString();
    quoteSoon();
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      if (!address()) { await connect(); return; }
      const units = toUnits(amount.value, decimals());
      if (!units) { amount.focus(); return; }
      go.disabled = true;
      built = side === 'buy'
        ? await postJson('/api/tx/buy', { wallet: address(), mint: coin.mint, solIn: units })
        : await postJson('/api/tx/sell', { wallet: address(), mint: coin.mint, tokensIn: units });
      showReview(built, units);
    } catch (err) {
      toast(err.message);
      go.disabled = false;
    }
  });
  onChange(() => { go.textContent = label(); loadBalance(); });
  loadBalance();
  setSide('buy');
}
