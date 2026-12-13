import { page, tokenBox } from '../layout.js';
import { esc } from '../../../public/js/format.js';

const SECTIONS = [
  ['overview', 'Overview', `
<p>Gimbal is a Solana launchpad running on its own AMM program. Every coin launches into a living pool: a constant product bonding curve whose market making engine runs inside the swap instruction itself. No off chain bot is needed for the core moves.</p>
<p>Each coin is a standard SPL token with 6 decimals and a fixed supply of 1,000,000,000. The mint authority is revoked at creation, there is no freeze authority, and the Metaplex metadata is immutable.</p>`],
  ['pool', 'The living pool', `
<p>Swaps price against virtual reserves. Every pool tracks an <b>anchor price</b>, a time weighted reference that rolls toward the current price as slots pass. The engine compares each post trade price with the anchor and acts in the same instruction.</p>
<p>The engine holds its own SOL and token inventory per pool, funded by its share of every trade.</p>`],
  ['absorption', 'Absorption', `
<p>On a sell, when the post trade price lands at least 1.5% under the anchor, the engine buys back up to half of the sold size at the curve price. The bought tokens go to the engine inventory.</p>`],
  ['distribution', 'Distribution', `
<p>On a buy, when the post trade price lands at least 1.5% over the anchor and the engine is coin heavy, it sells up to half of the buy size from inventory into the move. The SOL returns to the engine.</p>`],
  ['burn', 'Supply burn', `
<p>A share of engine income fills a burn tank. Once the tank holds enough, it buys on the curve and burns the tokens in the same instruction. Total burned supply is stored on the pool account.</p>`],
  ['graduation', 'Graduation', `
<p>When a pool's real SOL reaches the settle target, anyone can call <code>settle</code>. The program creates a Meteora DAMM v2 pool with the curve's SOL and remaining tokens at the curve price. The position is owned by the pool's own program address, so liquidity stays locked. Unsold remainder is burned.</p>
<p>After graduation, <code>engine_tick</code> claims the position fees, then runs absorption, distribution, drip and burn through swaps on the DAMM v2 pool. When a Raydium CPMM split exists, it also closes the price gap between both venues.</p>`],
  ['launch', 'Launching a coin', `
<p>Open <a href="/app/launch">Launch</a>, set a name, ticker, image and links, and optionally a first buy. The image and metadata are stored on Arweave. The coin, its pool and the first buy are created in one transaction signed by your wallet.</p>`],
  ['api', 'Public API', `
<p>All responses are JSON. Every address and signature comes with a Solscan link. Transactions are returned unsigned as base64 for your wallet to sign.</p>
<table>
<tr><td><code>GET /api/health</code></td><td>Program and config addresses</td></tr>
<tr><td><code>GET /api/coins</code></td><td>Coins with pool state and USD market cap</td></tr>
<tr><td><code>GET /api/coins/:mint</code></td><td>One coin with counts and its graduation record</td></tr>
<tr><td><code>GET /api/coins/:mint/trades</code></td><td>Trades</td></tr>
<tr><td><code>GET /api/coins/:mint/engine</code></td><td>Absorptions, distributions, burns, ticks</td></tr>
<tr><td><code>GET /api/coins/:mint/candles</code></td><td>OHLC candles and engine markers</td></tr>
<tr><td><code>GET /api/stats</code></td><td>Totals</td></tr>
<tr><td><code>POST /api/tx/create</code></td><td>create_coin, optional first buy</td></tr>
<tr><td><code>POST /api/tx/buy</code></td><td>buy</td></tr>
<tr><td><code>POST /api/tx/sell</code></td><td>sell</td></tr>
</table>`],
];

export function docsPage({ site, token }) {
  const program = site.programId
    ? `<section id="program"><h2>Program</h2><p><a href="${esc(site.programLink)}" target="_blank" rel="noopener"><code>${esc(site.programId)}</code></a></p><p>Open source. Anchor program <code>living_pool</code>.</p></section>`
    : '';
  const tokenSection = token
    ? `<section id="token"><h2>Platform token</h2><p>Protocol revenue buys and burns the platform token.</p>${tokenBox(token)}</section>`
    : '';
  const body = `<main class="docs wrap">
  <aside><nav>${SECTIONS.map(([id, t]) => `<a href="#${id}">${t}</a>`).join('')}${site.programId ? '<a href="#program">Program</a>' : ''}${token ? '<a href="#token">Platform token</a>' : ''}</nav></aside>
  <article>
    <h1>Docs</h1>
    ${SECTIONS.map(([id, t, html]) => `<section id="${id}"><h2>${t}</h2>${html}</section>`).join('\n')}
    ${program}
    ${tokenSection}
  </article>
</main>`;
  return page({ title: 'Docs', site, body, styles: ['/assets/css/docs.css'] });
}
