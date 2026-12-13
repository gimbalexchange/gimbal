import fs from 'node:fs';
import {
  PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY, sendAndConfirmRawTransaction,
} from '@solana/web3.js';
import { config, LAMPORTS } from './config.js';
import bs58 from 'bs58';
import { withRpc } from './rpc.js';
import { log } from './log.js';

// BPF Upgradeable Loader, implemented directly (no Solana CLI).
export const LOADER_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const BUFFER_META = 37; // enum tag (4) + Option<Pubkey> authority (1 + 32)
const PROGRAM_SIZE = 36; // enum tag (4) + programdata address (32)
const PROGRAMDATA_META = 45; // enum tag (4) + slot (8) + Option<Pubkey> (1 + 32)

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }

export const ix = {
  initializeBuffer: (buffer, authority) => new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: false, isWritable: false },
    ],
    data: u32(0),
  }),
  write: (buffer, authority, offset, bytes) => new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([u32(1), u32(offset), u64(bytes.length), bytes]),
  }),
  deployWithMaxDataLen: (payer, programData, program, buffer, authority, maxDataLen) => new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([u32(2), u64(maxDataLen)]),
  }),
  close: (account, recipient, authority) => new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: recipient, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: u32(5),
  }),
  upgrade: (programData, program, buffer, spill, authority) => new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: spill, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: u32(3),
  }),
  extend: (programData, program, payer, bytes) => new TransactionInstruction({
    programId: LOADER_ID,
    keys: [
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: payer, isSigner: true, isWritable: true },
    ],
    data: Buffer.concat([u32(6), u32(bytes)]),
  }),
};

export const programDataAddress = (programId) =>
  PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER_ID)[0];

export function readSo() {
  return fs.readFileSync(config.programSoPath);
}

// Exact SOL needed: buffer rent + programdata rent (MAX_DATA_LEN_FACTOR x size) +
// program account rent + one signature fee per write tx + the deploy txs + buffer.
export async function deployCost(soLen) {
  const maxDataLen = Math.ceil(soLen * config.maxDataLenFactor);
  const chunks = Math.ceil(soLen / config.writeChunkBytes);
  const [bufRent, pdRent, progRent] = await withRpc((c) => Promise.all([
    c.getMinimumBalanceForRentExemption(BUFFER_META + soLen),
    c.getMinimumBalanceForRentExemption(PROGRAMDATA_META + maxDataLen),
    c.getMinimumBalanceForRentExemption(PROGRAM_SIZE),
  ]), { label: 'rent' });
  const perTxFee = 5000 + Math.ceil((config.priorityMicroLamports * 10000) / 1e6);
  const fees = (chunks + 4) * perTxFee * 2; // x2 covers retries
  const buffer = Math.round(config.deployBufferSol * LAMPORTS);
  return {
    soLen, maxDataLen, chunks, bufRent, pdRent, progRent, fees, buffer,
    total: bufRent + pdRent + progRent + fees + buffer,
  };
}

async function send(tx, signers, label) {
  return withRpc(async (c) => {
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash(config.commitment);
    tx.recentBlockhash = blockhash;
    tx.lastValidBlockHeight = lastValidBlockHeight;
    tx.feePayer = signers[0].publicKey;
    tx.signatures = [];
    tx.sign(...signers);
    return sendAndConfirmRawTransaction(c, tx.serialize(), { blockhash, lastValidBlockHeight, signature: bs58.encode(tx.signature) }, { commitment: config.commitment, skipPreflight: false });
  }, { label });
}

const priority = () => ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports });

// Creates (or reuses) the buffer, writes every chunk that differs from the .so and checks the result.
async function writeBuffer({ payer, bufferKp, so, bufRent }) {
  let bufInfo = await withRpc((c) => c.getAccountInfo(bufferKp.publicKey), { label: 'getBuffer' });
  if (bufInfo && bufInfo.data.length !== BUFFER_META + so.length) {
    // a buffer left from an earlier build of a different size: close it (its rent comes back) and start over
    const sig = await send(new Transaction().add(priority(), ix.close(bufferKp.publicKey, payer.publicKey, payer.publicKey)), [payer], 'closeBuffer');
    log.info(`closed old buffer ${bufferKp.publicKey.toBase58()} (${bufInfo.data.length - BUFFER_META} bytes), rent returned: ${sig}`);
    bufInfo = null;
  }
  if (!bufInfo) {
    const tx = new Transaction().add(
      priority(),
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: bufferKp.publicKey,
        lamports: bufRent,
        space: BUFFER_META + so.length,
        programId: LOADER_ID,
      }),
      ix.initializeBuffer(bufferKp.publicKey, payer.publicKey),
    );
    const sig = await send(tx, [payer, bufferKp], 'createBuffer');
    log.info(`buffer ${bufferKp.publicKey.toBase58()} created: ${sig}`);
    bufInfo = await withRpc((c) => c.getAccountInfo(bufferKp.publicKey), { label: 'getBuffer' });
  }

  const onchain = bufInfo.data.subarray(BUFFER_META);
  const chunkSize = config.writeChunkBytes;
  const pending = [];
  for (let off = 0; off < so.length; off += chunkSize) {
    const bytes = so.subarray(off, Math.min(off + chunkSize, so.length));
    if (!onchain.subarray(off, off + bytes.length).equals(bytes)) pending.push(off);
  }
  log.info(`writing ${pending.length}/${Math.ceil(so.length / chunkSize)} chunks to buffer`);

  let done = 0;
  for (let round = 0; round < 5 && pending.length; round++) {
    const failed = [];
    for (let i = 0; i < pending.length; i += config.writeConcurrency) {
      const batch = pending.slice(i, i + config.writeConcurrency);
      await Promise.all(batch.map(async (off) => {
        const bytes = Buffer.from(so.subarray(off, Math.min(off + chunkSize, so.length)));
        try {
          await send(new Transaction().add(priority(), ix.write(bufferKp.publicKey, payer.publicKey, off, bytes)), [payer], 'write');
          done++;
        } catch (e) {
          failed.push(off);
        }
      }));
      if (done % 100 < config.writeConcurrency) log.info(`buffer write progress ${done}/${pending.length}`);
    }
    pending.length = 0;
    pending.push(...failed);
    if (failed.length) log.warn(`${failed.length} chunk writes failed, retrying`);
  }
  if (pending.length) throw new Error(`buffer write incomplete (${pending.length} chunks)`);

  // verify whole buffer before deploying
  const verify = await withRpc((c) => c.getAccountInfo(bufferKp.publicKey), { label: 'verifyBuffer' });
  if (!verify.data.subarray(BUFFER_META).equals(so)) throw new Error('buffer contents do not match program binary');

}

// Deploys (or resumes deploying) the program. Resumable: the buffer and program
// keypairs are stored insert-only, and on restart only chunks whose on-chain
// bytes differ from the .so are rewritten.
export async function deployProgram({ payer, programKp, bufferKp, so }) {
  const programId = programKp.publicKey;
  const programData = programDataAddress(programId);

  const existingProgram = await withRpc((c) => c.getAccountInfo(programId), { label: 'getProgram' });
  if (existingProgram && existingProgram.executable) {
    log.info(`program ${programId.toBase58()} already deployed`);
    return { programId, programData, signature: null };
  }

  const cost = await deployCost(so.length);
  await writeBuffer({ payer, bufferKp, so, bufRent: cost.bufRent });

  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }),
    priority(),
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: programId,
      lamports: cost.progRent,
      space: PROGRAM_SIZE,
      programId: LOADER_ID,
    }),
    ix.deployWithMaxDataLen(payer.publicKey, programData, programId, bufferKp.publicKey, payer.publicKey, cost.maxDataLen),
  );
  const signature = await send(tx, [payer, programKp], 'deploy');
  log.info(`program deployed ${programId.toBase58()} tx ${signature}`);
  return { programId, programData, signature };
}

// True when the deployed program's bytes are exactly `so`.
export async function deployedMatches(programId, so) {
  const pd = await withRpc((c) => c.getAccountInfo(programDataAddress(programId)), { label: 'getProgramData' });
  if (!pd) return false;
  const code = pd.data.subarray(PROGRAMDATA_META);
  return code.subarray(0, so.length).equals(so) && code.subarray(so.length).every((b) => b === 0);
}

// Replaces the deployed program with `so` (the payer must be the upgrade authority). The program
// account grows first if the new build is larger. The buffer's rent comes back to the payer.
export async function upgradeProgram({ payer, programId, bufferKp, so }) {
  if (await deployedMatches(programId, so)) return { signature: null, upToDate: true };
  const programData = programDataAddress(programId);
  const pd = await withRpc((c) => c.getAccountInfo(programData), { label: 'getProgramData' });
  const capacity = pd.data.length - PROGRAMDATA_META;
  if (so.length > capacity) {
    const sig = await send(new Transaction().add(priority(), ix.extend(programData, programId, payer.publicKey, so.length - capacity)), [payer], 'extend');
    log.info(`program grown by ${so.length - capacity} bytes: ${sig}`);
  }
  const bufRent = await withRpc((c) => c.getMinimumBalanceForRentExemption(BUFFER_META + so.length), { label: 'rent' });
  await writeBuffer({ payer, bufferKp, so, bufRent });
  const signature = await send(new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }),
    priority(),
    ix.upgrade(programData, programId, bufferKp.publicKey, payer.publicKey, payer.publicKey),
  ), [payer], 'upgrade');
  log.info(`program upgraded ${programId.toBase58()} tx ${signature}`);
  return { signature, upToDate: false };
}
