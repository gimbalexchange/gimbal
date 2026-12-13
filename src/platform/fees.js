// Claims every fee the platform token earns into the fee wallet (the wallet that launched it):
//   before bonding  the LaunchLab platform fee vaults and the curve creator fee vault
//   after bonding   the CPMM creator fee and the fees on the locked liquidity (Fee Key NFT)
// Ported from the Merkle launch page (fees.js, postbond.js). Each claim is simulated first and only
// sent when the wallet would gain more than `claimMin`. With `send: false` nothing is sent.
import BN from 'bn.js';
import * as R from '@raydium-io/raydium-sdk-v2';
import { PublicKey, Transaction } from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction,
  NATIVE_MINT, TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { config } from '../config.js';
import { withRpc } from '../rpc.js';
import { sendSigned } from '../send.js';
import { cpmmPoolId } from '../treasury.js';

const WSOL = NATIVE_MINT;
const PROG = R.LAUNCHPAD_PROGRAM;
const U64_MAX = new BN('18446744073709551615');
const sol = (l) => `${(Number(l) / 1e9).toFixed(6)} SOL`;

// Simulates `tx` as `me` and returns the change in me's SOL (positive = received), or null on failure.
async function gainOf(tx, me, label, say) {
  const { blockhash } = await withRpc((c) => c.getLatestBlockhash(config.commitment), { label: 'blockhash' });
  tx.feePayer = me;
  tx.recentBlockhash = blockhash;
  const before = BigInt(await withRpc((c) => c.getBalance(me, config.commitment), { label: 'balance' }));
  const sim = await withRpc((c) => c.simulateTransaction(tx, undefined, [me]), { label: `simulate ${label}` });
  if (sim.value.err) {
    say(`${label}: simulation failed ${JSON.stringify(sim.value.err)} ${(sim.value.logs || []).slice(-3).join(' | ')}`);
    return null;
  }
  return BigInt(sim.value.accounts?.[0]?.lamports ?? 0) - before;
}

// Wraps a claim that pays out wrapped SOL so it lands as plain SOL.
function unwrapped(me, ixs) {
  const wsol = getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM_ID);
  return new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(me, wsol, me, WSOL, TOKEN_PROGRAM_ID),
    ...ixs,
    createCloseAccountInstruction(wsol, me, me),
  );
}

// Raydium pays the platform fee into more than one SOL vault (owned by its platform fee vault authority),
// so besides the derived one, every WSOL vault the token's recent trades paid into is claimed too.
// The program itself refuses any vault that is not this platform's.
async function platformVaults(me, mint) {
  const platformId = R.getPdaPlatformId(PROG, me).publicKey;
  const auth = R.getPdaPlatformFeeVaultAuth(PROG).publicKey.toBase58();
  // the second vault aggregator routed trades paid into for $GMBL, found on chain
  const out = new Set([R.getPdaPlatformVault(PROG, platformId, WSOL).publicKey.toBase58(), 'H7RH4y6J3XuRMp1uN22iuaX7QbL6r71jbVxfncB35eTQ']);
  try {
    const pool = R.getPdaLaunchpadPoolId(PROG, mint, WSOL).publicKey;
    const sigs = (await withRpc((c) => c.getSignaturesForAddress(pool, { limit: 40 }), { label: 'poolSigs' })).filter((x) => !x.err).map((x) => x.signature);
    for (let i = 0; i < sigs.length; i += 20) {
      const txs = await withRpc((c) => c.getParsedTransactions(sigs.slice(i, i + 20), { maxSupportedTransactionVersion: 0 }), { label: 'poolTxs' });
      for (const t of txs) {
        for (const b of t?.meta?.postTokenBalances || []) {
          if (b.mint === WSOL.toBase58() && b.owner === auth) out.add(t.transaction.message.accountKeys[b.accountIndex].pubkey.toBase58());
        }
      }
    }
  } catch { /* the derived vault is still claimed */ }
  return { platformId, vaults: [...out].map((a) => new PublicKey(a)) };
}

function curveClaims(me, platformId, vaults) {
  const claims = vaults.map((vault) => ({
    label: 'curve platform fee', vault,
    ixs: [R.claimPlatformFeeFromVault(PROG, platformId, me, R.getPdaPlatformFeeVaultAuth(PROG).publicKey, vault,
      getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM_ID), WSOL, TOKEN_PROGRAM_ID)],
  }));
  const creatorVault = R.getPdaCreatorVault(PROG, me, WSOL).publicKey;
  claims.push({
    label: 'curve creator fee', vault: creatorVault,
    ixs: [R.claimCreatorFee(PROG, me, R.getPdaCreatorFeeVaultAuth(PROG).publicKey, creatorVault,
      getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM_ID), WSOL, TOKEN_PROGRAM_ID)],
  });
  return claims;
}

// One pass over every claim. Returns { claimed: [{ label, sig, lamports }], waiting } where waiting is
// the SOL the simulations showed (sent or not).
export async function claimAll({ wallet, mint, claimMin, send = true, say = () => {} }) {
  const me = wallet.publicKey;
  const m = new PublicKey(mint);
  const claimed = [];
  let waiting = 0n;

  async function attempt(label, tx, signers = []) {
    const gain = await gainOf(tx, me, label, say);
    if (gain === null) return;
    if (gain > 0n) waiting += gain;
    if (gain <= claimMin) { if (gain > 0n) say(`${label}: ${sol(gain)} waiting, not worth a transaction yet`); return; }
    if (!send) { say(`${label}: ${sol(gain)} ready to claim`); return; }
    tx.signatures = [];
    const sig = await sendSigned(tx, [wallet, ...signers], label);
    claimed.push({ label, sig, lamports: gain });
    say(`${label}: claimed ${sol(gain)} ${sig}`);
  }

  // before bonding: curve fees. A vault left with only its rent is skipped without a simulation.
  const { platformId, vaults } = await platformVaults(me, m);
  for (const c of curveClaims(me, platformId, vaults)) {
    const have = await withRpc((k) => k.getBalance(c.vault), { label: 'vault' });
    if (have <= 2_100_000) continue;
    await attempt(c.label, unwrapped(me, c.ixs));
  }

  // after bonding: the CPMM pool's creator fee and the locked liquidity's fees
  const poolId = cpmmPoolId(m);
  const info = await withRpc((c) => c.getAccountInfo(poolId), { label: 'cpmmPool' });
  if (info) {
    const pool = R.CpmmPoolInfoLayout.decode(info.data);
    await withRpc(async (conn) => {
      const raydium = await R.Raydium.load({ connection: conn, owner: wallet, cluster: 'mainnet', disableLoadToken: true, disableFeatureCheck: true });
      const { poolInfo, poolKeys } = await raydium.cpmm.getPoolInfoFromRpc(poolId.toBase58());
      const builds = [];
      if (BigInt(pool.creatorFeesMintA.toString()) + BigInt(pool.creatorFeesMintB.toString()) > 0n) {
        builds.push(['pool creator fee', () => raydium.cpmm.collectCreatorFees({ poolInfo, poolKeys, txVersion: R.TxVersion.LEGACY })]);
      }
      const toks = await conn.getParsedTokenAccountsByOwner(me, { programId: TOKEN_PROGRAM_ID });
      const nfts = toks.value.map((t) => t.account.data.parsed.info).filter((i) => i.tokenAmount.decimals === 0 && i.tokenAmount.amount === '1').map((i) => new PublicKey(i.mint));
      for (const nftMint of nfts) {
        const lock = await conn.getAccountInfo(R.getCpLockPda(R.LOCK_CPMM_PROGRAM, nftMint).publicKey);
        if (!lock || !lock.owner.equals(R.LOCK_CPMM_PROGRAM) || lock.data.indexOf(poolId.toBuffer()) === -1) continue;
        builds.push(['locked liquidity fees', () => raydium.cpmm.harvestLockLp({ poolInfo, poolKeys, nftMint, lpFeeAmount: U64_MAX, txVersion: R.TxVersion.LEGACY })]);
      }
      for (const [label, build] of builds) {
        let built;
        try { built = await build(); } catch (e) { say(`${label}: could not be built (${e?.message || e})`); continue; }
        const tx = built.transaction;
        const wsol = getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM_ID);
        const closes = tx.instructions.some((ix) => ix.programId.equals(TOKEN_PROGRAM_ID) && ix.data[0] === 9 && ix.keys[0]?.pubkey.equals(wsol));
        const touches = tx.instructions.some((ix) => ix.keys.some((k) => k.pubkey.equals(wsol)));
        if (touches && !closes) tx.add(createCloseAccountInstruction(wsol, me, me));
        await attempt(label, tx, built.signers || []);
      }
    }, { label: 'post bond claims' });
  }
  return { claimed, waiting };
}
