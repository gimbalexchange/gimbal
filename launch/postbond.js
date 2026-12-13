// Fees after the coin has bonded and moved to its Raydium pool:
//   1. the creator fee collected by the pool for the dev wallet (pool creator)
//   2. the trading fees earned by the locked liquidity, claimed with the fee key NFT the dev wallet holds
// Every claim is simulated first. With `owner` as a plain address (no key) this only simulates, nothing is sent.
import BN from 'bn.js';
import {
  Raydium, TxVersion, getCpmmPdaPoolId, getCpLockPda, CpmmPoolInfoLayout,
  CREATE_CPMM_POOL_PROGRAM, LOCK_CPMM_PROGRAM,
} from '@raydium-io/raydium-sdk-v2';
import { PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createCloseAccountInstruction } from '@solana/spl-token';

const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const sol = (l) => (Number(l) / 1e9).toFixed(6) + ' SOL';

export function cpmmPoolId(mint, cpConfig) {
  const [a, b] = Buffer.compare(mint.toBuffer(), WSOL.toBuffer()) < 0 ? [mint, WSOL] : [WSOL, mint];
  return getCpmmPdaPoolId(CREATE_CPMM_POOL_PROGRAM, cpConfig, a, b).publicKey;
}

// Simulates `tx` as the owner and returns how the owner's SOL balance changes (positive = received).
async function simulate(conn, tx, owner, label, say) {
  const before = BigInt(await conn.getBalance(owner));
  const sim = await conn.simulateTransaction(tx, undefined, [owner]);
  if (sim.value.err) {
    say('  ' + label + ' simulation failed: ' + JSON.stringify(sim.value.err));
    for (const l of (sim.value.logs || []).slice(-6)) say('    ' + l);
    return null;
  }
  const gain = BigInt(sim.value.accounts?.[0]?.lamports ?? 0) - before;
  say('  ' + label + ' dry run passes, the wallet receives ' + sol(gain));
  return gain;
}

export async function claimPostBond({ conn, wallet, owner, mint, cpConfig, say = console.log }) {
  const me = owner || wallet.publicKey;
  const canSend = Boolean(wallet);
  const poolId = cpmmPoolId(mint, cpConfig);
  const info = await conn.getAccountInfo(poolId);
  if (!info) { say('post bond  the coin has not moved to its Raydium pool yet, nothing to claim there'); return { sent: [] }; }
  const pool = CpmmPoolInfoLayout.decode(info.data);
  const solIsA = pool.mintA.equals(WSOL);
  say('pool       ' + poolId.toBase58());
  say('creator fee waiting: ' + sol(solIsA ? pool.creatorFeesMintA : pool.creatorFeesMintB) + ' and ' + String(solIsA ? pool.creatorFeesMintB : pool.creatorFeesMintA) + ' raw token units');

  const raydium = await Raydium.load({ connection: conn, owner: wallet || me, cluster: 'mainnet', disableLoadToken: true, disableFeatureCheck: true });
  const { poolInfo, poolKeys } = await raydium.cpmm.getPoolInfoFromRpc(poolId.toBase58());
  const sent = [];

  const wsolAta = getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM);
  async function run(label, build) {
    let built;
    try { built = await build(); } catch (e) { say('  ' + label + ' could not be built: ' + (e?.message || e)); return; }
    const tx = built.transaction;
    // Raydium pays SOL fees out as wrapped SOL. Close that account at the end so it lands as plain SOL.
    const closes = tx.instructions.some((ix) => ix.programId.equals(TOKEN_PROGRAM) && ix.data[0] === 9 && ix.keys[0]?.pubkey.equals(wsolAta));
    const touches = tx.instructions.some((ix) => ix.keys.some((k) => k.pubkey.equals(wsolAta)));
    if (touches && !closes) tx.add(createCloseAccountInstruction(wsolAta, me, me));
    tx.feePayer = me;
    tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
    const gain = await simulate(conn, tx, me, label, say);
    if (gain === null || !canSend) return;
    if (gain < 0n) { say('  ' + label + ': nothing worth claiming yet, skipped'); return; }
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    tx.recentBlockhash = blockhash;
    tx.signatures = [];
    tx.sign(wallet, ...(built.signers || []));
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
    for (;;) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) { say('  ' + label + ' failed on chain: ' + JSON.stringify(st.err)); return; }
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) break;
      if ((await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) { say('  ' + label + ' expired before landing, run the claim again'); return; }
      await new Promise((r) => setTimeout(r, 1500));
    }
    say('  ' + label + ' claimed: https://solscan.io/tx/' + sig);
    sent.push(sig);
  }

  // 1. creator fee
  const waiting = BigInt(pool.creatorFeesMintA.toString()) + BigInt(pool.creatorFeesMintB.toString());
  if (waiting > 0n) {
    await run('creator fee', () => raydium.cpmm.collectCreatorFees({ poolInfo, poolKeys, txVersion: TxVersion.LEGACY }));
  } else say('  creator fee: nothing waiting');

  // 2. locked liquidity: every fee key NFT in the wallet that belongs to this pool
  const toks = await conn.getParsedTokenAccountsByOwner(me, { programId: TOKEN_PROGRAM });
  const nfts = toks.value.map((t) => t.account.data.parsed.info).filter((i) => i.tokenAmount.decimals === 0 && i.tokenAmount.amount === '1').map((i) => new PublicKey(i.mint));
  let keys = 0;
  for (const nftMint of nfts) {
    const lock = await conn.getAccountInfo(getCpLockPda(LOCK_CPMM_PROGRAM, nftMint).publicKey);
    if (!lock || !lock.owner.equals(LOCK_CPMM_PROGRAM)) continue;
    if (lock.data.indexOf(poolId.toBuffer()) === -1) continue;      // a fee key for some other pool
    keys++;
    say('fee key    ' + nftMint.toBase58());
    await run('locked liquidity fees', () => raydium.cpmm.harvestLockLp({ poolInfo, poolKeys, nftMint, lpFeeAmount: new BN('18446744073709551615'), txVersion: TxVersion.LEGACY }));
  }
  if (!keys) say('  locked liquidity: no fee key for this pool in the wallet');
  return { sent };
}
