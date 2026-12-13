import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { db } from './db.js';
import { log } from './log.js';

// Insert-only key store. A key is generated once per role, written to the
// backup collection first, then inserted into the wallets collection.
// Nothing here ever updates, replaces or deletes a stored secret key.
export const ROLES = ['deployer', 'crank', 'treasury'];

async function backup(role, kp) {
  await db.wallet_backups.insertOne({
    role,
    publicKey: kp.publicKey.toBase58(),
    secretKey: bs58.encode(kp.secretKey),
    createdAt: new Date(),
  });
}

export async function getOrCreateWallet(role) {
  return (await walletFor(role)).kp;
}

// Same as getOrCreateWallet, and tells whether this call made the key.
export async function walletFor(role) {
  const existing = await db.wallets.findOne({ role });
  if (existing) return { kp: Keypair.fromSecretKey(bs58.decode(existing.secretKey)), created: false };

  const kp = Keypair.generate();
  await backup(role, kp);
  try {
    await db.wallets.insertOne({
      role,
      publicKey: kp.publicKey.toBase58(),
      secretKey: bs58.encode(kp.secretKey),
      createdAt: new Date(),
    });
    log.info(`created ${role} wallet ${kp.publicKey.toBase58()}`);
    return { kp, created: true };
  } catch (e) {
    if (e?.code === 11000) {
      // another boot won the race; its key stays, ours stays in the backup collection
      const winner = await db.wallets.findOne({ role });
      return { kp: Keypair.fromSecretKey(bs58.decode(winner.secretKey)), created: false };
    }
    throw e;
  }
}

export async function loadWallets() {
  const out = {};
  for (const r of ROLES) out[r] = await getOrCreateWallet(r);
  return out;
}

// Keys that exist only for a single step (the deploy buffer) use the same
// insert-only path under a namespaced role.
export async function getOrCreateAux(role) {
  return getOrCreateWallet(role);
}

// Stores an existing keypair (e.g. the program keypair shipped in /artifacts,
// whose address is the program's declared id) under a role, insert-only.
export async function importWallet(role, kp) {
  const existing = await db.wallets.findOne({ role });
  if (existing) return Keypair.fromSecretKey(bs58.decode(existing.secretKey));
  await backup(role, kp);
  try {
    await db.wallets.insertOne({ role, publicKey: kp.publicKey.toBase58(), secretKey: bs58.encode(kp.secretKey), createdAt: new Date() });
  } catch (e) {
    if (e?.code !== 11000) throw e;
    const winner = await db.wallets.findOne({ role });
    return Keypair.fromSecretKey(bs58.decode(winner.secretKey));
  }
  return kp;
}

export async function backupOnly(role, kp) {
  await backup(role, kp);
}
