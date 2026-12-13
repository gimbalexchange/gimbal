import { MongoClient } from 'mongodb';
import { config } from './config.js';

// The cluster is shared with other projects: every collection this app uses
// carries config.collectionPrefix and nothing else is ever read or written.
const NAMES = [
  'wallets', 'wallet_backups', 'state', 'coins', 'trades', 'catches', 'releases',
  'burns', 'settles', 'engine_ticks', 'fee_claims', 'treasury_burns', 'cursor', 'platform',
  'launch_kv', 'launch_keys',
];

let client;
export const db = {};

export async function connectDb() {
  if (!config.mongoUri) throw new Error('MONGO_URI is required');
  client = new MongoClient(config.mongoUri, { maxPoolSize: 20 });
  await client.connect();
  const d = client.db(config.dbName);
  for (const n of NAMES) db[n] = d.collection(config.collectionPrefix + n);

  await db.wallets.createIndex({ role: 1 }, { unique: true });
  await db.wallets.createIndex({ publicKey: 1 }, { unique: true });
  await db.wallet_backups.createIndex({ publicKey: 1 });
  await db.state.createIndex({ key: 1 }, { unique: true });
  await db.coins.createIndex({ mint: 1 }, { unique: true });
  await db.coins.createIndex({ createdAt: -1 });
  for (const n of ['trades', 'catches', 'releases', 'burns', 'settles', 'engine_ticks', 'fee_claims']) {
    await db[n].createIndex({ signature: 1, eventIndex: 1 }, { unique: true });
    await db[n].createIndex({ mint: 1, slot: -1 });
  }
  await db.treasury_burns.createIndex({ signature: 1 }, { unique: true });
  await db.platform.createIndex({ ns: 1, key: 1 }, { unique: true });
  return db;
}

export async function getState(key) {
  const doc = await db.state.findOne({ key });
  return doc ? doc.value : null;
}
export async function setState(key, value) {
  await db.state.updateOne({ key }, { $set: { value, updatedAt: new Date() } }, { upsert: true });
}

export async function closeDb() {
  if (client) await client.close();
}
