// The platform token engine's fixed rules and the fee rules, as pure functions.
// SOL amounts are lamports (BigInt), token amounts raw units (BigInt), prices Numbers (lamports per raw unit).
// The trading rules are the Merkle engine's, with CPMM liquidity in place of its DLMM share.

export const LAMPORTS = 1_000_000_000n;

export const RULES = Object.freeze({
  windowMs: 15_000,          // catch and release look at the last 15 seconds
  moveBps: 150,              // a 1.5% move inside the window triggers catch or release
  catchShare: 0.5,           // buy back up to half of what the sell took out
  releaseShare: 0.5,         // sell up to half of what the buy put in
  releaseCoinHeavy: 0.6,     // only release when at least 60% of the engine is held in the coin
  maxMoveOfFloat: 0.25,      // a single catch or release uses at most a quarter of what is available
  cooldownMs: 15_000,        // one catch and one release per window at most
  quietMs: 120_000,          // a chart with no change for 2 minutes gets a drip
  dripShare: 0.02,           // drip size, share of the float
  dripMax: 10_000_000n,      // 0.01 SOL
  burnShare: 0,              // no buyback burns: every refill stays with the engine
  liquidityShare: 0.3,       // 30% of every refill goes into the token's own pool as liquidity
  liquidityMin: 200_000_000n, // 0.2 SOL before a liquidity add is worth it
  burnMin: 10_000_000n,      // the burn tank fires once it holds 0.01 SOL
  beatMin: 1_000_000n,       // 0.001 SOL smallest beat
  beatMax: 50_000_000n,      // 0.05 SOL largest beat
  beatOfFloat: 0.05,         // a beat is 5% of the float at most
  beatDailyBudget: 0.4,      // beats cost at most 40% of the float a day, after the creator fee that comes back
  beatEveryMs: 1_000,        // every second when the budget allows it
  txCostLamports: 6_000n,    // base fee plus a small priority fee, per transaction
  reserveLamports: 30_000_000n, // 0.03 SOL always kept for fees
  startLamports: LAMPORTS / 2n, // the engine trades once it holds 0.5 SOL; below that it only accumulates
  recycleMin: 20_000_000n,   // creator fee owed back to the engine is sent in steps of at least 0.02 SOL
});

// What happens to the fees the token earns, as the owner set it.
export const FEE_RULES = Object.freeze({
  keepUsd: 300,              // the first 300 USD of SOL always stays in the fee wallet
  capLamports: 15n * LAMPORTS, // at most 15 SOL ever moves from the fee wallet to the engine
  moveMin: 50_000_000n,      // smaller moves wait for the next pass (unless they finish the cap)
  claimMin: 5_000_000n,      // a claim must bring in more than 0.005 SOL to be worth its transaction
  txReserve: 10_000_000n,    // 0.01 SOL kept on top of the 300 USD for the fee wallet's own transactions
});

const min = (...v) => v.reduce((a, b) => (b < a ? b : a));
const max = (...v) => v.reduce((a, b) => (b > a ? b : a));
const frac = (x, f) => BigInt(Math.floor(Number(x) * f));
function big(v) { return typeof v === 'bigint' ? v : BigInt(v ?? 0); }
export { big, min as bmin, max as bmax };

// Lamports worth `usd` at `solUsd`, rounded up so the kept amount is never short.
export function usdToLamports(usd, solUsd) {
  if (!(solUsd > 0)) throw new Error('no SOL price');
  return BigInt(Math.ceil((usd / solUsd) * 1e9));
}

// How much of the fee wallet moves to the engine now.
//   balance  fee wallet SOL   solUsd  agreed SOL price   moved  total already moved
// Returns { lamports, keep, left } where lamports is 0 when nothing should move.
export function movePlan({ balance, solUsd, moved, claimed = null }, rules = FEE_RULES) {
  const keep = usdToLamports(rules.keepUsd, solUsd) + rules.txReserve;
  const left = max(rules.capLamports - big(moved), 0n);
  const spare = max(big(balance) - keep, 0n);
  // only fees the app claimed ever move: SOL the owner put in the wallet himself stays there
  const fromFees = claimed == null ? spare : max(big(claimed) - big(moved), 0n);
  const lamports = min(spare, left, fromFees);
  // tiny moves are not worth a transaction, unless they are what finishes the cap
  if (lamports <= 0n || (lamports < rules.moveMin && lamports < left)) return { lamports: 0n, keep, left };
  return { lamports, keep, left };
}

export const capReached = (moved, rules = FEE_RULES) => big(moved) >= rules.capLamports;

// The creator fee the engine's own swaps paid (earned) is owed back to it. It is sent from the fee wallet
// only while the wallet stays above what the owner keeps. The caller adds `send` to recycled.
export function recyclePlan({ earned, recycled, feeBalance, keep }, rules = RULES) {
  const owed = big(earned) - big(recycled);
  const send = min(owed, max(big(feeBalance) - big(keep), 0n));
  return { send: send >= rules.recycleMin ? send : 0n, owed: owed > 0n ? owed : 0n };
}

// splits a refill into the burn tank, the liquidity budget and the trading float
export function splitRefill(lamports, rules = RULES) {
  const burn = frac(lamports, rules.burnShare), liquidity = frac(lamports, rules.liquidityShare);
  return { burn, liquidity, float: big(lamports) - burn - liquidity };
}

// what the engine can trade with: its SOL minus what is set aside
export function floatOf({ balance, burnTank, liquidityBudget }, rules = RULES) {
  const f = big(balance) - big(burnTank) - big(liquidityBudget) - rules.reserveLamports;
  return f > 0n ? f : 0n;
}

// beat size and the wait between beats. Every second comes first: the beat shrinks to fit the daily
// budget, and only once it is down to the smallest beat does the wait grow. feeBps is what the engine
// really loses per swap (pool fee minus the creator fee that is sent back to it).
export function beatPlan({ float, feeBps }, rules = RULES) {
  const f = big(float);
  const perDay = frac(f, rules.beatDailyBudget);
  if (perDay <= 0n || f < rules.beatMin * 4n) return null;
  const perBeat = (perDay * BigInt(rules.beatEveryMs)) / 86_400_000n;
  const fit = perBeat > rules.txCostLamports ? ((perBeat - rules.txCostLamports) * 10_000n) / BigInt(Math.max(1, feeBps)) : 0n;
  const size = min(rules.beatMax, frac(f, rules.beatOfFloat), fit > rules.beatMin ? fit : rules.beatMin);
  const cost = (size * BigInt(feeBps)) / 10_000n + rules.txCostLamports;
  const everyMs = Math.max(rules.beatEveryMs, Math.ceil((Number(cost) * 86_400_000) / Number(perDay)));
  return { size, cost, everyMs, volume: size };
}

// history: [{ at, price, solReserve }] oldest first. Returns { kind, amount } or null.
export function decide({ history, nowMs, float, tokens, tokenValue, lastCatchAt = -Infinity, lastReleaseAt = -Infinity, lastChangeAt = 0 }, rules = RULES) {
  const cur = history[history.length - 1];
  if (!cur) return null;
  const win = history.filter((h) => nowMs - h.at <= rules.windowMs);
  const f = big(float);
  if (win.length >= 2) {
    const hi = win.reduce((a, b) => (b.price > a.price ? b : a));
    const lo = win.reduce((a, b) => (b.price < a.price ? b : a));
    // catch: a sell knocked the price down 1.5% or more inside the window
    if (nowMs - lastCatchAt >= rules.cooldownMs && cur.price <= hi.price * (1 - rules.moveBps / 10_000) && hi.at < cur.at) {
      const sold = big(hi.solReserve) - big(cur.solReserve);
      const amount = min(frac(sold > 0n ? sold : 0n, rules.catchShare), frac(f, rules.maxMoveOfFloat));
      if (amount >= rules.beatMin) return { kind: 'catch', amount };
    }
    // release: a buy lifted the price 1.5% or more, and the engine is mostly in the coin
    const total = Number(f) + Number(tokenValue);
    if (nowMs - lastReleaseAt >= rules.cooldownMs && cur.price >= lo.price * (1 + rules.moveBps / 10_000) && lo.at < cur.at
      && total > 0 && Number(tokenValue) / total >= rules.releaseCoinHeavy) {
      const bought = big(cur.solReserve) - big(lo.solReserve);
      const solOut = min(frac(bought > 0n ? bought : 0n, rules.releaseShare), frac(tokenValue, rules.maxMoveOfFloat));
      const amount = cur.price > 0 ? min(big(tokens), BigInt(Math.floor(Number(solOut) / cur.price))) : 0n;
      if (solOut >= rules.beatMin && amount > 0n) return { kind: 'release', amount };
    }
  }
  // drip: the chart has been quiet
  if (lastChangeAt && nowMs - lastChangeAt >= rules.quietMs) {
    const amount = min(rules.dripMax, frac(f, rules.dripShare));
    if (amount >= rules.beatMin) return { kind: 'drip', amount };
  }
  return null;
}
