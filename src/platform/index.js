// Gimbal's own token: the private launch page, the fee flow and the token engine, wired together.
//
//   fee wallet     role "fee" in lp_wallets. Launches the token on LaunchLab (creator and platform admin),
//                  so every fee the token earns is claimed into it. Made once, insert only, backed up;
//                  its private key is printed once in the logs when it is made and can be exported from the page.
//   engine wallet  role "token-engine". Holds the engine's SOL, coin and liquidity.
//   launch page    a random path and passcode, inserted once into lp_platform and printed on every boot.
//
// The fee flow and the engine only run while the launched token is live: its CA is on the site
// (page button) or TOKEN_CA is set to it.
import crypto from 'node:crypto';
import express from 'express';
import bs58 from 'bs58';
import { devKeypair } from '../devkey.js';
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { sendSigned } from '../send.js';
import { config, explorer } from '../config.js';
import { db } from '../db.js';
import { withRpc } from '../rpc.js';
import { walletFor, importWallet } from '../wallets.js';
import { createStore } from './store.js';
import { createEngine } from './engine.js';
import { createChain } from './chain.js';
import { createVenue } from './venues.js';
import { createFlow } from './flow.js';
import { claimAll } from './fees.js';
import { prepare, launch, launchNeed, tokenMeta, sol } from './launch.js';
import { COIN } from './coin.js';
import { FEE_RULES, big } from './strategy.js';
import { PAGE } from './page.js';

const NS = 'launch';
const DRY_RUN_GOOD_FOR = 15 * 60 * 1000;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const rand = (n) => crypto.randomBytes(n).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The owner's one time funding of the engine from the dev wallet (asked for: 5 SOL).
const SEED_LAMPORTS = 5_000_000_000n;
let externalActiveCa = null;
export function useActiveCa(fn) { externalActiveCa = fn; }

export async function createPlatform({ log }) {
  const store = createStore(db.platform);
  const say = (m) => log.info(m);

  // wallets: made once, never replaced
  // DEV_PRIVATE_KEY, when set, is the fee wallet: it launches the token and receives its fees.
  // Without it the app's own fee wallet is used (made once, never replaced).
  const dev = devKeypair();
  const fee = dev ? { kp: dev, created: false } : await walletFor('fee');
  if (fee.created) say(`FEE WALLET ${fee.kp.publicKey.toBase58()} private key (printed this once, also exportable from the launch page): ${bs58.encode(fee.kp.secretKey)}`);
  const feeWallet = fee.kp;
  const engineWallet = (await walletFor('token-engine')).kp;
  say(`fee wallet    ${feeWallet.publicKey.toBase58()}`);
  say(`engine wallet ${engineWallet.publicKey.toBase58()}`);

  // launch page path and passcode, inserted once
  await store.kvInsert(NS, 'page', { path: rand(9), pass: rand(12) });
  const creds = await store.kvGet(NS, 'page');
  const host = process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${config.port}`;

  const launchStore = {
    async getState() { return { launch: null, activeCa: null, ...((await store.kvGet(NS, 'state')) || {}) }; },
    async setState(patch) { await store.kvSet(NS, 'state', { ...(await this.getState()), ...patch }); },
    async saveMintKey(kp) { await importWallet(`mint:${kp.publicKey.toBase58()}`, kp); },
    async getMintKey(mint) {
      const row = await db.wallets.findOne({ role: `mint:${mint}` });
      return row ? Keypair.fromSecretKey(bs58.decode(row.secretKey)) : null;
    },
  };

  async function liveMint() {
    // the CA put on the site from the launch page (src/launchpage) is the token the engine works on
    const onSite = externalActiveCa ? await externalActiveCa().catch(() => null) : null;
    if (onSite) return onSite;
    const s = await launchStore.getState();
    const mint = s.launch?.status === 'done' ? s.launch.mint : null;
    return mint && (s.activeCa === mint || config.tokenCa === mint) ? mint : null;
  }

  // engine and flow, made once the token is live
  let engine = null, flow = null, engineMint = null;
  function ensure(mint) {
    if (engineMint === mint) return;
    const venue = createVenue({ mint, owner: engineWallet.publicKey });
    const chain = createChain({ keypair: engineWallet, mint });
    engine = createEngine({ store, chain, venue, recycles: true, log: say });
    flow = createFlow({ store, feeWallet, engineWallet: engineWallet.publicKey, mint, engine, log: say });
    engineMint = mint;
  }

  function loop(name, everyMs, fn) {
    const run = async () => {
      try {
        const mint = await liveMint();
        if (mint) { ensure(mint); await fn(); }
      } catch (e) { log.warn(`${name}: ${String(e?.message || e).slice(0, 200)}`); }
      setTimeout(run, everyMs);
    };
    setTimeout(run, everyMs);
  }

  // Until the token is launched, the fee wallet needs the launch cost.
  async function fundingNotice() {
    for (;;) {
      const s = await launchStore.getState().catch(() => null);
      if (s?.launch?.status === 'done') return;
      try {
        const need = launchNeed();
        const have = BigInt(await withRpc((c) => c.getBalance(feeWallet.publicKey), { label: 'feeBalance' }));
        if (have < need) say(`FUND FEE WALLET ${feeWallet.publicKey.toBase58()} with ${sol(need - have)} (needs ${sol(need)} to launch $${COIN.symbol} with its ${COIN.devBuyPercent}% first buy, has ${sol(have)}) ${explorer('account', feeWallet.publicKey.toBase58())}`);
      } catch (e) { log.warn(`fee wallet balance: ${e.message}`); }
      await wait(60_000);
    }
  }

  // Sent once, as soon as the token is live; recorded insert only, so it never repeats.
  async function seed() {
    if (!dev || !(await liveMint())) return;
    if (!(await store.kvInsert('engine-seed', 'seeded', { lamports: String(SEED_LAMPORTS), at: new Date().toISOString() }))) return;
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: feeWallet.publicKey, toPubkey: engineWallet.publicKey, lamports: Number(SEED_LAMPORTS) }));
    const sig = await sendSigned(tx, [feeWallet], 'seed engine');
    say(`engine funded with ${sol(SEED_LAMPORTS)} from the dev wallet ${explorer('tx', sig)}`);
  }

  function start() {
    // the token engine only trades when ENGINE_ON=1
    if (config.engineOn) {
      loop('engine seed', 30_000, () => seed());
      loop('token engine', config.engineTickMs, () => engine.tick());
      loop('token engine beat', config.engineBeatMs, () => engine.beatTick());
      loop('token engine slow', config.engineSlowMs, () => engine.slowTick());
    }
    if (config.autoClaim) {
      loop('fee claims', config.feeClaimMs, () => flow.pass());
      loop('fee recycle', config.feeRecycleMs, () => flow.recycle());
    }
    fundingNotice();
  }

  // ---------------------------------------------------------------- the page's actions
  const fails = { n: 0, until: 0 };
  let busy = false;
  const balanceOf = async (pk) => sol(await withRpc((c) => c.getBalance(pk), { label: 'balance' }));

  async function status() {
    const s = await launchStore.getState();
    const L = s.launch;
    const live = await liveMint();
    if (live) ensure(live);
    const f = flow ? await flow.status({ entries: 0 }) : null;
    const e = engine ? await engine.status({ moves: 0 }) : null;
    return {
      token: { name: COIN.name, symbol: COIN.symbol, devBuy: COIN.devBuyPercent },
      feeWallet: feeWallet.publicKey.toBase58(), feeBalance: await balanceOf(feeWallet.publicKey),
      engineWallet: engineWallet.publicKey.toBase58(), engineBalance: await balanceOf(engineWallet.publicKey),
      explorerSuffix: explorer('account', 'x').split('/account/x')[1] || '',
      launchNeed: sol(launchNeed()),
      launch: L ? { mint: L.mint, status: L.status, signature: L.signature || null, dryOk: Boolean(L.dryOkAt && Date.now() - new Date(L.dryOkAt).getTime() < DRY_RUN_GOOD_FOR) } : null,
      activeCa: s.activeCa || null,
      flow: f ? { moved: sol(f.moved), cap: sol(f.cap), keepUsd: f.keepUsd, stopped: f.stopped } : { moved: sol(0), cap: sol(FEE_RULES.capLamports), keepUsd: FEE_RULES.keepUsd, stopped: false },
      engine: e ? { started: e.started, paused: e.paused, venue: e.venue } : null,
    };
  }

  function readImage(dataUrl) {
    const m = /^data:([a-z/]+);base64,(.+)$/.exec(String(dataUrl || ''));
    if (!m || !IMAGE_TYPES.includes(m[1])) throw new Error('the image must be a PNG, JPEG, WEBP or GIF');
    const bytes = Buffer.from(m[2], 'base64');
    if (bytes.length > 100_000) throw new Error(`the image is ${bytes.length} bytes, it can be up to 100 KB`);
    return { bytes, type: m[1] };
  }

  async function act(body, lines) {
    const out = (m) => lines.push(String(m));
    const s = await launchStore.getState();
    const mint = s.launch?.status === 'done' ? s.launch.mint : null;
    switch (body.action) {
      case 'status': return;
      case 'dryrun': {
        const image = body.image ? readImage(body.image) : null;
        if (image) await launchStore.setState({ image: { type: image.type, data: image.bytes.toString('base64') } });
        await prepare({ wallet: feeWallet, store: launchStore, say: out, image, selfBase: host });
        const cur = (await launchStore.getState()).launch;
        await launchStore.setState({ launch: { ...cur, dryOkAt: new Date().toISOString() } });
        out('Dry run passed. Nothing was sent.');
        return;
      }
      case 'launch': {
        if (body.confirm !== 'LAUNCH') throw new Error('type LAUNCH to launch');
        if (!s.launch?.dryOkAt || Date.now() - new Date(s.launch.dryOkAt).getTime() > DRY_RUN_GOOD_FOR) throw new Error('run a dry run first (it must have passed in the last 15 minutes)');
        await launch({ wallet: feeWallet, store: launchStore, say: out, selfBase: host });
        out('The CA is not on the site yet. Press "Put CA on site" when you are happy with the launch.');
        return;
      }
      case 'activate': {
        if (!mint) throw new Error('nothing is launched yet');
        await launchStore.setState({ activeCa: mint });
        out(`The CA is on the site. Fee claims and the engine are running for ${mint}.`);
        return;
      }
      case 'deactivate': {
        await launchStore.setState({ activeCa: null });
        out('The CA is off the site. Fee claims and the engine stop after their current pass.');
        return;
      }
      case 'reset': {
        if (!s.launch) throw new Error('there is no launch to replace');
        if (s.activeCa && s.activeCa === s.launch.mint) throw new Error('take the CA off the site first');
        await launchStore.setState({ launch: null, image: null, pastLaunches: [...(s.pastLaunches || []), { ...s.launch, archived: new Date().toISOString() }] });
        out('Ready for a new launch. The next dry run makes a fresh CA. The old mint key stays saved.');
        return;
      }
      case 'fees': {
        if (!mint) throw new Error('nothing is launched yet');
        const r = await claimAll({ wallet: feeWallet, mint, claimMin: 0n, send: false, say: out });
        out(`Waiting to be claimed: ${sol(r.waiting)}. This was a check, nothing was sent.`);
        return;
      }
      case 'claim': {
        if (body.confirm !== 'CLAIM') throw new Error('type CLAIM to claim');
        if (!mint) throw new Error('nothing is launched yet');
        const r = await claimAll({ wallet: feeWallet, mint, claimMin: FEE_RULES.claimMin, send: true, say: out });
        out(`Claimed ${sol(r.claimed.reduce((a, c) => a + big(c.lamports), 0n))} into the fee wallet in ${r.claimed.length} transaction${r.claimed.length === 1 ? '' : 's'}.`);
        return;
      }
      case 'export': {
        if (body.confirm !== 'EXPORT') throw new Error('type EXPORT to show the key');
        if (dev) throw new Error('the fee wallet is your dev wallet, its key stays in DEV_PRIVATE_KEY');
        out(`Fee wallet ${feeWallet.publicKey.toBase58()}`);
        out(`Private key (base58, imports into Phantom or Solflare): ${bs58.encode(feeWallet.secretKey)}`);
        return;
      }
      case 'engine-pause':
      case 'engine-resume': {
        if (!engine) throw new Error('the engine starts once the token is live');
        out(`engine ${(await engine.pause(body.action === 'engine-pause')) ? 'paused' : 'running'}`);
        return;
      }
      default: throw new Error('unknown action');
    }
  }

  async function handle(body) {
    if (Date.now() < fails.until) return [429, { error: 'too many wrong passcodes, wait 10 minutes' }];
    if (!same(body?.pass ?? '', creds.pass)) {
      if (++fails.n >= 5) { fails.until = Date.now() + 10 * 60 * 1000; fails.n = 0; }
      return [401, { error: 'wrong passcode' }];
    }
    fails.n = 0;
    const exclusive = body.action !== 'status';
    if (exclusive && busy) return [409, { error: 'something is already running, wait for it to finish' }];
    const lines = [];
    let error = null;
    if (exclusive) busy = true;
    try { await act(body, lines); } catch (e) { error = String(e?.message || e); } finally { if (exclusive) busy = false; }
    let st = null;
    try { st = await status(); } catch (e) { error = error || String(e?.message || e); }
    return [error ? 400 : 200, { lines, error, status: st }];
  }

  const router = express.Router();
  // the token's image and details, for clusters where they are not on Arweave
  router.get('/token.png', async (req, res, next) => {
    const img = (await launchStore.getState()).image;
    if (!img) return next();
    res.type(img.type).send(Buffer.from(img.data, 'base64'));
  });
  router.get('/token.json', async (req, res, next) => {
    const s = await launchStore.getState();
    if (!s.image) return next();
    res.json(tokenMeta(s.launch?.imageUrl || `${host}/token.png`));
  });
  router.get(`/${creds.path}`, (req, res) => res.set('X-Robots-Tag', 'noindex, nofollow').type('html').send(PAGE));
  router.post(`/${creds.path}/do`, express.json({ limit: '200kb' }), async (req, res) => {
    const [code, json] = await handle(req.body);
    res.status(code).json(json);
  });

  // What the site shows for the token: its CA (when TOKEN_CA is not set) and the engine's moves.
  async function siteToken() {
    const ca = await liveMint();
    if (!ca) return null;
    ensure(ca);
    const t = (await engine.status({ moves: 0 })).totals;
    return { ca, engine: { catches: t.catches, releases: t.releases, burned: Number(big(t.burned)) / 1e6 } };
  }

  async function moves(limit = 50) {
    const ca = await liveMint();
    if (!ca) return null;
    ensure(ca);
    const e = await engine.status({ moves: limit });
    return { ca, wallet: e.wallet, venue: e.venue, pool: e.pool, totals: e.totals, moves: e.moves.filter((m) => m.status !== 'failed' && m.status !== 'dropped') };
  }

  return { router, start, status, siteToken, moves, feeWallet: feeWallet.publicKey, engineWallet: engineWallet.publicKey, path: creds.path, pass: creds.pass, liveMint };
}

