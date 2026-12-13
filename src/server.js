import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiRouter } from './api.js';
import { pagesRouter } from './web/pages.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function createServer({ platform = null, launchPage = null } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.set('Pragma', 'no-cache');
    next();
  });
  app.use('/api', apiRouter({ platform }));
  // the private launch page (src/launchpage) for Gimbal's own token
  if (launchPage) app.use(launchPage.router);
  app.use('/assets', express.static(path.join(root, 'public'), { index: false, redirect: false, etag: false, lastModified: false }));
  app.get('/favicon.ico', (req, res) => res.sendFile(path.join(root, 'public', 'img', 'favicon.ico')));
  // three.js is served from the installed package so the version stays pinned in package.json.
  const threeBuild = path.join(root, 'node_modules/three/build');
  for (const file of ['three.module.js', 'three.core.js']) {
    app.get(`/vendor/three/${file}`, (req, res) => res.type('text/javascript').sendFile(path.join(threeBuild, file)));
  }
  app.use(pagesRouter());
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(500).type('text').send('Something went wrong.');
  });
  return app;
}
