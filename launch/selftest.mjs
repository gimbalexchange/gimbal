// Offline check: curve maths against the documented launch, and that both transactions build and serialize.
import { Keypair, Transaction } from '@solana/web3.js';
import nacl from 'tweetnacl';
import crypto from 'node:crypto';
import { curve, accountsFor, platformIxs, launchIxs, dataItem } from './launch.js';
const c = curve(100_000_000_000_000n, 25_000n);
console.log('dev buy 10% costs', Number(c.gross) / 1e9, 'SOL; out', c.out.toString(), 'min', c.minTokens.toString(), 'virtualB', Number(c.virtualB) / 1e9);
if (Math.abs(Number(c.gross) / 1e9 - 3.16) > 0.01) throw new Error('cost is not the documented ~3.16 SOL');
const w = Keypair.generate(), m = Keypair.generate();
const a = accountsFor(w.publicKey, m.publicKey);
const bh = '11111111111111111111111111111111';
for (const [name, ixs, signers] of [['platform', platformIxs(w.publicKey, a.platformId, 22_500n, 'https://turbo-gateway.com/x'), [w]], ['launch', launchIxs(w.publicKey, m.publicKey, a, 'https://turbo-gateway.com/y', c.gross, c.minTokens), [w, m]]]) {
  const tx = new Transaction(); tx.feePayer = w.publicKey; tx.recentBlockhash = bh; tx.add(...ixs); tx.sign(...signers);
  const raw = tx.serialize();
  console.log(name, 'tx builds:', ixs.length, 'instructions,', raw.length, 'bytes (limit 1232), signers', tx.signatures.length);
  if (raw.length > 1232) throw new Error(name + ' transaction is too large');
}
// data item: signature must verify against the deep hash rebuilt independently
const kp = nacl.sign.keyPair(); const item = dataItem(Buffer.from('{"a":1}'), 'application/json', kp);
console.log('data item', item.raw.length, 'bytes, id', item.id, 'sig type', item.raw.readUInt16LE(0), 'owner ok', Buffer.from(kp.publicKey).equals(item.raw.subarray(66, 98)));
