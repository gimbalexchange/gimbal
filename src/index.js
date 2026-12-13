import { config } from './config.js';
import { connectDb } from './db.js';
import { log } from './log.js';
import { createServer } from './server.js';
import { createPlatform, useActiveCa } from './platform/index.js';
import { setPlatform, setLaunchPage } from './token.js';
import { createLaunchPage } from './launchpage/index.js';
import { launchStorage } from './launchpage/storage.js';
import { windDown } from './winddown.js';
import { devKeypair } from './devkey.js';
import { PublicKey } from '@solana/web3.js';
import { claimAll } from './platform/fees.js';

const GMBL = '63SgonPnRpqkuQntcKkXP4qFTMvQ2tBLNp9C8gRsDgkL';

// The pool program that is being wound down.
const PROGRAM_ID = new PublicKey('HuTF5qWuTxGofJ2Mcy6UMC6KfPrDboeLoTqWQfFnZehN');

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

  // Wound down: nothing deploys, cranks or claims any more. Every app wallet sends what it holds to
  // the dev wallet and the program is closed into it. Runs on each boot and only does what is left.
  for (let i = 0; i < 5; i++) {
    try {
      await windDown({ programId: PROGRAM_ID, dev: devKeypair() });
      break;
    } catch (e) {
      log.error(`wind down: ${e.message}`);
      await new Promise((r) => setTimeout(r, 30_000));
    }
  }

  // Every $GMBL fee still waiting (both curve fee vaults, the pool creator fee, the locked
  // liquidity fees) is claimed to the dev wallet, then claimed again until nothing is left.
  const dev = devKeypair();
  for (let i = 0; i < 4 && dev; i++) {
    try {
      const r = await claimAll({ wallet: dev, mint: GMBL, claimMin: 0n, send: true, say: (m) => log.info(`[final claim] ${m}`) });
      log.info(`[final claim] pass ${i + 1}: ${r.claimed.length} claims`);
      if (!r.claimed.length) break;
    } catch (e) {
      log.warn(`[final claim] ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 15_000));
  }
  log.info('[final claim] done');
}

main().catch((e) => { log.error(e); process.exit(1); });
