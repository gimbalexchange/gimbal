// Wind down: every wallet this app created sends what it holds to the dev wallet, then the pool
// program is closed and its rent goes to the dev wallet too. Fees are not claimed. Each step checks
// what is still there, so the job can run again after a failure and only finishes what is left.
import { PublicKey, Transaction, SystemProgram, ComputeBudgetProgram, TransactionInstruction } from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, createCloseAccountInstruction, NATIVE_MINT,
} from '@solana/spl-token';
import { db } from './db.js';
import { withRpc } from './rpc.js';
import { sendSigned } from './send.js';
import { log } from './log.js';
import { createCpmmVenue } from './platform/venues.js';
import { cpmmPoolId } from './treasury.js';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';

const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const FEE = 10_000;
const say = (m) => log.info(`[wind down] ${m}`);

async function tokenAccounts(owner) {
  const out = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const r = await withRpc((c) => c.getParsedTokenAccountsByOwner(owner, { programId }), { label: 'tokenAccounts' });
    for (const { pubkey, account } of r.value) {
      const i = account.data.parsed.info;
      out.push({ pubkey, programId, mint: new PublicKey(i.mint), amount: BigInt(i.tokenAmount.amount), decimals: i.tokenAmount.decimals });
    }
  }
  return out;
}

// Pulls any pool share out, moves every token to the dev wallet, closes the empty accounts and
// sends the SOL last.
async function sweepWallet(kp, dev, label) {
  const owner = kp.publicKey;
  // the engine's share of the $GMBL Raydium pool comes back out first
  const accounts = await tokenAccounts(owner);
  for (const t of accounts) {
    if (t.amount === 0n) continue;
    const venue = createCpmmVenue({ mint: t.mint, owner, poolId: cpmmPoolId(t.mint) });
    const w = await venue.withdrawAllIxs().catch(() => null);
    if (w) {
      try {
        const sig = await sendSigned(new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ...w.ixs), [dev, kp], `${label} withdraw liquidity`);
        await new Promise((r) => setTimeout(r, 4000));
        say(`${label}: pool share withdrawn ${sig}`);
      } catch (e) {
        log.warn(`[wind down] ${label} withdraw: ${e.message}`);
      }
    }
  }
  for (const t of await tokenAccounts(owner)) {
    const tx = new Transaction();
    if (t.mint.equals(NATIVE_MINT)) {
      tx.add(createCloseAccountInstruction(t.pubkey, owner, owner, [], t.programId)); // unwraps into the wallet's SOL
    } else {
      if (t.amount > 0n) {
        const to = getAssociatedTokenAddressSync(t.mint, dev.publicKey, true, t.programId);
        tx.add(
          createAssociatedTokenAccountIdempotentInstruction(dev.publicKey, to, dev.publicKey, t.mint, t.programId),
          createTransferCheckedInstruction(t.pubkey, t.mint, to, owner, t.amount, t.decimals, [], t.programId),
        );
      }
      tx.add(createCloseAccountInstruction(t.pubkey, dev.publicKey, owner, [], t.programId));
    }
    try {
      const sig = await sendSigned(tx, [dev, kp], `${label} token ${t.mint.toBase58()}`);
      say(`${label}: ${t.amount > 0n ? `${t.amount} of ${t.mint.toBase58()} sent, ` : ''}account closed ${sig}`);
    } catch (e) {
      log.warn(`[wind down] ${label} token ${t.mint.toBase58()}: ${e.message}`);
    }
  }
  const bal = await withRpc((c) => c.getBalance(owner), { label: 'balance' });
  if (bal > FEE) {
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: dev.publicKey, lamports: bal - 5000 }));
    tx.feePayer = owner;
    const sig = await sendSigned(tx, [kp], `${label} sweep`);
    say(`${label}: ${(bal - 5000) / 1e9} SOL sent to the dev wallet ${sig}`);
  }
}

async function closeProgram(programId, dev) {
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER)[0];
  const info = await withRpc((c) => c.getAccountInfo(programData), { label: 'programData' });
  if (!info) return say('program already closed');
  const ix = new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: dev.publicKey, isSigner: false, isWritable: true },
      { pubkey: dev.publicKey, isSigner: true, isWritable: false },
      { pubkey: programId, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([5, 0, 0, 0]), // Close
  });
  const sig = await sendSigned(new Transaction().add(ix), [dev], 'close program');
  say(`program closed, ${info.lamports / 1e9} SOL returned to the dev wallet ${sig}`);
}

// true once the program is gone, so the rest of the app knows not to start its on-chain loops
export async function programClosed(programId) {
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER)[0];
  return !(await withRpc((c) => c.getAccountInfo(programData), { label: 'programData' }));
}

export async function windDown({ programId, dev }) {
  if (!dev) throw new Error('wind down needs the dev key');
  say(`sending everything to ${dev.publicKey.toBase58()}`);
  const rows = await db.wallets.find({}).toArray();
  for (const r of rows) {
    if (r.role === 'program') continue;
    const kp = Keypair.fromSecretKey(bs58.decode(r.secretKey));
    if (kp.publicKey.equals(dev.publicKey)) continue;
    try {
      await sweepWallet(kp, dev, r.role);
    } catch (e) {
      log.warn(`[wind down] ${r.role}: ${e.message}`);
    }
  }
  await closeProgram(programId, dev);
  say('done');
}

