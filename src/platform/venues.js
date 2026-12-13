// Where the platform token engine trades: the token's Raydium LaunchLab curve before bonding and
// its Raydium CPMM pool after. Both adapters give the engine the same shape:
//   state()                        { venue, solReserve, tokenReserve, price, feeBps, creatorBps, mint } or null
//   swapIxs({ side, amountIn })    { ixs, expectedOut, minOut, coinAta, coinProgram }
//   applyLocal(side, in, out)      keeps cached reserves right between reads
// SOL goes through the owner's wrapped SOL account, opened and closed inside the same transaction.
import BN from 'bn.js';
import * as R from '@raydium-io/raydium-sdk-v2';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction,
  createCloseAccountInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { withRpc } from '../rpc.js';
import { cpmmPoolId } from '../treasury.js';

const WSOL = NATIVE_MINT;
const LAUNCHLAB = R.LAUNCHPAD_PROGRAM;
const FEE_DENOM = 1_000_000n;
const SLIPPAGE = 0.03;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const big = (v) => BigInt(v.toString());
const floorBy = (x, slip) => (x * BigInt(Math.floor((1 - slip) * 10_000))) / 10_000n;

function wrapIxs(owner, lamports) {
  const wsol = getAssociatedTokenAddressSync(WSOL, owner, false, TOKEN_PROGRAM_ID);
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, wsol, owner, WSOL),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsol, lamports: BigInt(lamports) }),
    createSyncNativeInstruction(wsol),
  ];
}

// Raydium LaunchLab, the integer steps the program uses: fee on the SOL side, constant product on
// virtual plus real reserves (the same quote treasury.js uses for its buys).
export function createCurveVenue({ mint, owner }) {
  const m = new PublicKey(mint);
  const poolId = R.getPdaLaunchpadPoolId(LAUNCHLAB, m, WSOL).publicKey;
  let cache = null;   // { pool, rate, creatorRate, at }

  async function load() {
    const info = await withRpc((c) => c.getAccountInfo(poolId), { label: 'launchlabPool' });
    if (!info) return null;
    const pool = R.LaunchpadPool.decode(info.data);
    let { rate, creatorRate, at = 0 } = cache || {};
    if (!cache || Date.now() - at > 600_000) {
      const [gc, pf] = await withRpc((c) => c.getMultipleAccountsInfo([pool.configId, pool.platformId]), { label: 'launchlabConfig' });
      const g = R.LaunchpadConfig.decode(gc.data), p = R.PlatformConfig.decode(pf.data);
      // the platform fee and the curve creator fee both go to the fee wallet (it is the platform and the creator)
      creatorRate = big(p.feeRate) + big(p.creatorFeeRate ?? 0);
      rate = big(g.tradeFeeRate) + creatorRate;
      at = Date.now();
    }
    cache = { pool, rate, creatorRate, at };
    return cache;
  }

  const reserves = (p) => ({ inA: big(p.virtualA) - big(p.realA), inB: big(p.virtualB) + big(p.realB) });

  async function state() {
    const c = await load();
    if (!c || c.pool.status !== 0) return null;
    const { inA, inB } = reserves(c.pool);
    return {
      venue: 'curve', solReserve: big(c.pool.realB), tokenReserve: inA, price: Number(inB) / Number(inA),
      feeBps: Math.ceil(Number(c.rate) / 100), creatorBps: Math.floor(Number(c.creatorRate) / 100), mint: m.toBase58(),
    };
  }

  function quote(side, amountIn) {
    const { pool, rate } = cache;
    const { inA, inB } = reserves(pool);
    const amount = BigInt(amountIn);
    if (side === 'buy') {
      const net = amount - ceilDiv(amount * rate, FEE_DENOM);
      const out = (net * inA) / (inB + net);
      const left = big(pool.totalSellA) - big(pool.realA);
      if (out > left) throw new Error('buy is larger than what is left on the curve');
      return out;
    }
    const gross = (amount * inB) / (inA + amount);
    return gross - ceilDiv(gross * rate, FEE_DENOM);
  }

  async function swapIxs({ side, amountIn, slippage = SLIPPAGE }) {
    if (!cache) await load();
    const p = cache.pool;
    const expectedOut = quote(side, amountIn);
    const minOut = floorBy(expectedOut, slippage);
    if (minOut <= 0n) throw new Error('quote is zero');
    const coinAta = getAssociatedTokenAddressSync(m, owner, false, TOKEN_PROGRAM_ID);
    const wsol = getAssociatedTokenAddressSync(WSOL, owner, false, TOKEN_PROGRAM_ID);
    const auth = R.getPdaLaunchpadAuth(LAUNCHLAB).publicKey;
    const platformVault = R.getPdaPlatformVault(LAUNCHLAB, p.platformId, WSOL).publicKey;
    const creatorVault = R.getPdaCreatorVault(LAUNCHLAB, p.creator, WSOL).publicKey;
    const args = [LAUNCHLAB, owner, auth, p.configId, p.platformId, poolId, coinAta, wsol, p.vaultA, p.vaultB, m, WSOL,
      TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, platformVault, creatorVault, new BN(String(amountIn)), new BN(minOut.toString()), new BN(0)];
    const ixs = side === 'buy'
      ? [...wrapIxs(owner, amountIn), createAssociatedTokenAccountIdempotentInstruction(owner, coinAta, owner, m), R.buyExactInInstruction(...args)]
      : [createAssociatedTokenAccountIdempotentInstruction(owner, wsol, owner, WSOL), R.sellExactInInstruction(...args)];
    ixs.push(createCloseAccountInstruction(wsol, owner, owner));
    return { ixs, expectedOut, minOut, coinAta, coinProgram: TOKEN_PROGRAM_ID };
  }

  function applyLocal(side, amountIn, out) {
    if (!cache) return;
    const p = cache.pool;
    if (side === 'buy') { p.realA = p.realA.add(new BN(String(out))); p.realB = p.realB.add(new BN(String(amountIn))); }
    else { p.realA = p.realA.sub(new BN(String(amountIn))); p.realB = p.realB.sub(new BN(String(out))); }
  }

  return { kind: () => 'curve', state, swapIxs, applyLocal, poolId: poolId.toBase58() };
}

// Raydium CPMM: pool state and swap instructions (ported from the Merkle engine's adapter), plus
// deposits for the engine's own liquidity.
const raydiums = new Map();
async function raydiumFor(conn, url, owner) {
  const key = `${url}|${owner.toBase58()}`;
  if (!raydiums.has(key)) raydiums.set(key, await R.Raydium.load({ connection: conn, owner, cluster: 'mainnet', disableLoadToken: true, disableFeatureCheck: true }));
  return raydiums.get(key);
}

export function createCpmmVenue({ mint, owner, poolId = cpmmPoolId(new PublicKey(mint)) }) {
  const id = poolId.toBase58();
  let cache = null;

  async function load() {
    const r = await withRpc(async (conn, url) => (await raydiumFor(conn, url, owner)).cpmm.getPoolInfoFromRpc(id), { label: 'cpmmPool' });
    const solIsA = r.poolInfo.mintA.address === WSOL.toBase58();
    if (!solIsA && r.poolInfo.mintB.address !== WSOL.toBase58()) throw new Error('pool is not paired with SOL');
    const cfg = r.rpcData.configInfo;
    const creator = r.rpcData.enableCreatorFee ? Number((cfg.creatorFeeRate || new BN(0)).toString()) / 100 : 0;
    cache = { ...r, solIsA, mint: solIsA ? r.poolInfo.mintB.address : r.poolInfo.mintA.address, feeBps: Number(cfg.tradeFeeRate.toString()) / 100 + creator, creatorBps: creator };
    return cache;
  }

  async function state() {
    const c = await load();
    const solReserve = big(c.solIsA ? c.rpcData.baseReserve : c.rpcData.quoteReserve);
    const tokenReserve = big(c.solIsA ? c.rpcData.quoteReserve : c.rpcData.baseReserve);
    return { venue: 'cpmm', solReserve, tokenReserve, price: Number(solReserve) / Number(tokenReserve), feeBps: Math.ceil(c.feeBps), creatorBps: Math.floor(c.creatorBps), mint: c.mint };
  }

  function creatorOnInput(c, inputIsA) {
    const f = Number(c.rpcData.feeOn ?? 0);
    return f === 0 ? true : f === 1 ? inputIsA : !inputIsA;
  }

  const keysOf = (c) => {
    const d = c.rpcData;
    const pk = (v) => new PublicKey(String(v));
    return {
      program: pk(c.poolKeys.programId), authority: pk(c.poolKeys.authority), config: pk(d.configId), observation: pk(d.observationId),
      vaultA: pk(d.vaultA), vaultB: pk(d.vaultB), progA: pk(d.mintProgramA), progB: pk(d.mintProgramB),
      mintA: pk(d.mintA), mintB: pk(d.mintB), lpMint: pk(d.mintLp),
    };
  };

  async function swapIxs({ side, amountIn, minOut = null, slippage = SLIPPAGE }) {
    const c = cache || await load();
    const d = c.rpcData, k = keysOf(c);
    const inputIsA = side === 'buy' ? c.solIsA : !c.solIsA;
    const cfg = d.configInfo;
    const amt = new BN(String(amountIn));
    const res = R.CurveCalculator.swapBaseInput(amt, inputIsA ? d.baseReserve : d.quoteReserve, inputIsA ? d.quoteReserve : d.baseReserve,
      cfg.tradeFeeRate, d.enableCreatorFee ? (cfg.creatorFeeRate || new BN(0)) : new BN(0), cfg.protocolFeeRate, cfg.fundFeeRate, creatorOnInput(c, inputIsA));
    const expectedOut = big(res.outputAmount);
    const floor = minOut ?? floorBy(expectedOut, slippage);
    const coinMint = new PublicKey(c.mint);
    const coinProgram = c.solIsA ? k.progB : k.progA;
    const wsol = getAssociatedTokenAddressSync(WSOL, owner, false, TOKEN_PROGRAM_ID);
    const coinAta = getAssociatedTokenAddressSync(coinMint, owner, false, coinProgram);
    const ixs = side === 'buy'
      ? [...wrapIxs(owner, amountIn), createAssociatedTokenAccountIdempotentInstruction(owner, coinAta, owner, coinMint, coinProgram)]
      : [createAssociatedTokenAccountIdempotentInstruction(owner, wsol, owner, WSOL)];
    const userIn = side === 'buy' ? wsol : coinAta, userOut = side === 'buy' ? coinAta : wsol;
    ixs.push(R.makeSwapCpmmBaseInInstruction(k.program, owner, k.authority, k.config, new PublicKey(id), userIn, userOut,
      inputIsA ? k.vaultA : k.vaultB, inputIsA ? k.vaultB : k.vaultA, inputIsA ? k.progA : k.progB, inputIsA ? k.progB : k.progA,
      inputIsA ? k.mintA : k.mintB, inputIsA ? k.mintB : k.mintA, k.observation, amt, new BN(floor.toString())));
    ixs.push(createCloseAccountInstruction(wsol, owner, owner));
    return { ixs, expectedOut, minOut: floor, coinAta, coinProgram };
  }

  function applyLocal(side, amountIn, out) {
    if (!cache) return;
    const d = cache.rpcData, inputIsA = side === 'buy' ? cache.solIsA : !cache.solIsA;
    const a = new BN(String(amountIn)), o = new BN(String(out));
    if (inputIsA) { d.baseReserve = d.baseReserve.add(a); d.quoteReserve = d.quoteReserve.sub(o); }
    else { d.quoteReserve = d.quoteReserve.add(a); d.baseReserve = d.baseReserve.sub(o); }
  }

  // A deposit of up to `tokens` coin and `lamports` SOL. The LP amount is sized from fresh reserves with
  // half a percent of room, so the pool never asks for more than the engine offers.
  async function liquidityIxs({ tokens, lamports }) {
    const c = await load();
    const d = c.rpcData, k = keysOf(c);
    const lpSupply = big(d.lpAmount);
    const solRes = big(c.solIsA ? d.baseReserve : d.quoteReserve), tokRes = big(c.solIsA ? d.quoteReserve : d.baseReserve);
    const bySol = (BigInt(lamports) * lpSupply) / solRes, byTok = (BigInt(tokens) * lpSupply) / tokRes;
    const lp = ((bySol < byTok ? bySol : byTok) * 995n) / 1000n;
    if (lp <= 0n) throw new Error('deposit too small');
    const coinMint = new PublicKey(c.mint);
    const coinProgram = c.solIsA ? k.progB : k.progA;
    const wsol = getAssociatedTokenAddressSync(WSOL, owner, false, TOKEN_PROGRAM_ID);
    const coinAta = getAssociatedTokenAddressSync(coinMint, owner, false, coinProgram);
    const lpAta = getAssociatedTokenAddressSync(k.lpMint, owner, false, TOKEN_PROGRAM_ID);
    const [maxA, maxB] = c.solIsA ? [BigInt(lamports), BigInt(tokens)] : [BigInt(tokens), BigInt(lamports)];
    const ixs = [
      ...wrapIxs(owner, lamports),
      createAssociatedTokenAccountIdempotentInstruction(owner, lpAta, owner, k.lpMint),
      R.makeDepositCpmmInInstruction(k.program, owner, k.authority, new PublicKey(id), lpAta,
        c.solIsA ? wsol : coinAta, c.solIsA ? coinAta : wsol, k.vaultA, k.vaultB, k.mintA, k.mintB, k.lpMint,
        new BN(lp.toString()), new BN(maxA.toString()), new BN(maxB.toString())),
      createCloseAccountInstruction(wsol, owner, owner),
    ];
    return { ixs, lp, lpAta };
  }

  // Takes every LP token the owner holds back out of the pool, as SOL and coin.
  async function withdrawAllIxs() {
    const c = await load();
    const d = c.rpcData, k = keysOf(c);
    const lpAta = getAssociatedTokenAddressSync(k.lpMint, owner, false, TOKEN_PROGRAM_ID);
    const bal = await withRpc((conn) => conn.getTokenAccountBalance(lpAta).catch(() => null), { label: 'lpBalance' });
    const lp = BigInt(bal?.value?.amount || '0');
    if (lp <= 0n) return null;
    const coinMint = new PublicKey(c.mint);
    const coinProgram = c.solIsA ? k.progB : k.progA;
    const wsol = getAssociatedTokenAddressSync(WSOL, owner, false, TOKEN_PROGRAM_ID);
    const coinAta = getAssociatedTokenAddressSync(coinMint, owner, false, coinProgram);
    const ixs = [
      createAssociatedTokenAccountIdempotentInstruction(owner, wsol, owner, WSOL),
      createAssociatedTokenAccountIdempotentInstruction(owner, coinAta, owner, coinMint, coinProgram),
      R.makeWithdrawCpmmInInstruction(k.program, owner, k.authority, new PublicKey(id), lpAta,
        c.solIsA ? wsol : coinAta, c.solIsA ? coinAta : wsol, k.vaultA, k.vaultB, k.mintA, k.mintB, k.lpMint,
        new BN(lp.toString()), new BN(0), new BN(0)),
      createCloseAccountInstruction(wsol, owner, owner),
    ];
    return { ixs, lp };
  }

  return { kind: () => 'cpmm', state, swapIxs, applyLocal, liquidityIxs, withdrawAllIxs, poolId: id };
}

// The token's venue right now: the curve until its CPMM pool exists, the pool from then on.
export function createVenue({ mint, owner }) {
  const curve = createCurveVenue({ mint, owner });
  const pool = createCpmmVenue({ mint, owner });
  let bonded = false;
  let current = curve;

  async function refresh() {
    if (bonded) return;
    const info = await withRpc((c) => c.getAccountInfo(new PublicKey(pool.poolId)), { label: 'cpmmPool' });
    if (info) { bonded = true; current = pool; }
  }

  return {
    kind: () => current.kind(),
    get poolId() { return current.poolId; },
    get liquidityIxs() { return bonded ? pool.liquidityIxs : null; },
    async state() { await refresh(); return current.state(); },
    swapIxs: (a) => current.swapIxs(a),
    applyLocal: (...a) => current.applyLocal(...a),
    bonded: () => bonded,
    cpmmPoolId: pool.poolId,
    curvePoolId: curve.poolId,
  };
}
