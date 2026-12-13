import BN from 'bn.js';
import * as R from '@raydium-io/raydium-sdk-v2';
import { PublicKey, Transaction, SystemProgram, ComputeBudgetProgram, LAMPORTS_PER_SOL } from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction,
  createCloseAccountInstruction, createBurnCheckedInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { config } from './config.js';
import { db } from './db.js';
import { withRpc } from './rpc.js';
import { log } from './log.js';
import { getProgram, pdas, pickAccounts, poolCandidates } from './program.js';
import { sendSigned } from './send.js';
import { runtime } from './bootstrap.js';
import { platformToken } from './token.js';

// Protocol treasury:
//   1) claim our program's protocol fees from every pool into the treasury wallet
//   2) spend treasury SOL above a reserve on TOKEN_CA
//        before bonding: Raydium LaunchLab buyExactIn (raw instruction, legacy tx)
//        after bonding:  the coin's Raydium CPMM pool (pool id derived from the after-bonding config)
//   3) burn every TOKEN_CA the treasury holds
// Every transaction is simulated before it is sent. The platform token's own fee
// claims (LaunchLab platform vault, CPMM creator fee, Fee Key NFT) are never
// touched here; those go to the fee wallet (src/platform/flow.js).

const WSOL = NATIVE_MINT;
const LAUNCHLAB = R.LAUNCHPAD_PROGRAM;
const GLOBAL_CONFIG = new PublicKey('6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX');
const CP_CONFIG = new PublicKey('2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB');
const FEE_DENOM = 1_000_000n;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const big = (v) => BigInt(v.toString());

export function cpmmPoolId(mint) {
  const [a, b] = Buffer.compare(mint.toBuffer(), WSOL.toBuffer()) < 0 ? [mint, WSOL] : [WSOL, mint];
  return R.getCpmmPdaPoolId(R.CREATE_CPMM_POOL_PROGRAM, CP_CONFIG, a, b).publicKey;
}

async function simulateOrThrow(tx, label) {
  const sim = await withRpc((c) => c.simulateTransaction(tx), { label: `simulate ${label}` });
  if (sim.value.err) {
    const logs = (sim.value.logs || []).slice(-5).join(' | ');
    throw new Error(`${label} simulation failed: ${JSON.stringify(sim.value.err)} ${logs}`);
  }
  return sim.value;
}

// Signs, simulates, then sends a legacy transaction from the treasury wallet.
async function simulateAndSend(tx, signers, label) {
  const { blockhash } = await withRpc((c) => c.getLatestBlockhash(config.commitment), { label: 'blockhash' });
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.signatures = [];
  tx.sign(...signers);
  await simulateOrThrow(tx, label);
  return sendSigned(tx, signers, label);
}

async function claimProtocolFees() {
  const programId = runtime.programId;
  const program = getProgram(programId);
  const pools = await withRpc(() => program.account.pool.all(), { label: 'allPools' });
  for (const { account } of pools) {
    if (big(account.protocolFeesAccrued ?? 0) === 0n) continue;
    const mint = account.mint;
    const signer = runtime.wallets.deployer.publicKey;
    const accounts = pickAccounts('claim_protocol_fees', {
      config: pdas(programId).config, pool: pdas(programId).pool(mint), mint, caller: signer,
      solVault: poolCandidates(programId, mint, signer).solVault,
      admin: signer, authority: signer, signer, payer: signer,
      protocolTreasury: runtime.wallets.treasury.publicKey, treasury: runtime.wallets.treasury.publicKey,
    });
    try {
      const ixn = await program.methods.claimProtocolFees().accountsPartial(accounts).instruction();
      const sig = await simulateAndSend(new Transaction().add(ixn), [runtime.wallets.deployer], 'claim_protocol_fees');
      log.info(`claimed protocol fees ${mint.toBase58()} ${sig}`);
    } catch (e) { log.warn(`claim_protocol_fees ${mint.toBase58()}: ${String(e.message).slice(0, 200)}`); }
  }
}

// Before bonding: LaunchLab buyExactIn, the same instruction builder the token's launch used.
export async function buildLaunchLabBuy(mint, lamports, me) {
  const poolId = R.getPdaLaunchpadPoolId(LAUNCHLAB, mint, WSOL).publicKey;
  const [poolInfo, gcInfo] = await withRpc((c) => c.getMultipleAccountsInfo([poolId, GLOBAL_CONFIG]), { label: 'launchlab' });
  if (!poolInfo) throw new Error('TOKEN_CA has no LaunchLab pool and no CPMM pool');
  const pool = R.LaunchpadPool.decode(poolInfo.data);
  const gc = R.LaunchpadConfig.decode(gcInfo.data);
  const platformInfo = await withRpc((c) => c.getAccountInfo(pool.platformId), { label: 'platform' });
  const platform = R.PlatformConfig.decode(platformInfo.data);

  // quote with the program's integer steps: fee on input, then constant product on virtual+real reserves
  const rate = big(gc.tradeFeeRate) + big(platform.feeRate) + big(platform.creatorFeeRate);
  const gross = BigInt(lamports);
  const net = gross - ceilDiv(gross * rate, FEE_DENOM);
  const inA = big(pool.virtualA) - big(pool.realA);
  const inB = big(pool.virtualB) + big(pool.realB);
  const out = (net * inA) / (inB + net);
  const minOut = (out * BigInt(10_000 - config.slippageBps)) / 10_000n;
  if (minOut <= 0n) throw new Error('LaunchLab quote is zero');

  const auth = R.getPdaLaunchpadAuth(LAUNCHLAB).publicKey;
  const ataA = getAssociatedTokenAddressSync(mint, me, false, TOKEN_PROGRAM_ID);
  const wsol = getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM_ID);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }),
    createAssociatedTokenAccountIdempotentInstruction(me, ataA, me, mint, TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(me, wsol, me, WSOL, TOKEN_PROGRAM_ID),
    SystemProgram.transfer({ fromPubkey: me, toPubkey: wsol, lamports: gross }),
    createSyncNativeInstruction(wsol),
    R.buyExactInInstruction(
      LAUNCHLAB, me, auth, pool.configId, pool.platformId, poolId, ataA, wsol, pool.vaultA, pool.vaultB, mint, WSOL,
      TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID,
      R.getPdaPlatformVault(LAUNCHLAB, pool.platformId, WSOL).publicKey,
      R.getPdaCreatorVault(LAUNCHLAB, pool.creator, WSOL).publicKey,
      new BN(gross.toString()), new BN(minOut.toString()), new BN(0),
    ),
    createCloseAccountInstruction(wsol, me, me),
  );
  return { tx, quote: out.toString(), minOut: minOut.toString() };
}

async function buyOnLaunchLab(mint, lamports) {
  const { tx, quote } = await buildLaunchLabBuy(mint, lamports, runtime.wallets.treasury.publicKey);
  const sig = await simulateAndSend(tx, [runtime.wallets.treasury], 'launchlab_buy');
  return { sig, venue: 'launchlab', quote };
}

// After bonding: swap SOL -> TOKEN_CA on the coin's Raydium CPMM pool.
export async function buildCpmmBuy(mint, lamports, me, poolId = cpmmPoolId(mint)) {
  // the whole SDK build runs on one connection, falling through the RPC list on failure
  return withRpc((conn) => buildCpmmBuyOn(conn, mint, lamports, me, poolId), { label: 'cpmmBuild' });
}

async function buildCpmmBuyOn(conn, mint, lamports, me, poolId) {
  const raydium = await R.Raydium.load({ connection: conn, owner: me, cluster: 'mainnet', disableLoadToken: true, disableFeatureCheck: true });
  const { poolInfo, poolKeys, rpcData } = await raydium.cpmm.getPoolInfoFromRpc(poolId.toBase58());
  const inputAmount = new BN(String(lamports));
  const baseIn = poolInfo.mintA.address === WSOL.toBase58();
  const outputIsB = baseIn; // input SOL is mintA -> output is mintB
  const creatorOnInput = rpcData.feeOn === 0 || (rpcData.feeOn === 1 && outputIsB) || (rpcData.feeOn === 2 && !outputIsB);
  const swapResult = R.CurveCalculator.swapBaseInput(
    inputAmount,
    baseIn ? rpcData.baseReserve : rpcData.quoteReserve,
    baseIn ? rpcData.quoteReserve : rpcData.baseReserve,
    rpcData.configInfo.tradeFeeRate,
    rpcData.enableCreatorFee ? rpcData.configInfo.creatorFeeRate : new BN(0),
    rpcData.configInfo.protocolFeeRate,
    rpcData.configInfo.fundFeeRate,
    creatorOnInput,
  );
  const { transaction } = await raydium.cpmm.swap({
    poolInfo, poolKeys, inputAmount, swapResult, baseIn,
    slippage: config.slippageBps / 10_000,
    txVersion: R.TxVersion.LEGACY,
    computeBudgetConfig: { units: 300_000, microLamports: config.priorityMicroLamports },
  });
  const mintInfo = await conn.getAccountInfo(mint);
  const outAta = getAssociatedTokenAddressSync(mint, me, false, mintInfo.owner);
  transaction.instructions.unshift(createAssociatedTokenAccountIdempotentInstruction(me, outAta, me, mint, mintInfo.owner));
  const wsol = getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM_ID);
  const touches = transaction.instructions.some((ix) => ix.keys.some((k) => k.pubkey.equals(wsol)));
  const closes = transaction.instructions.some((ix) => ix.programId.equals(TOKEN_PROGRAM_ID) && ix.data[0] === 9 && ix.keys[0]?.pubkey.equals(wsol));
  if (touches && !closes) transaction.add(createCloseAccountInstruction(wsol, me, me));
  return { tx: transaction, quote: swapResult.outputAmount.toString(), pool: poolId.toBase58() };
}

async function buyOnCpmm(mint, lamports) {
  const { tx, quote, pool } = await buildCpmmBuy(mint, lamports, runtime.wallets.treasury.publicKey);
  const sig = await simulateAndSend(tx, [runtime.wallets.treasury], 'cpmm_buy');
  return { sig, venue: 'raydium_cpmm', quote, pool };
}

export async function tokenPhase(mint) {
  const info = await withRpc((c) => c.getAccountInfo(cpmmPoolId(mint)), { label: 'cpmmPool' });
  return info ? 'cpmm' : 'launchlab';
}

async function burnAll(mint) {
  const treasury = runtime.wallets.treasury;
  const mintInfo = await withRpc((c) => c.getAccountInfo(mint), { label: 'mintInfo' });
  if (!mintInfo) throw new Error('TOKEN_CA mint not found on chain');
  const tokenProgram = mintInfo.owner;
  const decimals = mintInfo.data[44];
  const ata = getAssociatedTokenAddressSync(mint, treasury.publicKey, false, tokenProgram);
  const bal = await withRpc((c) => c.getTokenAccountBalance(ata).catch(() => null), { label: 'tokBal' });
  const amount = bal ? BigInt(bal.value.amount) : 0n;
  if (amount === 0n) return null;
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }),
    createBurnCheckedInstruction(ata, mint, treasury.publicKey, amount, decimals, [], tokenProgram),
  );
  const sig = await simulateAndSend(tx, [treasury], 'treasury_burn');
  return { sig, amount: amount.toString(), decimals };
}

export async function buyAndBurn(ca) {
  const mint = new PublicKey(ca);
  const treasury = runtime.wallets.treasury.publicKey;
  const bal = await withRpc((c) => c.getBalance(treasury), { label: 'treasuryBal' });
  const spend = bal - Math.round(config.treasuryKeepSol * LAMPORTS_PER_SOL);
  let buy = null;
  if (spend >= config.treasuryMinSol * LAMPORTS_PER_SOL) {
    const phase = await tokenPhase(mint);
    buy = phase === 'cpmm' ? await buyOnCpmm(mint, spend) : await buyOnLaunchLab(mint, spend);
    log.info(`treasury bought TOKEN_CA on ${buy.venue} with ${spend / LAMPORTS_PER_SOL} SOL ${buy.sig}`);
  }
  const burn = await burnAll(mint);
  if (burn) {
    await db.treasury_burns.insertOne({
      signature: burn.sig, swapSignature: buy?.sig || null, venue: buy?.venue || null,
      solSpent: buy ? spend : 0, tokensBurned: burn.amount, decimals: burn.decimals, at: new Date(),
    });
    log.info(`treasury burned ${burn.amount} TOKEN_CA base units ${burn.sig}`);
  }
  return { buy, burn };
}

export async function treasuryOnce() {
  await claimProtocolFees();
  const token = await platformToken();
  if (token && config.cluster === 'mainnet-beta') await buyAndBurn(token.ca);
}

export function startTreasury() {
  const loop = async () => {
    try { await treasuryOnce(); } catch (e) { log.warn(`treasury: ${e.message}`); }
    setTimeout(loop, config.treasuryIntervalMs);
  };
  setTimeout(loop, 30000);
}
