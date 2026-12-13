import { page } from '../layout.js';
import {
  esc, usd, pct, price, short, coinCard, coinMark, gimbalMark, tradeRow, moveRow,
} from '../../../public/js/format.js';

const json = (v) => esc(JSON.stringify(v));

export function boardPage({ site, coins, ready }) {
  const grid = coins.length
    ? `<div class="grid" id="grid">${coins.map(coinCard).join('')}</div>`
    : `<div class="empty" id="grid"><b>The board is open.</b><p>Deploy the first coin. Its engine starts with the first swap.</p>${ready ? '<a class="btn" href="/app/launch">Deploy a coin</a>' : ''}</div>`;
  const body = `${coins.length ? '' : '<canvas id="gl" aria-hidden="true"></canvas>'}<main class="app wrap${coins.length ? '' : ' emptyboard'}">
  <div class="head"><h1>Live engines <em>on Gimbal.</em></h1>${ready ? '<a class="btn" href="/app/launch">Deploy a coin</a>' : ''}</div>
  ${grid}
</main>`;
  const scene = coins.length ? {} : { bodyClass: 'sidescene', bodyAttrs: ' data-scene-x="0.24"' };
  return page({ title: 'Pools', site, body, app: true, ...scene, styles: ['/assets/css/app.css'], scripts: ['/assets/js/board.js', ...(coins.length ? [] : ['/assets/js/scene.js'])] });
}

export function coinPage({ site, data, trades, moves }) {
  const c = data.coin;
  const up = (c.change24h ?? 0) >= 0;
  const settled = c.settled;
  const stats = [
    ['Price', c.priceUsd ? price(c.priceUsd, '$') : price(c.priceSol, c.quote?.symbol || 'SOL')],
    ['Market cap', c.marketCapUsd ? usd(c.marketCapUsd) : ''],
    ['Pair', c.quote && c.quote.symbol !== 'SOL' ? `${c.symbol} / ${c.quote.symbol}` : ''],
    ['Graduation', settled ? 'Graduated' : `${Math.round((c.progress ?? 0) * 100)}%`],
    ['Absorptions', data.counts.catches ? String(data.counts.catches) : ''],
    ['Burns', data.counts.burns ? String(data.counts.burns) : ''],
  ].filter(([, v]) => v);

  const venue = settled && c.state?.dammPool
    ? `<div class="venue"><p>$${esc(c.symbol)} graduated. It trades on its Meteora DAMM v2 pool, where its engine keeps executing.</p><a class="btn" href="${esc(c.dammPoolLink)}" target="_blank" rel="noopener">View pool</a></div>`
    : `<form class="trade" id="trade" autocomplete="off">
    <div class="tabs" role="tablist"><button type="button" class="on" data-side="buy">Buy</button><button type="button" data-side="sell">Sell</button></div>
    <label class="amount"><input id="amount" inputmode="decimal" placeholder="0.0" aria-label="Amount"><span id="unit">${esc(c.quote?.symbol || 'SOL')}</span></label>
    <div class="hint" id="hint"></div>
    <button class="btn wide" type="submit" id="go">Buy $${esc(c.symbol)}</button>
  </form>`;

  const body = `<main class="app wrap terminal" data-coin="${json({ mint: c.mint, symbol: c.symbol, quote: c.quote || { symbol: 'SOL', decimals: 9 }, settled: Boolean(settled), mcapPerSol: c.marketCapUsd && c.priceSol ? c.marketCapUsd / c.priceSol : 0 })}">
  <div class="cp">
    <div class="cpanel">
      <div class="ph">${coinMark(c, 34)}<b>$${esc(c.symbol)}</b><span>${esc(c.name)}</span>${c.change24h !== undefined ? `<span class="${up ? 'up' : 'dn'}" id="chg">${pct(c.change24h)}</span>` : ''}<a class="addr" href="${esc(c.mintLink)}" target="_blank" rel="noopener">${esc(short(c.mint))}</a></div>
      <div class="stats" id="stats">${stats.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>
      <div class="chartbox"><canvas id="chart"></canvas></div>
      <div class="legend"><span><i class="k absorption"></i>Absorption</span><span><i class="k distribution"></i>Distribution</span><span><i class="k burn"></i>Supply burn</span></div>
    </div>
    <div class="cpanel side">
      ${venue}
      <div class="sub">Engine execution</div>
      <div class="feed" id="feed">${moves.length ? moves.map((m) => moveRow(m, c.symbol, c.quote)).join('') : '<p class="quiet">The engine executes on the first dislocation.</p>'}</div>
    </div>
    <div class="cpanel trades">
      <div class="sub">Trades</div>
      <div class="rows" id="trades">${trades.length ? trades.map((t) => tradeRow(t, c.symbol, c.quote)).join('') : '<p class="quiet">Trades appear here with every swap.</p>'}</div>
    </div>
  </div>
</main>`;
  return page({ title: `$${c.symbol}`, site, body, app: true, styles: ['/assets/css/app.css'], scripts: ['/assets/js/terminal.js'] });
}

export function launchPage({ site, pairs = [], solIcon = null }) {
  const opts = [{ quoteMint: 'SOL', symbol: 'SOL', name: 'Solana', decimals: 9, icon: solIcon }, ...pairs];
  const pairList = pairs.length ? `<div class="pairs" role="radiogroup" aria-label="Pair with">${opts.map((p, i) => `<label class="pairopt"><input type="radio" name="quote" value="${esc(p.quoteMint)}" data-symbol="${esc(p.symbol)}" data-decimals="${esc(p.decimals)}"${i === 0 ? ' checked' : ''}>${p.icon ? `<img src="${esc(p.icon)}" alt="" width="28" height="28" loading="lazy">` : `<span class="qi">${esc(p.symbol.slice(0, 1))}</span>`}<b>${esc(p.symbol)}</b><span>${esc(p.name)}</span></label>`).join('')}</div>` : '';
  const body = `<canvas id="gl" aria-hidden="true"></canvas>
<main class="app wrap launch">
  <div class="launchcol">
  <div class="head"><h1>Deploy a coin <em>with its own engine.</em></h1></div>
  <form class="cpanel flow" id="launch" autocomplete="off" novalidate>
    <ol class="steps"><li class="on">Coin</li><li>Image</li><li>${pairs.length ? 'Pair' : 'First buy'}</li><li>Confirm</li></ol>
    <section data-step="0" class="on">
      <label>Name<input name="name" maxlength="32" required placeholder="Orbit"></label>
      <label>Ticker<input name="symbol" maxlength="10" required placeholder="ORBIT"></label>
      <label>Description<textarea name="description" maxlength="500" rows="3"></textarea></label>
    </section>
    <section data-step="1">
      <label class="drop" id="drop"><input type="file" name="image" accept="image/png,image/jpeg,image/webp,image/gif"><img id="preview" alt=""><span>Choose an image</span></label>
      <label>Website<input name="website" placeholder="https://"></label>
      <label>X<input name="twitter" placeholder="https://x.com/"></label>
      <label>Telegram<input name="telegram" placeholder="https://t.me/"></label>
    </section>
    <section data-step="2">
      ${pairList ? `<div class="lbl">Pair with</div>${pairList}` : ''}
      <label>First buy<span class="amount"><input name="solIn" inputmode="decimal" placeholder="0.0"><span id="qunit">SOL</span></span></label>
      <p class="quiet">Optional. Executes in the same transaction as the launch.</p>
    </section>
    <section data-step="3"><div class="review" id="review"></div></section>
    <p class="err" id="err" role="alert"></p>
    <div class="nav2"><button type="button" class="btn ghost" id="back">Back</button><button type="submit" class="btn wide" id="next">Continue</button></div>
  </form>
  </div>
</main>`;
  return page({ title: 'Launch', site, body, app: true, bodyClass: 'sidescene', bodyAttrs: ' data-scene-x="0.24"', styles: ['/assets/css/app.css'], scripts: ['/assets/js/launch.js', '/assets/js/scene.js'] });
}

export function notFoundPage({ site }) {
  const body = `<main class="app wrap"><div class="empty">${gimbalMark('404', 72)}<b>Nothing at this address.</b><a class="btn" href="/app">Explore pools</a></div></main>`;
  return page({ title: 'Not found', site, body, app: true, styles: ['/assets/css/app.css'] });
}
