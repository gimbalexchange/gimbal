// Small Solana helpers, copied unchanged from the owner's shortflare sol.js.
import bs58 from 'bs58';
import { Keypair, Transaction } from '@solana/web3.js';

export function loadWallet(raw) {
  raw = (raw || '').trim();
  if (!raw) throw new Error('DEV_PRIVATE_KEY is missing');
  const bytes = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
  return bytes.length === 32 ? Keypair.fromSeed(bytes) : Keypair.fromSecretKey(bytes);
}
export const sol = (l) => (Number(l) / 1e9).toFixed(6) + ' SOL';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits for a sent signature. Returns true when confirmed, false when it expired. Throws when it failed on chain.
export async function confirm(conn, sig, lastValidBlockHeight) {
  for (;;) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error('failed on chain: ' + JSON.stringify(st.err));
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return true;
    if ((await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) return false;
    await sleep(1500);
  }
}

// Sends a legacy transaction built from instructions, retrying with a fresh blockhash if it expires.
// `wallet` is the fee payer, or a list of signers with the fee payer first.
export async function sendLegacy(conn, ixs, wallet, label) {
  const signers = Array.isArray(wallet) ? wallet : [wallet];
  wallet = signers[0];
  for (let attempt = 0; attempt < 4; attempt++) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    const tx = new Transaction();
    tx.feePayer = wallet.publicKey; tx.recentBlockhash = blockhash; tx.add(...ixs);
    tx.sign(...signers);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
    if (await confirm(conn, sig, lastValidBlockHeight)) return sig;
  }
  throw new Error(label + ' did not land after 4 tries');
}
