// Rules for Gimbal's own token: the 300 USD gate, the 5 SOL start, the 15 SOL cap, claiming that stops
// for good (and stays stopped after a restart, on a real MongoDB), and the recycle of the engine's
// creator fee. Run: node --test src/platform/   (TEST_MONGO_URI defaults to mongodb://127.0.0.1:27017)
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { createEngine } from './engine.js';
import { createFlow } from './flow.js';
import { createStore, createMemoryStore } from './store.js';
import { RULES, FEE_RULES, movePlan, recyclePlan, splitRefill, usdToLamports } from './strategy.js';

const SOL = 1_000_000_000n;
const PRICE = 150;                            // USD per SOL in these tests: 300 USD = 2 SOL
const KEEP = 2n * SOL + FEE_RULES.txReserve;

test('nothing moves until the fee wallet holds more than 300 USD; only the excess moves', () => {
  assert.equal(usdToLamports(300, PRICE), 2n * SOL);
  assert.equal(movePlan({ balance: KEEP, solUsd: PRICE, moved: 0n }).lamports, 0n);
  assert.equal(movePlan({ balance: KEEP + 10_000_000n, solUsd: PRICE, moved: 0n }).lamports, 0n, 'below the smallest move');
  assert.equal(movePlan({ balance: KEEP + 3n * SOL, solUsd: PRICE, moved: 0n }).lamports, 3n * SOL);
  // a cheaper SOL means more SOL is kept
  assert.equal(movePlan({ balance: KEEP + 3n * SOL, solUsd: 100, moved: 0n }).lamports, 2n * SOL);
});

test('the total moved is capped at 15 SOL, and a small last step that finishes the cap still goes', () => {
  assert.equal(movePlan({ balance: 100n * SOL, solUsd: PRICE, moved: 0n }).lamports, 15n * SOL);
  assert.equal(movePlan({ balance: 100n * SOL, solUsd: PRICE, moved: 14n * SOL }).lamports, SOL);
  assert.equal(movePlan({ balance: 100n * SOL, solUsd: PRICE, moved: 15n * SOL - 1000n }).lamports, 1000n);
  assert.equal(movePlan({ balance: 100n * SOL, solUsd: PRICE, moved: 15n * SOL }).lamports, 0n);
});

test('recycle sends the creator fee owed, never into the 300 USD', () => {
  assert.deepEqual(recyclePlan({ earned: SOL, recycled: 0n, feeBalance: 10n * SOL, keep: KEEP }), { send: SOL, owed: SOL });
  assert.equal(recyclePlan({ earned: SOL, recycled: 0n, feeBalance: KEEP + 100_000_000n, keep: KEEP }).send, 100_000_000n);
  assert.equal(recyclePlan({ earned: SOL, recycled: 0n, feeBalance: KEEP, keep: KEEP }).send, 0n);
  assert.equal(recyclePlan({ earned: SOL, recycled: SOL - 1000n, feeBalance: 10n * SOL, keep: KEEP }).send, 0n, 'too small to send');
});

// ---------------------------------------------------------------- fakes
function fakeChain(bal = 0n) {
  const sent = [];
  return {
    sent, bal, toks: 0n,
    owner: { toBase58: () => 'Engine' },
    async balance() { return this.bal; },
    async tokenBalance() { return this.toks; },
    burnIx: (amount) => ({ burn: amount }),
    async send(ixs, signers, opt = {}) { sent.push({ ixs, wait: opt.wait !== false }); return `sig${sent.length}`; },
    async statuses(sigs) { return sigs.map(() => ({ err: null, confirmationStatus: 'confirmed' })); },
  };
}
function fakeVenue(kind = 'curve') {
  const st = { venue: kind, solReserve: 30n * SOL, tokenReserve: 1_000_000n * SOL, price: 0.00003, feeBps: 250, creatorBps: 225 };
  return {
    st, k: kind, adds: [],
    kind() { return this.k; }, poolId: 'Pool',
    async state() { return { ...st, venue: this.k }; },
    async swapIxs({ side, amountIn }) { const out = side === 'buy' ? BigInt(amountIn) * 1000n : BigInt(amountIn) / 1000n; return { ixs: [{ side, amountIn }], expectedOut: out, minOut: (out * 97n) / 100n, coinAta: 'ata', coinProgram: 'tp' }; },
    applyLocal() {},
    get liquidityIxs() { return this.k === 'cpmm' ? async (a) => { this.adds.push(a); return { ixs: [{ deposit: a }] }; } : null; },
  };
}
// a fee wallet on a fake chain: transfers move lamports between the two fake wallets
function fakeOps(wallets) {
  let n = 0;
  return {
    transfers: [],
    async balance(pk) { return wallets[pk.toBase58 ? pk.toBase58() : pk].bal; },
    async prepareTransfer(from, to, lamports) { return { sig: `t${++n}`, from: from.publicKey.toBase58(), to: to.toBase58 ? to.toBase58() : to, lamports, lastValidBlockHeight: 100 }; },
    async sendPrepared(p) { wallets[p.from].bal -= p.lamports; wallets[p.to].bal += p.lamports; this.transfers.push(p); },
    async outcome() { return 'done'; },
  };
}
const pk = (name) => ({ toBase58: () => name });

// the burn is off by default; these tests keep it on to cover the burn path
const WITH_BURN = { ...RULES, burnShare: 0.2 };

function rig({ store, feeBal, claims = [] }) {
  const chain = fakeChain(0n);
  const venue = fakeVenue();
  const fee = { bal: feeBal };
  const wallets = { Fee: fee, Engine: chain };
  const ops = fakeOps(wallets);
  let t = 1_000_000;
  const engine = createEngine({ store, chain, venue, recycles: true, rules: WITH_BURN, now: () => (t += 1000) });
  let claimCalls = 0;
  const claim = async () => { claimCalls++; const c = claims.shift(); if (c) { fee.bal += c; return { claimed: [{ label: 'curve platform fee', sig: `c${claimCalls}`, lamports: c }], waiting: c }; } return { claimed: [], waiting: 0n }; };
  const flow = createFlow({ store, feeWallet: { publicKey: pk('Fee') }, engineWallet: pk('Engine'), mint: 'Mint', engine, price: async () => ({ usd: PRICE }), claim, ops });
  return { chain, venue, fee, ops, engine, flow, claimCalls: () => claimCalls };
}

test('the engine only accumulates below 0.5 SOL, then starts trading', async () => {
  const r = rig({ store: createMemoryStore(), feeBal: KEEP, claims: [3n * SOL / 10n, 2n * SOL / 10n] });
  await r.engine.tick();                                      // first look
  const p1 = await r.flow.pass();
  assert.equal(p1.sent, 3n * SOL / 10n);
  assert.equal(r.chain.bal, 3n * SOL / 10n);
  const w = await r.engine.tick();
  assert.equal(w.waiting, true, 'below 0.5 SOL it waits');
  assert.equal(r.chain.sent.length, 0, 'nothing traded');
  const s1 = await r.engine.status();
  assert.equal(s1.burnTank, 60_000_000n, 'the refill is still split while it waits');
  assert.equal(s1.started, false);

  await r.flow.pass();
  assert.equal(r.chain.bal, 5n * SOL / 10n);
  const go = await r.engine.tick();
  assert.equal(go.did, 'burn', 'at 0.5 SOL it starts, the burn tank fires first');
  const s2 = await r.engine.status();
  assert.equal(s2.started, true);
  assert.ok(s2.moves.some((m) => m.kind === 'start'));
  assert.ok(r.chain.sent.at(-1).ixs.some((i) => i.burn), 'buy and burn in one transaction');
});

test('liquidity waits for the pool, then half buys the coin and the rest is deposited', async () => {
  const r = rig({ store: createMemoryStore(), feeBal: KEEP, claims: [10n * SOL] });
  await r.engine.tick();
  await r.flow.pass();
  await r.engine.tick();                                       // starts
  await r.engine.slowTick();
  assert.equal(r.venue.adds.length, 0, 'held while on the curve');
  assert.equal((await r.engine.status()).liquidityBudget, 3n * SOL);
  r.venue.k = 'cpmm';
  r.chain.toks = 0n;
  const send = r.chain.send.bind(r.chain);
  r.chain.send = async (ixs, s, o) => { if (ixs[0]?.side === 'buy') r.chain.toks += BigInt(ixs[0].amountIn) * 1000n; return send(ixs, s, o); };
  await r.engine.slowTick();
  assert.equal(r.venue.adds.length, 1);
  assert.equal(r.venue.adds[0].lamports, 1_500_000_000n);
  assert.equal(r.venue.adds[0].tokens, 1_500_000_000n * 1000n);
  const s = await r.engine.status();
  assert.equal(s.liquidityBudget, 0n);
  assert.equal(s.totals.liquidityAdds, 1);
});

test('recycle: the creator fee the engine paid comes back from the fee wallet', async () => {
  const r = rig({ store: createMemoryStore(), feeBal: KEEP, claims: [6n * SOL] });
  await r.engine.tick();
  await r.flow.pass();
  await r.engine.tick();                                       // starts and burns 1.2 SOL at 2.25% creator fee
  const earned = await r.engine.earned();
  assert.equal(earned, (1_200_000_000n * 225n) / 10_000n);
  r.fee.bal += SOL;                                            // fees claimed into the fee wallet later
  const before = r.chain.bal;
  const res = await r.flow.recycle();
  assert.equal(res.lamports, earned);
  assert.equal(r.chain.bal - before, earned);
  assert.equal((await r.engine.status()).recycled, earned);
  assert.equal(await r.flow.recycle(), null, 'nothing owed twice');
});

test('after 15 SOL has moved, claiming stops for good, and stays stopped after a restart (MongoDB)', async (t) => {
  const uri = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017';
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
  try { await client.connect(); } catch { t.skip(`no MongoDB at ${uri}`); return; }
  const col = client.db('gimbal_platform_unit').collection(`lp_platform_${Date.now()}`);
  await col.createIndex({ ns: 1, key: 1 }, { unique: true });
  try {
    const store = createStore(col);
    const r = rig({ store, feeBal: KEEP, claims: [8n * SOL, 8n * SOL, 5n * SOL] });
    await r.flow.pass();
    assert.equal((await r.flow.state()).moved, 8n * SOL);
    await r.flow.pass();
    const s = await r.flow.state();
    assert.equal(s.moved, 15n * SOL, 'capped at 15 SOL');
    assert.equal(s.stopped, true);
    assert.equal(r.fee.bal, KEEP + SOL, 'the rest stays in the fee wallet');
    assert.equal(r.claimCalls(), 2);
    await r.flow.pass();
    assert.equal(r.claimCalls(), 2, 'no claim after the cap');

    // a restart: a new flow and engine on the same collection
    const r2 = rig({ store: createStore(col), feeBal: r.fee.bal, claims: [5n * SOL] });
    const p = await r2.flow.pass();
    assert.equal(p.stopped, true);
    assert.equal(r2.claimCalls(), 0, 'still no claims after a restart');
    assert.equal(r2.ops.transfers.length, 0, 'nothing more moves');
    const log = (await r2.flow.status()).log.map((x) => x.kind);
    assert.ok(log.includes('stop'));
    assert.equal(log.filter((k) => k === 'move').length, 2);
  } finally {
    await col.drop().catch(() => {});
    await client.close();
  }
});

test('a move that was sent but not confirmed when the app stopped is counted on the next run', async () => {
  const store = createMemoryStore();
  const r = rig({ store, feeBal: KEEP, claims: [15n * SOL] });
  r.ops.sendPrepared = async (p) => { r.fee.bal -= p.lamports; r.chain.bal += p.lamports; throw new Error('connection lost'); };
  await assert.rejects(r.flow.pass(), /connection lost/);
  assert.equal((await r.flow.state()).pending.lamports, 15n * SOL);
  const r2 = rig({ store, feeBal: r.fee.bal });
  const p = await r2.flow.pass();
  assert.equal(p.stopped, true, 'the landed transfer counts toward the cap');
  assert.equal(r2.ops.transfers.length, 0, 'it is not sent again');
});

test('refill split: 20% burn, 30% liquidity, 50% float', () => {
  assert.deepEqual(splitRefill(10n * SOL, WITH_BURN), { burn: 2n * SOL, liquidity: 3n * SOL, float: 5n * SOL });
  assert.equal(RULES.startLamports, SOL / 2n);
  assert.equal(FEE_RULES.capLamports, 15n * SOL);
  assert.equal(FEE_RULES.keepUsd, 300);
});

test('SOL the owner put in the fee wallet himself never moves, only claimed fees do', () => {
  assert.equal(movePlan({ balance: KEEP + 5n * SOL, solUsd: PRICE, moved: 0n, claimed: 0n }).lamports, 0n);
  assert.equal(movePlan({ balance: KEEP + 5n * SOL, solUsd: PRICE, moved: 0n, claimed: 2n * SOL }).lamports, 2n * SOL);
  assert.equal(movePlan({ balance: KEEP + 5n * SOL, solUsd: PRICE, moved: 2n * SOL, claimed: 2n * SOL }).lamports, 0n);
});

test('burning is off by default: every refill stays with the engine', () => {
  const r = splitRefill(SOL);
  assert.equal(r.burn, 0n);
});
