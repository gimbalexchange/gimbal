import express from 'express';
import { config, acct } from '../config.js';
import { runtime } from '../bootstrap.js';
import { log } from '../log.js';
import { listCoins, getCoin, listTrades, listEngineMoves, getStats } from '../market.js';
import { platformToken } from '../token.js';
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
    return launchPage({ site: siteInfo() });
  }));

  router.get('/app/:mint', render(async (req, res) => {
    const site = siteInfo();
    const data = runtime.configReady && MINT_RE.test(req.params.mint) ? await getCoin(req.params.mint) : null;
    if (!data) return res.status(404).type('html').send(notFoundPage({ site }));
    const [trades, moves] = await Promise.all([listTrades(req.params.mint, 30), listEngineMoves(req.params.mint, 30)]);
    return coinPage({ site, data, trades, moves });
  }));

  router.get('/docs', render(async () => docsPage({ site: siteInfo(), token: await platformToken() })));

  router.use((req, res) => res.status(404).type('html').send(notFoundPage({ site: siteInfo() })));
  return router;
}
