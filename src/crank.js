import { PublicKey, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import { config } from './config.js';
import { db } from './db.js';
import { withRpc } from './rpc.js';
import { log } from './log.js';
import { getProgram, pdas, pickAccounts, poolCandidates, plain, eventParser } from './program.js';
import { settleCandidates, cpmm, damm } from './damm.js';
const DAMM_V2_PROGRAM = damm.programId;
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, NATIVE_MINT } from '@solana/spl-token';
import { sendSigned } from './send.js';
import { runtime } from './bootstrap.js';
import { pairFor, tokenBadge } from './pairs.js';

const DEFAULT_KEY = PublicKey.default.toBase58();

const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

// Builds and sends one permissionless instruction (settle / engine_tick) signed by the crank wallet.
async function crankIx(name, mint, pool, cfg, pair = null) {
  const programId = runtime.programId;
  const program = getProgram(programId);
  const crank = runtime.wallets.crank;
  const base = poolCandidates(programId, mint, crank.publicKey);
  const p = plain(pool);
  const cands = {
    ...base,
    ...settleCandidates(mint, base.positionNftMint, cfg.dammConfig, pair ? new PublicKey(pair.quoteMint) : undefined),
    payer: crank.publicKey,
    caller: crank.publicKey,
  };
  if (pair) {
    const q = new PublicKey(pair.quoteMint);
    const qp = new PublicKey(pair.quoteProgram);
    Object.assign(cands, {
      pair: new PublicKey(pair.address), quoteMint: q, quoteProgram: qp,
      quoteVault: getAssociatedTokenAddressSync(q, base.pool, true, qp),
      settleQuote: getAssociatedTokenAddressSync(q, base.solVault, true, qp),
    });
  }
  // after settle, the pool account records the real DAMM addresses
  if (p.dammPool && p.dammPool !== PublicKey.default.toBase58()) cands.dammPool = new PublicKey(p.dammPool);
  if (p.dammPosition && p.dammPosition !== PublicKey.default.toBase58()) cands.dammPosition = new PublicKey(p.dammPosition);
  const m = new PublicKey(mint);
  const pre = [];
  let remaining = [];
  if (name === 'settle' || name === 'settle_raydium') {
    // the SOL vault PDA's token accounts must exist before settle
    pre.push(
      createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, base.settleToken, base.solVault, m),
      createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, base.settleWsol, base.solVault, NATIVE_MINT),
    );
  }
  if (name === 'settle_pair') {
    pre.push(
      createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, base.settleToken, base.solVault, m),
      createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, cands.settleQuote, base.solVault, cands.quoteMint, cands.quoteProgram),
    );
    // a quote DAMM only takes with a token badge: [unused slot for the coin, badge for the quote]
    const badge = await tokenBadge(pair.quoteMint);
    if (badge) remaining = [{ pubkey: DAMM_V2_PROGRAM, isSigner: false, isWritable: false }, { pubkey: badge, isSigner: false, isWritable: false }];
  }
  const hasRaydium = p.raydiumPool && p.raydiumPool !== PublicKey.default.toBase58();
  if (name === 'settle_raydium') {
    const ammConfig = new PublicKey(config.raydiumAmmConfig);
    const [t0, t1] = Buffer.compare(m.toBuffer(), NATIVE_MINT.toBuffer()) < 0 ? [m, NATIVE_MINT] : [NATIVE_MINT, m];
    const rayPool = cpmm.pool(ammConfig, t0, t1);
    const lpMint = cpmm.lpMint(rayPool);
    Object.assign(cands, {
      ammConfig, rayPool, lpMint,
      creatorLpToken: getAssociatedTokenAddressSync(lpMint, base.solVault, true),
      rayVault0: cpmm.vault(rayPool, t0), rayVault1: cpmm.vault(rayPool, t1),
      observation: cpmm.observation(rayPool),
    });
  }
  if (name === 'engine_tick' && hasRaydium) {
    const rayPool = new PublicKey(p.raydiumPool);
    const info = await withRpc((c) => c.getAccountInfo(rayPool), { label: 'rayPool' });
    const ammConfig = new PublicKey(info.data.subarray(8, 40)); // CPMM PoolState.amm_config
    remaining = [ammConfig, cpmm.authority, rayPool, cpmm.vault(rayPool, m), cpmm.vault(rayPool, NATIVE_MINT), cpmm.observation(rayPool), cpmm.programId]
      .map((pubkey, i) => ({ pubkey, isSigner: false, isWritable: [2, 3, 4, 5].includes(i) }));
  }
  const accounts = pickAccounts(name, cands);
  const ixn = await program.methods[camel(name)]().accountsPartial(accounts).remainingAccounts(remaining).instruction();
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }),
    ...pre,
    ixn,
  );
  // simulate first; an engine_tick that would only collect the tip is not sent
  const { blockhash } = await withRpc((c) => c.getLatestBlockhash(config.commitment), { label: 'blockhash' });
  tx.recentBlockhash = blockhash;
  tx.feePayer = crank.publicKey;
  tx.sign(crank);
  const sim = await withRpc((c) => c.simulateTransaction(tx), { label: `simulate ${name}` });
  if (sim.value.err) {
    const line = (sim.value.logs || []).find((l) => /AnchorError|Error Code|failed:/.test(l)) || '';
    throw new Error(`${name} simulation: ${JSON.stringify(sim.value.err)} ${line}`);
  }
  if (name === 'engine_tick' || name === 'engine_tick_pair') {
    const tick = [...eventParser().parseLogs(sim.value.logs || [])].find((e) => /^engineTick$/i.test(e.name));
    if (tick && Number(tick.data.action) === 0 && BigInt(tick.data.feesClaimed.toString()) === 0n) return null;
  }
  tx.signatures = [];
  return sendSigned(tx, [crank], name);
}

const phaseOf = (pool) => (typeof pool.phase === 'object' ? Object.keys(pool.phase)[0] : String(pool.phase)).toLowerCase();

export async function crankOnce() {
  const programId = runtime.programId;
  const program = getProgram(programId);
  const cfg = await withRpc(() => program.account.config.fetch(pdas(programId).config), { label: 'fetchConfig' });
  const target = BigInt(cfg.settleTargetLamports.toString());
  const pools = await withRpc(() => program.account.pool.all(), { label: 'allPools' });
  const results = [];
  for (const { account } of pools) {
    const mint = account.mint.toBase58();
    const phase = phaseOf(account);
    try {
      const qm = account.quoteMint && account.quoteMint.toBase58() !== DEFAULT_KEY ? account.quoteMint.toBase58() : null;
      if (qm) {
        const pair = await pairFor(qm);
        if (!pair) continue;
        if (phase === 'curve' && BigInt(account.realSol.toString()) >= BigInt(pair.settleTarget)) {
          const sig = await crankIx('settle_pair', mint, account, cfg, pair);
          log.info(`settle_pair ${mint} ${sig}`);
          results.push({ mint, action: 'settle_pair', sig });
        } else if (phase === 'settled') {
          const sig = await crankIx('engine_tick_pair', mint, account, cfg, pair);
          if (sig) {
            log.info(`engine_tick_pair ${mint} ${sig}`);
            results.push({ mint, action: 'engine_tick_pair', sig });
          }
        }
        continue;
      }
      if (phase === 'curve' && BigInt(account.realSol.toString()) >= target) {
        const sig = await crankIx('settle', mint, account, cfg);
        log.info(`settle ${mint} ${sig}`);
        results.push({ mint, action: 'settle', sig });
      } else if (phase === 'settled' && Number(cfg.raydiumSplitBps) > 0 && BigInt(account.raydiumSolReserved.toString()) > 0n
        && account.raydiumPool.equals(PublicKey.default)) {
        const sig = await crankIx('settle_raydium', mint, account, cfg);
        log.info(`settle_raydium ${mint} ${sig}`);
        results.push({ mint, action: 'settle_raydium', sig });
      } else if (phase === 'settled') {
        const sig = await crankIx('engine_tick', mint, account, cfg);
        if (sig) {
          log.info(`engine_tick ${mint} ${sig}`);
          results.push({ mint, action: 'engine_tick', sig });
        }
      }
    } catch (e) {
      const anchorLine = (e.logs || e.transactionLogs || []).find((l) => /AnchorError|Error Code|failed:/.test(l));
      const msg = `${String(e.message || e).split('\n')[0]} ${anchorLine || ''}`;
      // engine_tick with nothing to do is expected to be rejected by the program
      if (!/NothingToDo|TickTooSoon|0x17/.test(msg)) log.warn(`crank ${phase} ${mint}: ${msg.slice(0, 200)}`);
    }
  }
  await db.state.updateOne({ key: 'crank_last' }, { $set: { value: { at: new Date(), pools: pools.length, actions: results.length } } }, { upsert: true });
  return results;
}

export function startCrank() {
  const loop = async () => {
    try { await crankOnce(); } catch (e) { log.warn(`crank: ${e.message}`); }
    setTimeout(loop, config.crankIntervalMs);
  };
  loop();
}
