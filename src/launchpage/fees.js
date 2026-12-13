// Fee claims for the private launch page, ported from the owner's shortflare fees.js and postbond.js.
//   before bonding  the curve fees in the platform vault
//   after bonding   the creator fee from the Raydium pool and the locked liquidity fees (postbond.js)
// checkFees only simulates (it needs no key). claimFees simulates each claim, then sends it.
// Everything lands in the dev wallet as plain SOL (the locked liquidity also pays its token half in the coin).
import * as R from '@raydium-io/raydium-sdk-v2';
import { Transaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction } from '@solana/spl-token';
import { claimPostBond } from './postbond.js';
import { WSOL, TOKEN_PROGRAM, CP_CONFIG } from './launch.js';
import { sendLegacy, sol } from './sol.js';

const PROG = R.LAUNCHPAD_PROGRAM;

function curveClaim(me) {
  const platformId = R.getPdaPlatformId(PROG, me).publicKey;
  const vault = R.getPdaPlatformVault(PROG, platformId, WSOL).publicKey;
  const wsolAta = getAssociatedTokenAddressSync(WSOL, me, false, TOKEN_PROGRAM);
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, WSOL, TOKEN_PROGRAM),
    R.claimPlatformFeeFromVault(PROG, platformId, me, R.getPdaPlatformFeeVaultAuth(PROG).publicKey, vault, wsolAta, WSOL, TOKEN_PROGRAM),
    createCloseAccountInstruction(wsolAta, me, me),
  ];
  return { vault, ixs };
}

// Simulates the curve claim as `me`. Returns the SOL the wallet would gain, or null when it fails.
async function simulateCurve(conn, me, ixs, say) {
  const tx = new Transaction();
  tx.feePayer = me; tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash; tx.add(...ixs);
  const before = BigInt(await conn.getBalance(me));
  const sim = await conn.simulateTransaction(tx, undefined, [me]);
  if (sim.value.err) {
    say('  curve fees simulation failed: ' + JSON.stringify(sim.value.err));
    for (const l of (sim.value.logs || []).slice(-6)) say('    ' + l);
    return null;
  }
  const gain = BigInt(sim.value.accounts?.[0]?.lamports ?? 0) - before;
  say('  curve fees dry run passes, the wallet receives ' + sol(gain));
  return gain;
}

async function run({ conn, wallet, owner, mint, say }) {
  const me = owner || wallet.publicKey;
  const before = BigInt(await conn.getBalance(me));
  const sigs = [];

  const { vault, ixs } = curveClaim(me);
  const have = await conn.getBalance(vault);
  say('curve fees waiting: ' + sol(have));
  if (have > 5_000_000) {
    const gain = await simulateCurve(conn, me, ixs, say);
    if (wallet && gain !== null && gain > 0n) {
      const sig = await sendLegacy(conn, ixs, wallet, 'curve fee claim');
      sigs.push(sig);
      say('  curve fees claimed: https://solscan.io/tx/' + sig);
    }
  } else say('  curve fees: nothing worth claiming yet');

  try {
    const r = await claimPostBond({ conn, ...(wallet ? { wallet } : { owner: me }), mint, cpConfig: CP_CONFIG, say });
    sigs.push(...(r?.sent || []));
  } catch (e) { say('pool fees skipped: ' + (e?.message || e)); }

  const after = BigInt(await conn.getBalance(me));
  return { lamports: after > before ? after - before : 0n, sigs };
}

export const checkFees = ({ conn, owner, mint, say }) => run({ conn, owner, mint, say });
export const claimFees = ({ conn, wallet, mint, say }) => run({ conn, wallet, mint, say });
