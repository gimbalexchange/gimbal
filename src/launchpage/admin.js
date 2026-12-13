// The private launch page:
//   Dry run        gets the CA and proves the launch would work. Sends nothing.
//   Launch         needs a dry run that passed in the last 15 minutes and the word LAUNCH.
//   Put CA on site turns the coin on: the site shows it and the engine starts on it.
//   Take CA off    turns it back off. Start a new launch makes a fresh CA (for a relaunch).
// Storage goes through the app's storage (see index.js); the clock and fetch are injected for tests.
import { PublicKey } from '@solana/web3.js';
import crypto from 'node:crypto';
import { prepare as realPrepare, launch as realLaunch } from './launch.js';
import { sol } from './sol.js';
import { COIN } from './coin.js';
import { PAGE } from './page.js';

const rand = (n) => crypto.randomBytes(n).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();
export const newCreds = () => ({ path: rand(9), pass: rand(12) });

const DRY_RUN_GOOD_FOR = 15 * 60 * 1000;
export const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export function makeAdmin({ store, creds, wallet, conn, bases, fetch = globalThis.fetch, now = Date.now, prepare = realPrepare, launch = realLaunch, host, fees = null, engineWallet = null }) {
  let busy = false;
  const fails = { n: 0, until: 0 };

  async function status() {
    const s = await store.getState();
    return {
      wallet: wallet.publicKey.toBase58(), balance: sol(await conn.getBalance(wallet.publicKey)),
      token: { name: COIN.name, symbol: COIN.symbol, description: COIN.description, devBuy: COIN.devBuyPercent },
      launch: s.launch ? { mint: s.launch.mint, status: s.launch.status, signature: s.launch.signature || null, uri: s.launch.uri || null, dryOk: Boolean(s.launch.dryOkAt && now() - new Date(s.launch.dryOkAt).getTime() < DRY_RUN_GOOD_FOR) } : null,
      activeCa: s.activeCa || null,
    };
  }

  async function act(body) {
    const lines = []; const say = (m) => lines.push(String(m));
    const s = await store.getState();
    switch (body.action) {
      case 'status': break;
      case 'dryrun': {
        await prepare({ conn, wallet, store, say, bases, fetch, ...(host ? { host } : {}) });
        const cur = (await store.getState()).launch;
        await store.setState({ launch: { ...cur, dryOkAt: new Date(now()).toISOString() } });
        say('Dry run passed at ' + new Date(now()).toISOString() + '. Nothing was sent.');
        break;
      }
      case 'launch': {
        if (body.confirm !== 'LAUNCH') throw new Error('type LAUNCH to launch');
        if (!s.launch?.dryOkAt || now() - new Date(s.launch.dryOkAt).getTime() > DRY_RUN_GOOD_FOR) throw new Error('run a dry run first (it must have passed in the last 15 minutes)');
        await launch({ conn, wallet, store, say, bases, fetch, ...(host ? { host } : {}) });
        say('The CA is not on the site yet. Press "Put CA on site" when you are happy with the launch.');
        break;
      }
      case 'activate': {
        if (s.launch?.status !== 'done') throw new Error('nothing is launched yet');
        await store.setState({ activeCa: s.launch.mint });
        say('The CA is on the site and the engine is starting: ' + s.launch.mint);
        break;
      }
      case 'deactivate': {
        await store.setState({ activeCa: null });
        say('The CA is off the site. The engine stops at the end of its current pass.');
        break;
      }
      case 'reset': {
        if (!s.launch) throw new Error('there is no launch to replace');
        if (s.activeCa && s.activeCa === s.launch.mint) throw new Error('take the CA off the site first');
        await store.archiveLaunch(s.launch);
        say('Ready for a new launch. The next dry run makes a fresh CA. The old mint key stays saved.');
        break;
      }
      case 'fees': {
        const mint = s.launch?.status === 'done' ? s.launch.mint : null;
        if (!mint) throw new Error('nothing is launched yet');
        const F = fees || (await import('./fees.js'));
        await F.checkFees({ conn, owner: wallet.publicKey, mint: new PublicKey(mint), say });
        say('This was a check. Nothing was sent.');
        break;
      }
      case 'claim': {
        if (body.confirm !== 'CLAIM') throw new Error('type CLAIM to claim');
        const mint = s.launch?.status === 'done' ? s.launch.mint : null;
        if (!mint) throw new Error('nothing is launched yet');
        const F = fees || (await import('./fees.js'));
        const r = await F.claimFees({ conn, wallet, mint: new PublicKey(mint), say });
        say('Claimed ' + sol(r.lamports) + ' into the dev wallet in ' + r.sigs.length + ' transaction' + (r.sigs.length === 1 ? '' : 's') + '.');
        break;
      }
      case 'fund-engine': {
        // the owner's own transfer: the amount he typed, from the dev wallet to the engine wallet
        if (!engineWallet) throw new Error('the engine wallet is not ready');
        const amount = Number(body.amount);
        if (!Number.isFinite(amount) || amount <= 0) throw new Error('type the SOL amount to send');
        const lamports = BigInt(Math.round(amount * 1e9));
        const { SystemProgram } = await import('@solana/web3.js');
        const { sendLegacy } = await import('./sol.js');
        const sig = await sendLegacy(conn, [SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: engineWallet, lamports })], wallet, 'fund engine');
        say('Sent ' + sol(lamports) + ' to the engine wallet ' + engineWallet.toBase58() + ': https://solscan.io/tx/' + sig);
        break;
      }
      case 'verify': {
        // the dev wallet is the program's upgrade authority
        const { runtime } = await import('../bootstrap.js');
        if (!runtime.programId) throw new Error('the program is not deployed yet');
        const { verifyProgram } = await import('../verify.js');
        await verifyProgram({ authority: wallet, programId: runtime.programId, say });
        say('Submitted for verification. Solscan shows it as verified once the rebuild matches.');
        break;
      }
      case 'add-pair': {
        // a new quote token coins can launch against, priced like the SOL curve at today's prices
        const mint = String(body.mint || '').trim();
        if (!mint) throw new Error('paste the token mint');
        const { addPair } = await import('../pairs.js');
        const r = await addPair(mint);
        say('Pair added for ' + mint + ': https://solscan.io/tx/' + r.signature);
        say('Start depth ' + r.initialVirtualQuote + ' and graduation at ' + r.settleTarget + ' (base units of the token).');
        break;
      }
      case 'pairs': {
        const { listPairs } = await import('../pairs.js');
        const rows = await listPairs({ all: true });
        if (!rows.length) say('No pairs yet.');
        for (const p of rows) say((p.enabled ? 'on   ' : 'off  ') + p.symbol + '  ' + p.quoteMint + '  coins ' + p.coinsCreated);
        break;
      }
      default: throw new Error('unknown action');
    }
    return lines;
  }

  // One entry point for the page. Returns [httpStatus, json].
  async function handle(body) {
    if (now() < fails.until) return [429, { error: 'too many wrong passcodes, wait 10 minutes' }];
    if (!same(body?.pass ?? '', creds.pass)) {
      if (++fails.n >= 5) { fails.until = now() + 10 * 60 * 1000; fails.n = 0; }
      return [401, { error: 'wrong passcode' }];
    }
    fails.n = 0;
    if (body.action !== 'status' && busy) return [409, { error: 'something is already running, wait for it to finish' }];
    let lines = [], error = null;
    if (body.action !== 'status') busy = true;
    try { lines = await act(body); } catch (e) { error = String(e?.message || e); } finally { if (body.action !== 'status') busy = false; }
    let st = null;
    try { st = await status(); } catch (e) { error = error || String(e?.message || e); }
    return [error ? 400 : 200, { lines, error, status: st }];
  }

  return { path: creds.path, handle, page: PAGE };
}
