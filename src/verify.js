// Verified build for Solscan and other explorers (OtterSec's verify program).
//
// artifacts/verify.json names the public commit and the build arguments that reproduce
// artifacts/living_pool.so byte for byte in the official verifiable build image. With the
// upgrade authority's key this module:
//   1. upgrades the deployed program to that exact build (skipped when it already matches)
//   2. writes the build parameters to the verify program's PDA for (authority, program)
// OtterSec then rebuilds from the commit and marks the program verified when the hashes match.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from '@solana/web3.js';
import { config } from './config.js';
import { withRpc } from './rpc.js';
import { sendSigned as sendTx } from './send.js';
import { readSo, upgradeProgram, deployedMatches, programDataAddress } from './deployer.js';
import { getOrCreateAux } from './wallets.js';

const VERIFY_PROGRAM = new PublicKey('verifycLy8mB96wd9wqq3WDXQwM4oU6r42Th37Db9fC');
const INITIALIZE = Buffer.from([175, 175, 109, 31, 13, 152, 155, 237]);
const UPDATE = Buffer.from([219, 200, 88, 176, 158, 63, 253, 127]);

const str = (s) => { const b = Buffer.from(String(s), 'utf8'); const n = Buffer.alloc(4); n.writeUInt32LE(b.length); return Buffer.concat([n, b]); };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const vecStr = (a) => { const n = Buffer.alloc(4); n.writeUInt32LE(a.length); return Buffer.concat([n, ...a.map(str)]); };

export function readVerifySpec() {
  const file = new URL('../artifacts/verify.json', import.meta.url);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

export const buildParamsPda = (authority, programId) =>
  PublicKey.findProgramAddressSync([Buffer.from('otter_verify'), authority.toBuffer(), programId.toBuffer()], VERIFY_PROGRAM)[0];

export async function verifyProgram({ authority, programId, say = () => {} }) {
  const spec = readVerifySpec();
  if (!spec) throw new Error('artifacts/verify.json is missing');
  const so = readSo();
  const hash = crypto.createHash('sha256').update(so).digest('hex');
  if (spec.hash && spec.hash !== hash) throw new Error('artifacts/living_pool.so does not match the hash in artifacts/verify.json');

  if (await deployedMatches(programId, so)) say('program   already runs the verifiable build ' + hash);
  else {
    say('program   upgrading to the verifiable build ' + hash);
    const bufferKp = await getOrCreateAux(`upgrade-buffer:${hash.slice(0, 16)}`);
    const r = await upgradeProgram({ payer: authority, programId, bufferKp, so });
    say('upgraded  https://solscan.io/tx/' + r.signature);
  }

  const pd = await withRpc((c) => c.getAccountInfo(programDataAddress(programId)), { label: 'getProgramData' });
  const deployedSlot = pd.data.readBigUInt64LE(4);
  const pda = buildParamsPda(authority.publicKey, programId);
  const exists = await withRpc((c) => c.getAccountInfo(pda), { label: 'getBuildParams' });
  const data = Buffer.concat([exists ? UPDATE : INITIALIZE, str(spec.version), str(spec.repo), str(spec.commit), vecStr(spec.args), u64(deployedSlot)]);
  const ix = new TransactionInstruction({
    programId: VERIFY_PROGRAM,
    keys: [
      { pubkey: pda, isSigner: false, isWritable: true },
      { pubkey: authority.publicKey, isSigner: true, isWritable: true },
      { pubkey: programId, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  const sig = await sendTx(new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }), ix), [authority], 'verify');
  say('build parameters ' + (exists ? 'updated' : 'recorded') + ': https://solscan.io/tx/' + sig);
  return { pda: pda.toBase58(), signature: sig, hash };
}
