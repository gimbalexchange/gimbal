import bs58 from 'bs58';
import { sendAndConfirmRawTransaction } from '@solana/web3.js';
import { config } from './config.js';
import { withRpc } from './rpc.js';

// Signs with the backend's own keys and sends through the RPC fallback pool.
export async function sendSigned(tx, signers, label = 'tx') {
  return withRpc(async (c) => {
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash(config.commitment);
    tx.recentBlockhash = blockhash;
    tx.lastValidBlockHeight = lastValidBlockHeight;
    tx.feePayer = signers[0].publicKey;
    tx.signatures = [];
    tx.sign(...signers);
    return sendAndConfirmRawTransaction(c, tx.serialize(), { signature: bs58.encode(tx.signature), blockhash, lastValidBlockHeight }, { commitment: config.commitment });
  }, { label });
}

export async function sendVersioned(vtx, label = 'vtx') {
  return withRpc(async (c) => {
    const sig = await c.sendRawTransaction(vtx.serialize(), { skipPreflight: false, maxRetries: 3 });
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash(config.commitment);
    const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, config.commitment);
    if (r.value.err) throw new Error(`${label} failed: ${JSON.stringify(r.value.err)}`);
    return sig;
  }, { label });
}
