// The private launch page. Ported from the owner's shortflare admin.js (same actions, same rules):
//   Dry run        gets the CA and proves the launch would work. Sends nothing.
//   Launch         needs a dry run that passed in the last 15 minutes and the word LAUNCH.
//   Put CA on site turns the coin on: the site shows it and the loop starts. Until then the loop does not touch the wallet.
//   Take CA off    turns it back off. Start a new launch makes a fresh CA (for a relaunch).
// Adapted: storage goes through the app's storage (see index.js), the clock and fetch are injected for tests,
// and the dry run's outside checks are Lamport's (Relay cbBTC to BTC, Bitcoin Esplora) instead of Hyperliquid.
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

// Relay and Bitcoin endpoints the app needs right after launch.
const RELAY_API = 'https://api.relay.link';
const SOLANA_CHAIN_ID = 792703809;
const BITCOIN_CHAIN_ID = 8253038;
const CBBTC_MINT = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
const BTC_NATIVE = 'bc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqmql8k8';
const ESPLORA_TIP = 'https://mempool.space/api/blocks/tip/height';
const PROBE_BTC_RECIPIENT = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';

export function makeAdmin({ store, creds, wallet, conn, bases, fetch = globalThis.fetch, now = Date.now, prepare = realPrepare, launch = realLaunch, host, postLaunchNeed, btcRecipient, fees = null, galena = null }) {
  let busy = false;
  const fails = { n: 0, until: 0 };

  async function status() {
    const s = await store.getState();
    return {
      wallet: wallet.publicKey.toBase58(), balance: sol(await conn.getBalance(wallet.publicKey)),
      token: { name: COIN.name, symbol: COIN.symbol, description: COIN.description, devBuy: COIN.devBuyPercent },
      launch: s.launch ? { mint: s.launch.mint, status: s.launch.status, signature: s.launch.signature || null, uri: s.launch.uri || null, dryOk: Boolean(s.launch.dryOkAt && now() - new Date(s.launch.dryOkAt).getTime() < DRY_RUN_GOOD_FOR) } : null,
      activeCa: s.activeCa || null,
      topups: s.topupsPaused ? 'paused' : 'on',
      ...(await afterLaunch()),
    };
  }

  // SOL the app needs once the coin is on: Solana side setup plus Bitcoin stamps per day. Left out when unknown.
  async function afterLaunch() {
    if (typeof postLaunchNeed !== 'function') return {};
    let n = null;
    try { n = await postLaunchNeed(); } catch { n = null; }
    if (!n || n.setupLamports == null || n.perDayLamports == null) return {};
    return { afterLaunch: { setup: sol(BigInt(n.setupLamports)), perDay: sol(BigInt(n.perDayLamports)) } };
  }

  // Extra checks for the dry run: the two outside services the app needs right after launch.
  async function loopChecks(say) {
    try {
      const r = await fetch(RELAY_API + '/quote', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ user: wallet.publicKey.toBase58(), recipient: ((typeof btcRecipient === 'function' && btcRecipient()) || PROBE_BTC_RECIPIENT), originChainId: SOLANA_CHAIN_ID, destinationChainId: BITCOIN_CHAIN_ID, originCurrency: CBBTC_MINT, destinationCurrency: BTC_NATIVE, amount: '100000', tradeType: 'EXACT_INPUT' }),
      });
      const q = await r.json().catch(() => null);
      if (!r.ok || !q?.details?.currencyOut) throw new Error(String(q?.message || r.status));
      say('bridge    Relay is open, 0.001 cbBTC would arrive as ' + q.details.currencyOut.amountFormatted + ' BTC');
    } catch (e) { say('bridge    PROBLEM: Relay did not give a cbBTC to BTC quote (' + (e?.message || e) + ')'); }
    try {
      const r = await fetch(ESPLORA_TIP, { signal: AbortSignal.timeout(10_000) });
      const h = Number((await r.text()).trim());
      if (!r.ok || !Number.isInteger(h) || h <= 0) throw new Error(String(r.status));
      say('bitcoin   Esplora answers, tip height ' + h);
    } catch (e) { say('bitcoin   PROBLEM: Esplora did not answer (' + (e?.message || e) + ')'); }
  }

  async function act(body) {
    const lines = []; const say = (m) => lines.push(String(m));
    const s = await store.getState();
    switch (body.action) {
      case 'status': break;
      case 'dryrun': {
        await prepare({ conn, wallet, store, say, bases, fetch, ...(host ? { host } : {}) });
        await loopChecks(say);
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
        say('The CA is on the site and the loop is starting: ' + s.launch.mint);
        break;
      }
      case 'deactivate': {
        await store.setState({ activeCa: null });
        say('The CA is off the site. The loop stops at the end of its current pass and leaves the wallet alone.');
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
        // Pause the Bitcoin top ups first, so the claimed SOL stays in the wallet until the owner says otherwise.
        await store.setState({ topupsPaused: true });
        say('Bitcoin top ups are paused. The claimed SOL stays in the dev wallet.');
        const F = fees || (await import('./fees.js'));
        const r = await F.claimFees({ conn, wallet, mint: new PublicKey(mint), say });
        say('Claimed ' + sol(r.lamports) + ' into the dev wallet in ' + r.sigs.length + ' transaction' + (r.sigs.length === 1 ? '' : 's') + '.');
        break;
      }
      case 'topups-off': {
        await store.setState({ topupsPaused: true });
        say('Bitcoin top ups are paused. The app will not swap any SOL to BTC. A swap that is already on its way still finishes.');
        break;
      }
      case 'topups-on': {
        await store.setState({ topupsPaused: false });
        say('Bitcoin top ups are on. The app swaps SOL from the dev wallet to BTC when the Bitcoin wallet runs low.');
        break;
      }
      case 'galena-check': {
        if (!galena) throw new Error('not available here');
        await (await galena()).check(say);
        say('This was a check. Nothing was deleted.');
        break;
      }
      case 'galena-delete': {
        if (body.confirm !== 'DELETE GALENA') throw new Error('type DELETE GALENA to delete');
        if (!galena) throw new Error('not available here');
        await (await galena()).wipe(say);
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
