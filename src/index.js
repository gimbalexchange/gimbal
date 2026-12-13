import { config } from './config.js';
import { connectDb } from './db.js';
import { log } from './log.js';
import { createServer } from './server.js';
import { boot, runtime } from './bootstrap.js';
import { startIndexer } from './indexer.js';
import { startCrank } from './crank.js';
import { startTreasury } from './treasury.js';
import { createPlatform, useActiveCa } from './platform/index.js';
import { setPlatform, setLaunchPage } from './token.js';
import { createLaunchPage } from './launchpage/index.js';
import { launchStorage } from './launchpage/storage.js';
import { ensureDefaultPairs } from './pairs.js';

async function main() {
  await connectDb();
  // Gimbal's own token: launch page, fee claims and its engine (src/platform). Needs no program.
  const platform = await createPlatform({ log });
  setPlatform(platform);
  // Listens immediately; config dependent routes and page sections appear once boot completes.
  const launchPage = createLaunchPage({ config: { devPrivateKey: config.devPrivateKey, solanaRpcUrl: config.rpcUrls[0], siteUrl: 'https://gimbal.exchange' }, storage: launchStorage(), engineWallet: platform.engineWallet, log: (l) => log.info(String(l)) });
  createServer({ platform, launchPage }).listen(config.port, () => log.info(`Gimbal on :${config.port}`));
  platform.start();
  await launchPage.init();
  setLaunchPage(launchPage);
  useActiveCa(() => launchPage.activeCa());

  for (;;) {
    try {
      await boot();
      break;
    } catch (e) {
      log.error(`boot: ${e.message}`);
      await new Promise((r) => setTimeout(r, config.fundingPollMs));
    }
  }
  startIndexer(runtime.programId);
  startCrank();
  startTreasury();
  // the pair list goes on chain once the program has the pair instructions; checked again every hour
  const pairsLoop = () => ensureDefaultPairs().catch((e) => log.warn(`pairs: ${e.message}`)).finally(() => setTimeout(pairsLoop, 3600_000));
  pairsLoop();
  log.info('Gimbal indexer, crank and treasury running');
}

main().catch((e) => { log.error(e); process.exit(1); });
