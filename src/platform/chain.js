// The engine wallet on chain: balances, burns and sending, through the app's RPC fallback list.
import bs58 from 'bs58';
import { PublicKey, Transaction, ComputeBudgetProgram } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createBurnInstruction, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { config } from '../config.js';
import { withRpc } from '../rpc.js';

export function createChain({ keypair, mint, cuLimit = 400_000, cuPrice = config.priorityMicroLamports }) {
  const owner = keypair.publicKey;
  const mintPk = new PublicKey(mint);
  const coinAta = getAssociatedTokenAddressSync(mintPk, owner, false, TOKEN_PROGRAM_ID);

  let bh = null;
  async function blockhashFor(wait) {
    // beats reuse a recent blockhash for 20 seconds, everything else takes a fresh one
    if (!wait && bh && Date.now() - bh.at < 20_000) return bh;
    const r = await withRpc((c) => c.getLatestBlockhash(config.commitment), { label: 'blockhash' });
    bh = { ...r, at: Date.now() };
    return bh;
  }

  async function signAndSend(tx, signers, wait) {
    const { blockhash, lastValidBlockHeight } = await blockhashFor(wait);
    tx.recentBlockhash = blockhash; tx.lastValidBlockHeight = lastValidBlockHeight; tx.feePayer = owner;
    tx.signatures = [];
    tx.sign(keypair, ...signers);
    const raw = tx.serialize();
    const sig = bs58.encode(tx.signature);
    await withRpc((c) => c.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3, preflightCommitment: config.commitment }), { label: 'engine send' });
    if (!wait) return sig;
    const res = await withRpc((c) => c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, config.commitment), { label: 'engine confirm' });
    if (res.value.err) throw new Error(`transaction failed ${JSON.stringify(res.value.err)}`);
    return sig;
  }

  return {
    owner,
    async balance() { return BigInt(await withRpc((c) => c.getBalance(owner, config.commitment), { label: 'engine balance' })); },
    async tokenBalance() {
      const r = await withRpc((c) => c.getTokenAccountBalance(coinAta, config.commitment).catch(() => null), { label: 'engine tokens' });
      return r ? BigInt(r.value.amount) : 0n;
    },
    burnIx(amount, ata = coinAta, program = TOKEN_PROGRAM_ID) { return createBurnInstruction(ata, mintPk, owner, BigInt(amount), [], program); },
    async send(ixs, signers = [], { wait = true } = {}) {
      const tx = new Transaction().add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }), ...ixs);
      return signAndSend(tx, signers, wait);
    },
    async statuses(sigs) {
      const r = await withRpc((c) => c.getSignatureStatuses(sigs, { searchTransactionHistory: false }), { label: 'engine statuses' });
      return r.value.map((v) => v && (v.confirmationStatus ? v : null));
    },
  };
}
