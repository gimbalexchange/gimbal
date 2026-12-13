// The platform token engine: an autonomous market maker for Gimbal's own token, run the way the
// Merkle engine runs. It trades on the token's Raydium LaunchLab curve before bonding and on its
// Raydium CPMM pool after. It is filled from the fees the token earns (see flow.js) and starts
// trading once it holds 5 SOL. Every move is recorded with its transaction.
//
//   beat       alternating buys and sells on a steady clock the budget can afford, each its own transaction
//   catch      a sell knocks the price down 1.5% within 15s: buy back up to half of it
//   release    a buy lifts the price 1.5%+ and the engine is mostly in the coin: sell up to half of it
//   burn       20% of every refill buys the coin and burns it in the same transaction
//   drip       a chart quiet for 2 minutes gets a small buy
//   liquidity  30% of every refill is added to the CPMM pool (held until the token bonds)
//   recycle    the creator fee its own swaps paid is sent back to it from the fee wallet (flow.js)
//
// Store:
//   engine          state   { burnTank, liquidityBudget, lastBalance, paused, started, recycled, venue }
//   engine:moves    <time>  { kind, sig, sol, tokens, at, status, venue }
//   engine:totals   all     { volume, beats, catches, releases, drips, burns, burned, refills, refilled, liquidity, liquidityAdds, creatorFees, recycled }

import { RULES, splitRefill, floatOf, beatPlan, decide, big } from './strategy.js';

export const NS = 'engine', NS_MOVES = 'engine:moves', NS_TOTALS = 'engine:totals';
const ZERO_TOTALS = () => ({
  volume: 0n, beats: 0, catches: 0, releases: 0, drips: 0, burns: 0, burned: 0n, refills: 0, refilled: 0n,
  liquidity: 0n, liquidityAdds: 0, creatorFees: 0n, recycled: 0n,
});
const BLANK = () => ({ burnTank: 0n, liquidityBudget: 0n, lastBalance: null, paused: false, started: false, recycled: 0n, venue: null });

export function createEngine({ store, chain, venue, recycles = false, rules = RULES, log = () => {}, now = Date.now, keepHistoryMs = 60_000 }) {
  const say = (m) => { try { log(`[token engine] ${m}`); } catch { /* logging never stops the engine */ } };
  const history = [];
  let beatHeld = 0n, beatTokens = 0n, tokens = 0n, tokensAt = 0;
  let lastCatchAt = -Infinity, lastReleaseAt = -Infinity, lastChangeAt = 0, lastBeatAt = 0, beat = null;
  let feeBps = 25, creatorBps = 0;
  let pending = [];         // beats sent and not yet confirmed: { sig, key, volume }
  let seq = 0;
  let gate = Promise.resolve();
  // tick, slowTick and receive change the same state, so they never run at the same time
  function exclusive(fn) { const p = gate.then(fn, fn); gate = p.catch(() => {}); return p; }

  async function state() { return { ...BLANK(), ...((await store.kvGet(NS, 'state')) || {}) }; }
  async function save(s) { await store.kvSet(NS, 'state', s); }
  async function totals() { return { ...ZERO_TOTALS(), ...((await store.kvGet(NS_TOTALS, 'all')) || {}) }; }
  async function bump(f) { const t = await totals(); f(t); await store.kvSet(NS_TOTALS, 'all', t); }
  async function record(kind, sig, sol, toks, status = 'done') {
    const at = now(), key = `${String(at).padStart(15, '0')}:${String(seq++).padStart(6, '0')}`;
    await store.kvSet(NS_MOVES, key, { kind, sig, sol: big(sol), tokens: big(toks), at, status, venue: venue.kind() });
    return key;
  }
  // volume, and the creator fee that volume paid (owed back to the engine)
  const traded = (x, lamports) => {
    x.volume = big(x.volume) + big(lamports);
    x.creatorFees = big(x.creatorFees) + (big(lamports) * BigInt(Math.floor(creatorBps))) / 10_000n;
  };

  async function refreshTokens(force = false) {
    if (force || now() - tokensAt > 5_000) { tokens = big(await chain.tokenBalance()); tokensAt = now(); }
    return tokens;
  }

  // a refill is split between the burn tank, the liquidity budget and the float
  async function refill(s, lamports, source, sig = null) {
    const r = splitRefill(lamports, rules);
    s.burnTank = big(s.burnTank) + r.burn;
    s.liquidityBudget = big(s.liquidityBudget) + r.liquidity;
    await bump((t) => { t.refills++; t.refilled = big(t.refilled) + big(lamports); });
    await record('refill', sig, lamports, 0n);
    say(`refill ${lamports} lamports from ${source}`);
  }

  async function swap(side, amountIn, extra = []) {
    const q = await venue.swapIxs({ side, amountIn });
    const sig = await chain.send([...q.ixs, ...extra]);
    venue.applyLocal(side, amountIn, q.expectedOut);
    return { sig, out: q.expectedOut, minOut: q.minOut, q };
  }

  // the fast loop: watch the price, run burn, catch, release, drip and plan the beat
  function tick() { return exclusive(tickInner); }
  async function tickInner() {
    const s = await state();
    if (s.paused) return { paused: true };
    const st = await venue.state();
    if (!st) { beat = null; return { closed: true }; }   // between the curve and the pool while the token bonds
    if (s.venue !== st.venue) {
      // a new venue has its own price history
      if (s.venue) say(`now trading on ${st.venue}`);
      history.length = 0; beat = null; beatHeld = 0n; lastChangeAt = 0;
      s.venue = st.venue;
    }
    feeBps = st.feeBps; creatorBps = st.creatorBps || 0;
    const t = now(), last = history[history.length - 1];
    if (!last || last.solReserve !== st.solReserve) lastChangeAt = t;
    if (!lastChangeAt) lastChangeAt = t;
    history.push({ at: t, price: st.price, solReserve: st.solReserve });
    while (history.length && t - history[0].at > keepHistoryMs) history.shift();

    await settle();
    const balance = big(await chain.balance());
    // anything that arrived in the wallet since the last look, with nothing of ours in flight, is a refill
    if (s.lastBalance != null && !pending.length && balance - big(s.lastBalance) > 5_000_000n) await refill(s, balance - big(s.lastBalance), 'wallet');
    s.lastBalance = balance;

    if (!s.started) {
      if (balance < rules.startLamports) { beat = null; await save(s); return { waiting: true, balance }; }
      s.started = true;
      await record('start', null, balance, 0n);
      say(`holds ${balance} lamports, trading starts`);
    }

    // burning off: whatever sits in the tank goes back to the trading float
    if (!rules.burnShare && big(s.burnTank) > 0n) s.burnTank = 0n;
    const float = floatOf({ balance, burnTank: s.burnTank, liquidityBudget: s.liquidityBudget }, rules);
    const toks = await refreshTokens();
    const tokenValue = BigInt(Math.floor(Number(toks) * st.price));

    let did = null;
    try {
      // burn first: the tank is already set aside
      if (rules.burnShare > 0 && big(s.burnTank) >= rules.burnMin) {
        const amount = big(s.burnTank);
        const q = await venue.swapIxs({ side: 'buy', amountIn: amount });
        const sig = await chain.send([...q.ixs, chain.burnIx(q.minOut, q.coinAta, q.coinProgram)]);
        venue.applyLocal('buy', amount, q.expectedOut);
        s.burnTank = 0n;
        await record('burn', sig, amount, q.minOut);
        await bump((x) => { x.burns++; x.burned = big(x.burned) + q.minOut; traded(x, amount); });
        did = 'burn';
      } else {
        const d = decide({ history, nowMs: t, float, tokens: toks, tokenValue, lastCatchAt, lastReleaseAt, lastChangeAt }, rules);
        if (d && (d.kind === 'catch' || d.kind === 'drip')) {
          const r = await swap('buy', d.amount);
          await record(d.kind, r.sig, d.amount, r.out);
          await bump((x) => { x[d.kind === 'catch' ? 'catches' : 'drips']++; traded(x, d.amount); });
          if (d.kind === 'catch') lastCatchAt = t; else lastChangeAt = t;
          did = d.kind;
        } else if (d && d.kind === 'release') {
          const r = await swap('sell', d.amount);
          await record('release', r.sig, r.out, d.amount);
          await bump((x) => { x.releases++; traded(x, r.out); });
          lastReleaseAt = t; did = 'release';
        } else {
          beat = beatPlan({ float, feeBps: recycles ? Math.max(1, feeBps - creatorBps) : feeBps }, rules);
          beatTokens = toks;
        }
      }
    } catch (e) { say(`move failed: ${e.message}`); }
    if (did) { s.lastBalance = big(await chain.balance()); await refreshTokens(true); }
    await save(s);
    return { did, float, beat };
  }

  // beats are sent without waiting; settle() marks them done or failed later.
  // The beat clock runs on its own so slow reads never hold it up.
  let beating = false;
  async function beatTick() {
    if (beating || !beat) return null;
    const t = now();
    if (t - lastBeatAt < beat.everyMs) return null;
    beating = true;
    try {
      const s = await store.kvGet(NS, 'state');
      if (!s || s.paused || !s.started) return null;
      const side = beatHeld > 0n ? 'sell' : 'buy';
      const amountIn = side === 'buy' ? beat.size : (beatHeld < beatTokens ? beatHeld : beatTokens);
      if (amountIn <= 0n) { beatHeld = 0n; return null; }
      const q = await venue.swapIxs({ side, amountIn });
      venue.applyLocal(side, amountIn, q.expectedOut);
      lastBeatAt = t;
      const sig = await chain.send(q.ixs, [], { wait: false });
      const volume = side === 'buy' ? amountIn : q.expectedOut;
      const key = await record('beat', sig, volume, side === 'buy' ? q.minOut : amountIn, 'sent');
      pending.push({ sig, key, volume });
      if (side === 'buy') { beatHeld = q.minOut; beatTokens += q.minOut; } else { beatHeld = 0n; beatTokens -= amountIn; }
      return side;
    } catch (e) { say(`beat failed: ${e.message}`); return null; } finally { beating = false; }
  }

  async function settle() {
    if (!pending.length) return;
    const st = await chain.statuses(pending.map((p) => p.sig));
    const keep = [];
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i], r = st[i];
      if (!r) { if (now() - Number(p.key.slice(0, 15)) < 90_000) keep.push(p); else await mark(p.key, 'dropped'); continue; }
      if (r.err) { await mark(p.key, 'failed'); continue; }
      await mark(p.key, 'done');
      await bump((x) => { x.beats++; traded(x, p.volume); });
    }
    pending = keep;
  }
  async function mark(key, status) { const m = await store.kvGet(NS_MOVES, key); if (m) await store.kvSet(NS_MOVES, key, { ...m, status }); }

  // SOL arriving from the fee wallet: fees (flow.js) or the creator fee the engine's own swaps paid.
  // `send` moves it and returns { lamports, sig }; running it inside the engine's lock keeps the
  // wallet watcher from counting the same SOL twice.
  function receive(source, send) {
    return exclusive(async () => {
      const s = await state();
      const r = await send();
      const lamports = big(r?.lamports);
      if (lamports > 0n) {
        await refill(s, lamports, source, r.sig || null);
        if (source === 'creator fees') {
          s.recycled = big(s.recycled) + lamports;
          await bump((x) => { x.recycled = big(x.recycled) + lamports; });
        }
        if (s.lastBalance != null) s.lastBalance = big(s.lastBalance) + lamports;
        await save(s);
      }
      return r;
    });
  }

  // the creator fee the engine's swaps have paid so far
  async function earned() { return big((await totals()).creatorFees); }

  // the slow loop: liquidity into the pool
  function slowTick() { return exclusive(slowInner); }
  async function slowInner() {
    const s = await state();
    if (s.paused || !s.started) return;
    try { await liquidityStep(s); } catch (e) { say(`liquidity failed: ${e.message}`); }
    await save(s);
  }

  // Half of the budget buys the coin, then both sides go into the CPMM pool as liquidity the engine holds.
  // Before the token bonds there is no pool, so the budget waits.
  async function liquidityStep(s) {
    if (venue.kind() !== 'cpmm' || !venue.liquidityIxs) return;
    const RESERVE = 50_000_000n; // fees, rent and wrap headroom stay in the wallet
    const budget = big(s.liquidityBudget);
    if (budget < rules.liquidityMin) return;
    const spare = big(await chain.balance()) - RESERVE;
    // a budget the wallet can no longer cover is dropped, so it never blocks the float the engine trades with
    if (spare < budget * 2n) { s.liquidityBudget = 0n; return; }
    // the budget is spent once, whatever happens, so a failed deposit never repeats the buy
    s.liquidityBudget = 0n;
    await save(s);
    const half = budget / 2n;
    const before = await refreshTokens(true);
    const r = await swap('buy', half);
    const got = (await refreshTokens(true)) - before;
    const coin = got > 0n ? got : r.minOut;
    const left = big(await chain.balance()) - RESERVE;
    const lamports = budget - half < left ? budget - half : left;
    if (lamports <= 0n) return;
    const q = await venue.liquidityIxs({ tokens: coin, lamports });
    const sig = await chain.send(q.ixs);
    await record('liquidity', sig, half + lamports, coin);
    await bump((t) => { t.liquidityAdds++; t.liquidity = big(t.liquidity) + half + lamports; traded(t, half); });
    say(`added ${half + lamports} lamports of liquidity`);
    s.lastBalance = big(await chain.balance());
    await refreshTokens(true);
  }

  function pause(on) { return exclusive(async () => { const s = await state(); s.paused = !!on; await save(s); return s.paused; }); }

  async function status({ moves = 40 } = {}) {
    const s = await state(), t = await totals();
    const rows = (await store.kvList(NS_MOVES, { desc: true, limit: moves })).map((r) => r.value);
    return {
      wallet: chain.owner.toBase58(), venue: venue.kind(), pool: venue.poolId || null,
      started: !!s.started, paused: !!s.paused, burnTank: big(s.burnTank), liquidityBudget: big(s.liquidityBudget),
      balance: s.lastBalance == null ? null : big(s.lastBalance), tokens, recycled: big(s.recycled),
      beatEveryMs: beat ? beat.everyMs : null, beatSize: beat ? beat.size : null,
      totals: t, moves: rows,
    };
  }

  return { tick, beatTick, slowTick, receive, earned, status, pause, history };
}
