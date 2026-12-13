import { page } from '../layout.js';
import { esc, short } from '../../../public/js/format.js';

const SOL = 1e9;
const TOKEN = 1e6;
const KINDS = {
  catch: ['Absorbed a sell', 'catch'],
  release: ['Distributed into a pump', 'release'],
  burn: ['Bought back and burned', 'burn'],
  beat: ['Market making', 'beat'],
  drip: ['Bid on a quiet chart', 'beat'],
  liquidity: ['Added liquidity', 'beat'],
  refill: ['Funded', 'beat'],
};

const n = (v, d = 2) => Number(v).toLocaleString('en-US', { maximumFractionDigits: d });
const compact = (v) => (v >= 1e6 ? `${n(v / 1e6)}M` : v >= 1e3 ? `${n(v / 1e3, 1)}K` : n(v, 0));
function ago(t) {
  const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function tile(label, value) {
  return value ? `<div class="tile"><b>${esc(value)}</b><span>${esc(label)}</span></div>` : '';
}

function row(m, symbol) {
  const [label, cls] = KINDS[m.kind] || [m.kind, 'beat'];
  const solAmt = Number(m.sol) / SOL;
  const tok = Number(m.tokens) / TOKEN;
  const amount = [solAmt ? `${n(solAmt, 4)} SOL` : '', tok ? `${compact(tok)} ${symbol}` : ''].filter(Boolean).join(' · ');
  const body = `<span class="ev"><i class="k ${cls}"></i>${esc(label)}</span><span class="amt">${esc(amount)}</span><span class="when">${esc(ago(m.at))}</span>`;
  return m.sig ? `<a class="mv" href="https://solscan.io/tx/${esc(m.sig)}" target="_blank" rel="noopener">${body}</a>` : `<div class="mv">${body}</div>`;
}

export function dashboardPage({ site, token, engine }) {
  const symbol = token?.symbol ? `$${token.symbol}` : '';
  let content;
  if (!engine) {
    content = `<div class="empty"><b>The engine starts with the token.</b></div>`;
  } else {
    const t = engine.totals;
    const executions = (t.beats || 0) + (t.catches || 0) + (t.releases || 0) + (t.drips || 0) + (t.burns || 0);
    const tiles = [
      tile('Engine executions', executions ? n(executions, 0) : ''),
      tile('Engine volume', Number(t.volume) ? `${n(Number(t.volume) / SOL, 2)} SOL` : ''),
      tile('Sells absorbed', t.catches ? n(t.catches, 0) : ''),
      tile('Pumps distributed', t.releases ? n(t.releases, 0) : ''),
      tile(`${symbol} burned`, Number(t.burned) ? compact(Number(t.burned) / TOKEN) : ''),
      tile('Fees recycled', Number(t.recycled) ? `${n(Number(t.recycled) / SOL, 3)} SOL` : ''),
    ].join('');
    const moves = engine.moves.filter((m) => m.kind !== 'start' && m.kind !== 'refill');
    content = `
  <div class="tiles">${tiles}</div>
  <div class="links">
    <a href="https://solscan.io/account/${esc(engine.wallet)}" target="_blank" rel="noopener">Engine wallet ${esc(short(engine.wallet))}</a>
    ${engine.pool ? `<a href="https://solscan.io/account/${esc(engine.pool)}" target="_blank" rel="noopener">Pool ${esc(short(engine.pool))}</a>` : ''}
    <a href="https://solscan.io/account/${esc(engine.ca)}" target="_blank" rel="noopener">${esc(symbol)} ${esc(short(engine.ca))}</a>
  </div>
  <section class="cpanel feed">
    <h2>Every move</h2>
    ${moves.length ? moves.map((m) => row(m, symbol)).join('') : ''}
  </section>`;
  }
  const body = `<main class="app wrap dash" id="dash">
  <div class="head"><h1>Engine <em>dashboard.</em></h1>${token?.buyUrl ? `<a class="btn" href="${esc(token.buyUrl)}" target="_blank" rel="noopener">Buy ${esc(symbol)}</a>` : ''}</div>
  ${content}
</main>
<script>setInterval(function(){fetch(location.pathname,{cache:'no-store'}).then(function(r){return r.text()}).then(function(h){var d=new DOMParser().parseFromString(h,'text/html').getElementById('dash');if(d)document.getElementById('dash').replaceWith(d)}).catch(function(){})},15000)</script>`;
  return page({ title: 'Engine dashboard', site, body, app: true, styles: ['/assets/css/app.css'] });
}
