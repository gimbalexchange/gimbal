import express from 'express';
import { config, acct } from '../config.js';
import { runtime } from '../bootstrap.js';
import { log } from '../log.js';
import { listCoins, getCoin, listTrades, listEngineMoves, getStats } from '../market.js';
import { platformToken, getPlatform } from '../token.js';
import { dashboardPage } from './views/dashboard.js';
import { listPairs, tokenInfo } from '../pairs.js';
import { landingPage } from './views/landing.js';
import { boardPage, coinPage, launchPage, notFoundPage } from './views/app.js';
import { docsPage } from './views/docs.js';

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// Values every page needs. Program details only once the on-chain config exists.
function siteInfo() {
  const site = { cluster: config.cluster };
  if (runtime.configReady && runtime.programId) {
    site.programId = runtime.programId.toBase58();
    site.programLink = acct(site.programId).explorer;
  }
  return site;
}

export function pagesRouter() {
  const router = express.Router();
  const render = (fn) => async (req, res, next) => {
    try {
      const html = await fn(req, res);
      if (html !== undefined) res.type('html').send(html);
    } catch (e) {
      log.warn(`page ${req.path}: ${e.message}`);
      next(e);
    }
  };

  router.get('/', render(async () => {
    const [token, stats] = await Promise.all([platformToken(), runtime.configReady ? getStats() : null]);
    return landingPage({ site: siteInfo(), token, stats });
  }));

  router.get('/app', render(async () => {
    const coins = runtime.configReady ? await listCoins({ limit: 60 }) : [];
    return boardPage({ site: siteInfo(), coins, ready: runtime.configReady });
  }));

  router.get('/app/launch', render(async (req, res) => {
    if (!runtime.configReady) return res.redirect('/app');
    const pairs = runtime.configReady ? await listPairs().catch(() => []) : [];
    const solIcon = pairs.length ? (await tokenInfo('So11111111111111111111111111111111111111112').catch(() => null))?.icon : null;
    return launchPage({ site: siteInfo(), pairs, solIcon });
  }));

  router.get('/app/:mint', render(async (req, res) => {
    const site = siteInfo();
    const data = runtime.configReady && MINT_RE.test(req.params.mint) ? await getCoin(req.params.mint) : null;
    if (!data) return res.status(404).type('html').send(notFoundPage({ site }));
    const [trades, moves] = await Promise.all([listTrades(req.params.mint, 30), listEngineMoves(req.params.mint, 30)]);
    return coinPage({ site, data, trades, moves });
  }));

  router.get('/dashboard', render(async () => {
    const p = getPlatform();
    const m = p ? await p.moves(100).catch(() => null) : null;
    const engine = m ? { ca: m.ca, wallet: m.wallet?.toBase58 ? m.wallet.toBase58() : String(m.wallet), pool: m.pool ? String(m.pool?.toBase58 ? m.pool.toBase58() : m.pool) : null, totals: Object.fromEntries(Object.entries(m.totals).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])), moves: m.moves.map((x) => ({ kind: x.kind, sol: String(x.sol), tokens: String(x.tokens), at: x.at, sig: x.sig })) } : null;
    return dashboardPage({ site: siteInfo(), token: await platformToken(), engine });
  }));
  router.get('/docs', render(async () => docsPage({ site: siteInfo(), token: await platformToken() })));

  router.use((req, res) => res.status(404).type('html').send(notFoundPage({ site: siteInfo() })));
  return router;
}
