import { page, tokenBox } from '../layout.js';
import { esc, compact } from '../../../public/js/format.js';

const STORY = [
  {
    id: 'launch', side: 'right', shape: 'coin',
    title: 'Permissionless launches, <em>native market making.</em>',
    lead: 'Every coin deploys onto its own living AMM. The market making engine is compiled into the pool program and executes atomically inside every swap.',
  },
  {
    id: 'catch', side: 'left', shape: 'catch',
    title: 'Atomic <em>drawdown absorption.</em>',
    lead: 'When sell pressure breaks the price anchor, the engine executes a programmatic buyback in the same transaction, dampening volatility before the next slot settles.',
  },
  {
    id: 'release', side: 'right', shape: 'release',
    title: 'Algorithmic <em>inventory distribution.</em>',
    lead: 'On upside dislocations, the engine distributes inventory into the move, smoothing price discovery and converting momentum into sustained liquidity depth.',
  },
  {
    id: 'burn', side: 'left', shape: 'burn',
    title: 'Deflationary <em>by protocol design.</em>',
    lead: 'A share of engine revenue executes on chain buybacks and permanently burns supply. Every swap compounds scarcity.',
  },
  {
    id: 'settle', side: 'right', shape: 'pool', facts: true,
    title: 'Graduation with <em>locked liquidity.</em>',
    lead: 'At its threshold, liquidity migrates into Meteora DAMM v2, with an optional Raydium CPMM split. The LP position is owned by the coin\'s own pool program, so the engine keeps executing after graduation.',
  },
  {
    id: 'final', side: 'left', shape: 'fleet', end: true,
    title: 'Autonomous engines, <em>at network scale.</em>',
    lead: 'Every coin runs its own verifiable, non custodial market maker, executing around the clock on Solana.',
  },
];

function facts(stats) {
  if (!stats) return '';
  const rows = [
    ['Active pools', stats.coins, (v) => v.toLocaleString('en-US')],
    ['Drawdowns absorbed', stats.catches, (v) => v.toLocaleString('en-US')],
    ['Supply burned', stats.tokensBurned, (v) => compact(v)],
    ['Graduated', stats.settles, (v) => v.toLocaleString('en-US')],
    ['Volume', stats.volumeSol, (v) => `${compact(v)} SOL`],
  ].filter(([, v]) => Number(v) > 0);
  if (!rows.length) return '';
  return `<div class="facts">${rows.map(([k, v, f]) => `<div><span>${k}</span><span>${esc(f(Number(v)))}</span></div>`).join('')}</div>`;
}

export function landingPage({ site, token, stats }) {
  const sections = STORY.map((s) => `<section id="${s.id}" class="story ${s.side}" data-shape="${s.shape}"><div class="panel reveal">
  <h2>${s.title}</h2>
  <p class="lead">${s.lead}</p>
  ${s.facts ? facts(stats) : ''}
  ${s.end ? '<div class="cta"><a class="btn" href="/app/launch">Deploy a coin</a><a class="btn ghost" href="/app">Explore pools</a></div>' : ''}
</div></section>`).join('\n');

  const body = `<div class="bg"></div>
<canvas id="gl" aria-hidden="true"></canvas>
<div class="vignette"></div>
<main class="landing">
<section id="hero" class="story center" data-shape="gimbal"><div class="hpanel reveal">
  <h1 class="big">Self stabilizing markets.<span>Fully on chain.</span></h1>
  <div class="cta c"><a class="btn pill dark" href="/app">Launch app</a><a class="btn pill" href="/docs">Read the docs</a></div>
  ${tokenBox(token, 'c')}
</div></section>
${sections}
</main>`;

  return page({
    title: '',
    site,
    body,
    bodyClass: 'landing-page',
    styles: ['/assets/css/landing.css'],
    scripts: ['/assets/js/scene.js'],
  });
}
