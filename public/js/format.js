// Formatting and markup helpers shared by the browser and the server rendered pages.

export const LAMPORTS = 1e9;
export const TOKEN_UNIT = 1e6;

export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function compact(n, digits = 1) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(digits)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(digits)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(digits)}K`;
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function usd(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  if (Math.abs(v) >= 1000) return `$${compact(v)}`;
  if (Math.abs(v) >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toPrecision(3)}`;
}

// Plain decimal with three significant digits, never exponent notation.
export function decimal(v) {
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v >= 1) return v.toFixed(4);
  return v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(v))));
}

export function price(n, unit = '') {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  const s = decimal(v);
  return unit === '$' ? `$${s}` : `${s}${unit ? ` ${unit}` : ''}`;
}

export function sol(lamports, digits = 3) {
  const v = Number(lamports) / LAMPORTS;
  if (!Number.isFinite(v)) return '';
  return `${v.toLocaleString('en-US', { maximumFractionDigits: v < 1 ? 4 : digits })} SOL`;
}

// An amount of a coin's quote: SOL, or the token it is paired with ({ symbol, decimals }).
export function qty(units, q) {
  if (!q || q.symbol === 'SOL') return sol(units);
  const v = Number(units) / 10 ** Number(q.decimals ?? 6);
  if (!Number.isFinite(v)) return '';
  return `${v.toLocaleString('en-US', { maximumFractionDigits: v < 1 ? 6 : 4 })} ${q.symbol}`;
}

export const tokens = (units) => compact(Number(units) / TOKEN_UNIT);

export function pct(n) {
  const v = Number(n) * 100;
  if (!Number.isFinite(v)) return '';
  return `${v >= 0 ? '+' : ''}${v.toFixed(Math.abs(v) >= 100 ? 0 : 1)}%`;
}

export function ago(t) {
  const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');

const TICK_ACTIONS = { 1: 'Absorption', 2: 'Distribution', 3: 'Liquidity drip', 4: 'Venue rebalance' };

// One engine move as { label, amount } for feeds and the board.
export function describeMove(m, symbol = '', q) {
  const sol = (u) => qty(u, q);
  switch (m.event) {
    case 'Catch': return { kind: 'absorption', label: 'Absorption', amount: sol(m.solSpent) };
    case 'Release': return { kind: 'distribution', label: 'Distribution', amount: sol(m.solReceived) };
    case 'Burn': return { kind: 'burn', label: 'Supply burn', amount: `${tokens(m.tokensBurned)} ${symbol}`.trim() };
    case 'Settled': return { kind: 'graduation', label: 'Graduation', amount: sol(m.solToPool) };
    case 'RaydiumSettled': return { kind: 'graduation', label: 'Raydium pool', amount: '' };
    case 'EngineTick': return { kind: 'tick', label: TICK_ACTIONS[m.action] || 'Fee claim', amount: Number(m.feesClaimed) ? sol(m.feesClaimed) : '' };
    default: return { kind: 'other', label: m.event || '', amount: '' };
  }
}

// The small per coin gimbal mark. Ring tilt comes from the mint so every coin has its own.
export function gimbalMark(seed = '', size = 40) {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const a = (h % 50) - 25;
  const b = ((h >> 8) % 40) - 20;
  return `<svg class="gm" width="${size}" height="${size}" viewBox="0 0 40 40" fill="none" stroke="#7b818a" stroke-width="1.6" aria-hidden="true"><circle cx="20" cy="20" r="17"/><ellipse cx="20" cy="20" rx="17" ry="7" transform="rotate(${a} 20 20)"/><ellipse cx="20" cy="20" rx="7" ry="17" transform="rotate(${b} 20 20)"/><circle cx="20" cy="20" r="4" fill="#c6ccd3" stroke="#16181c"/></svg>`;
}

export function sparkline(values, up = true) {
  if (!values || values.length < 2) return '';
  const mn = Math.min(...values);
  const mx = Math.max(...values);
  const pts = values.map((v, i) => `${((i * 300) / (values.length - 1)).toFixed(1)},${(50 - ((v - mn) / (mx - mn || 1)) * 44).toFixed(1)}`).join(' ');
  return `<svg class="sp" viewBox="0 0 300 54" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" stroke="${up ? '#1f9d6a' : '#e0483d'}" stroke-width="2" fill="none" vector-effect="non-scaling-stroke"/></svg>`;
}

// One coin card on the board. Elements without a value are left out.
// The coin's own image when it has one, otherwise its generated mark.
export function coinMark(c, size = 40) {
  return c.image ? `<img class="gm" src="${esc(c.image)}" width="${size}" height="${size}" alt="" loading="lazy">` : gimbalMark(c.mint, size);
}

export function coinCard(c) {
  const up = (c.change24h ?? 0) >= 0;
  const move = c.lastMove ? describeMove(c.lastMove, c.symbol, c.quote) : null;
  const pair = c.quote && c.quote.symbol !== 'SOL' ? `<i class="pq">/ ${esc(c.quote.symbol)}</i>` : '';
  const progress = Math.round((c.progress ?? 0) * 100);
  return `<a class="coin" href="/app/${esc(c.mint)}" data-mint="${esc(c.mint)}">
  <div class="top">${coinMark(c)}<div class="nm"><b>$${esc(c.symbol)}${pair}</b><span>${esc(c.name)}</span></div>
  <div class="mc">${c.marketCapUsd ? usd(c.marketCapUsd) : ''}${c.change24h !== undefined ? `<span class="${up ? 'up' : 'dn'}">${pct(c.change24h)}</span>` : ''}</div></div>
  ${sparkline(c.spark, up)}
  ${move ? `<div class="mv">${esc(move.label)} ${esc(move.amount)}<span>${ago(c.lastMove.blockTime)}</span></div>` : ''}
  <div class="prog"><div class="bar"><i style="width:${progress}%"></i></div><span>${c.settled ? 'Graduated' : `${progress}%`}</span></div>
</a>`;
}

export function tradeRow(t, symbol, q) {
  return `<a class="row" href="${esc(t.signatureLink)}" target="_blank" rel="noopener"><span class="${t.isBuy ? 'up' : 'dn'}">${t.isBuy ? 'Buy' : 'Sell'}</span><span>${esc(qty(t.solAmount, q))}</span><span>${esc(tokens(t.tokenAmount))} ${esc(symbol)}</span><span>${esc(short(t.trader))}</span><span>${esc(ago(t.blockTime))}</span></a>`;
}

export function moveRow(m, symbol, q) {
  const d = describeMove(m, symbol, q);
  return `<a href="${esc(m.signatureLink)}" target="_blank" rel="noopener"><span><i class="k ${d.kind}"></i>${esc(d.label)} <b>${esc(d.amount)}</b></span><span>${esc(ago(m.blockTime))}</span></a>`;
}
