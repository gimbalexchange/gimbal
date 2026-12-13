// Where the platform token's fees go, as the owner set it:
//   1. every fee the token earns is claimed into the fee wallet (the wallet that launched it)
//   2. nothing moves on until the fee wallet holds more than 300 USD of SOL; that first 300 USD stays
//   3. only what is above it moves to the engine wallet
//   4. at most 15 SOL ever moves; once it has, the app stops claiming for good and the owner claims himself
// The creator fee the engine's own swaps pay is sent back to it (recycle), without touching the 300 USD.
//
// Store:
//   flow       state   { moved, recycled, stopped, stoppedAt, pending, claimed, claims }
//   flow:log   <time>  { kind: claim | move | recycle | stop, label, sig, lamports, at }
import bs58 from 'bs58';
import { SystemProgram, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import { config } from '../config.js';
import { withRpc } from '../rpc.js';
import { solUsdChecked } from '../price.js';
import { claimAll } from './fees.js';
import { FEE_RULES, movePlan, capReached, recyclePlan, usdToLamports, big } from './strategy.js';

export const NS_FLOW = 'flow', NS_FLOW_LOG = 'flow:log';
const BLANK = () => ({ moved: 0n, recycled: 0n, stopped: false, stoppedAt: null, pending: null, claimed: 0n, claims: 0 });

// The few chain calls the flow makes, through the app's RPC list. Tests pass their own.
export const rpcOps = {
  balance: async (pk) => BigInt(await withRpc((c) => c.getBalance(pk, config.commitment), { label: 'balance' })),
  // Signs a transfer and hands back its signature before it is sent, so it can be recorded first.
  async prepareTransfer(from, to, lamports) {
    const { blockhash, lastValidBlockHeight } = await withRpc((c) => c.getLatestBlockhash(config.commitment), { label: 'blockhash' });
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }),
      SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: BigInt(lamports) }),
    );
    tx.recentBlockhash = blockhash; tx.feePayer = from.publicKey;
    tx.sign(from);
    return { sig: bs58.encode(tx.signature), raw: tx.serialize(), blockhash, lastValidBlockHeight };
  },
  async sendPrepared(p) {
    await withRpc((c) => c.sendRawTransaction(p.raw, { skipPreflight: false, maxRetries: 3 }), { label: 'transfer' });
    const r = await withRpc((c) => c.confirmTransaction({ signature: p.sig, blockhash: p.blockhash, lastValidBlockHeight: p.lastValidBlockHeight }, config.commitment), { label: 'confirm' });
    if (r.value.err) throw new Error(`transfer failed ${JSON.stringify(r.value.err)}`);
  },
  // 'done', 'failed', or 'unknown' while it may still land
  async outcome(sig, lastValidBlockHeight) {
    const st = (await withRpc((c) => c.getSignatureStatuses([sig], { searchTransactionHistory: true }), { label: 'status' })).value[0];
    if (st?.err) return 'failed';
    if (st?.confirmationStatus) return 'done';
    const height = await withRpc((c) => c.getBlockHeight(config.commitment), { label: 'height' });
    return height > lastValidBlockHeight ? 'failed' : 'unknown';
  },
};

export function createFlow({ store, feeWallet, engineWallet, mint, engine = null, price = solUsdChecked, claim = claimAll, ops = rpcOps, rules = FEE_RULES, log = () => {}, now = Date.now }) {
  const say = (m) => { try { log(`[fees] ${m}`); } catch { /* never stops the flow */ } };
  let seq = 0;

  async function state() { return { ...BLANK(), ...((await store.kvGet(NS_FLOW, 'state')) || {}) }; }
  async function save(s) { await store.kvSet(NS_FLOW, 'state', s); }
  async function note(kind, fields) {
    const at = now();
    await store.kvSet(NS_FLOW_LOG, `${String(at).padStart(15, '0')}:${String(seq++).padStart(6, '0')}`, { kind, at, ...fields });
  }

  // A transfer to the engine is recorded as pending before it is sent. If the app stops before it
  // confirms, the next run looks the signature up and counts it, so the cap is never overshot and
  // creator fees are never sent back twice.
  async function resolvePending(s) {
    if (!s.pending) return true;
    const { kind, sig, lamports, lastValidBlockHeight } = s.pending;
    const o = await ops.outcome(sig, lastValidBlockHeight);
    if (o === 'unknown') return false;
    if (o === 'done') {
      if (kind === 'recycle') s.recycled = big(s.recycled) + big(lamports);
      else s.moved = big(s.moved) + big(lamports);
      await note(kind, { sig, lamports: big(lamports) });
    }
    s.pending = null;
    await save(s);
    return true;
  }

  async function transfer(s, kind, lamports) {
    const p = await ops.prepareTransfer(feeWallet, engineWallet, lamports);
    s.pending = { kind, sig: p.sig, lamports, lastValidBlockHeight: p.lastValidBlockHeight };
    await save(s);
    await ops.sendPrepared(p);
    if (kind === 'recycle') s.recycled = big(s.recycled) + lamports;
    else s.moved = big(s.moved) + lamports;
    s.pending = null;
    await save(s);
    await note(kind, { sig: p.sig, lamports });
    return { lamports, sig: p.sig };
  }

  // passes and recycles take turns, so only one transfer is ever pending
  let gate = Promise.resolve();
  function serial(fn) { const p = gate.then(fn, fn); gate = p.catch(() => {}); return p; }

  async function passInner() {
    const s = await state();
    if (!(await resolvePending(s))) return { waiting: 'transfer' };
    if (s.stopped) return { stopped: true, moved: s.moved };

    const r = await claim({ wallet: feeWallet, mint, claimMin: rules.claimMin, send: true, say });
    for (const c of r.claimed) {
      s.claims += 1;
      s.claimed = big(s.claimed) + big(c.lamports);
      await note('claim', { label: c.label, sig: c.sig, lamports: big(c.lamports) });
    }
    if (r.claimed.length) await save(s);

    const p = await price();
    if (!p) { say('no agreed SOL price this pass, nothing moves'); return { claimed: r.claimed.length, moved: s.moved }; }
    const balance = await ops.balance(feeWallet.publicKey);
    const plan = movePlan({ balance, solUsd: p.usd, moved: s.moved, claimed: s.claimed || 0n }, rules);
    let sent = 0n;
    if (plan.lamports > 0n) {
      const move = () => transfer(s, 'move', plan.lamports);
      const res = engine ? await engine.receive('fees', move) : await move();
      sent = big(res?.lamports);
      say(`moved ${sent} lamports to the engine ${res?.sig}`);
    }
    if (capReached(s.moved, rules)) {
      s.stopped = true;
      s.stoppedAt = new Date(now()).toISOString();
      await save(s);
      await note('stop', { lamports: big(s.moved) });
      say(`${s.moved} lamports have moved to the engine, the cap. Claiming stops here; the owner claims from now on.`);
    }
    return { claimed: r.claimed.length, sent, moved: s.moved, keep: plan.keep, balance, stopped: s.stopped };
  }

  function pass() { return serial(passInner); }

  // The creator fee the engine's own swaps paid, back to it from the fee wallet, never below what
  // the owner keeps. Runs after the cap too: this is the engine's own money coming back.
  function recycle() {
    return serial(async () => {
      if (!engine) return null;
      const s = await state();
      if (!(await resolvePending(s))) return null;
      const p = await price();
      if (!p) return null;
      const keep = usdToLamports(rules.keepUsd, p.usd) + rules.txReserve;
      const feeBalance = await ops.balance(feeWallet.publicKey);
      const plan = recyclePlan({ earned: await engine.earned(), recycled: s.recycled, feeBalance, keep });
      if (plan.send <= 0n) return null;
      const r = await engine.receive('creator fees', () => transfer(s, 'recycle', plan.send));
      say(`sent ${plan.send} lamports of creator fees back to the engine ${r?.sig}`);
      return r;
    });
  }

  async function status({ entries = 30 } = {}) {
    const s = await state();
    const rows = (await store.kvList(NS_FLOW_LOG, { desc: true, limit: entries })).map((r) => r.value);
    return { ...s, cap: rules.capLamports, keepUsd: rules.keepUsd, log: rows };
  }

  return { pass, recycle, status, state };
}
