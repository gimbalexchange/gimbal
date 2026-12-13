import { PublicKey } from '@solana/web3.js';
import { config } from './config.js';
import { db, getState, setState } from './db.js';
import { withRpc, wsConnection } from './rpc.js';
import { log } from './log.js';
import { getProgram, eventParser, plain, pdas, metadataPda } from './program.js';

// Event name -> collection
const SINKS = {
  Trade: 'trades',
  Catch: 'catches',
  Release: 'releases',
  Burn: 'burns',
  Settled: 'settles',
  RaydiumSettled: 'settles',
  EngineTick: 'engine_ticks',
  FeesClaimed: 'fee_claims',
};
const norm = (n) => n.charAt(0).toUpperCase() + n.slice(1);

let programId;
let wsSub = null;

export async function processLogs(signature, slot, logs, blockTime) {
  const parser = eventParser();
  let idx = 0;
  const mints = new Set();
  for (const ev of parser.parseLogs(logs || [])) {
    const name = norm(ev.name);
    const data = plain(ev.data);
    const sink = SINKS[name];
    const eventIndex = idx++;
    if (data.mint) mints.add(data.mint);
    if (name === 'CoinCreated') {
      await db.coins.updateOne(
        { mint: data.mint },
        { $set: { name: data.name, symbol: data.symbol, uri: data.uri, creator: data.creator, createSignature: signature }, $setOnInsert: { createdAt: blockTime ? new Date(blockTime * 1000) : new Date() } },
        { upsert: true },
      );
      continue;
    }
    if (!sink) continue;
    const doc = {
      signature, eventIndex, slot, event: name,
      mint: data.mint || null,
      blockTime: blockTime ? new Date(blockTime * 1000) : new Date(),
      ...data,
    };
    await db[sink].updateOne({ signature, eventIndex }, { $setOnInsert: doc }, { upsert: true });
  }
  for (const m of mints) await refreshCoin(m).catch((e) => log.warn(`refreshCoin ${m}: ${e.message}`));
}

function readBorshString(buf, off) {
  const len = buf.readUInt32LE(off);
  const s = buf.subarray(off + 4, off + 4 + len).toString('utf8').replace(/\0/g, '').trim();
  return [s, off + 4 + len];
}

async function readMetadata(mint) {
  const info = await withRpc((c) => c.getAccountInfo(metadataPda(mint)), { label: 'metadata' });
  if (!info) return {};
  const d = info.data;
  let off = 1 + 32 + 32;
  const [name, o1] = readBorshString(d, off);
  const [symbol, o2] = readBorshString(d, o1);
  const [uri] = readBorshString(d, o2);
  return { name, symbol, uri };
}

// Coin records mirror the on-chain Pool account plus Metaplex metadata.
export async function refreshCoin(mint, poolAccount) {
  const program = getProgram(programId);
  const poolPk = pdas(programId).pool(new PublicKey(mint));
  const pool = poolAccount || (await withRpc(() => program.account.pool.fetchNullable(poolPk), { label: 'fetchPool' }));
  if (!pool) return null;
  const p = plain(pool);
  const existing = await db.coins.findOne({ mint: String(mint) }, { projection: { name: 1, createdAt: 1 } });
  const meta = existing?.name ? {} : await readMetadata(mint);
  await db.coins.updateOne(
    { mint: String(mint) },
    { $set: { pool: poolPk.toBase58(), state: p, ...meta, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
    { upsert: true },
  );
  return p;
}

export async function syncAllPools() {
  const program = getProgram(programId);
  const all = await withRpc(() => program.account.pool.all(), { label: 'allPools' });
  for (const { account } of all) await refreshCoin(account.mint.toBase58(), account);
  return all;
}

// Only logs and blockTime are needed, so the raw RPC response is used: it works for
// every transaction version the node returns.
async function fetchTx(signature) {
  return withRpc(async (c) => {
    for (const v of [1, 0]) {
      const res = await c._rpcRequest('getTransaction', [signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: v }]);
      if (!res.error) return res.result;
      if (!/version/i.test(res.error.message || '')) throw new Error(res.error.message);
    }
    return null;
  }, { label: 'getTx' });
}

async function poll() {
  const cursor = await getState('indexer_cursor');
  const sigs = await withRpc((c) => c.getSignaturesForAddress(programId, { until: cursor || undefined, limit: 1000 }), { label: 'sigs' });
  if (!sigs.length) return;
  // oldest first
  for (const s of sigs.reverse()) {
    if (s.err) continue;
    const seen = await db.cursor.findOne({ signature: s.signature });
    if (seen) continue;
    const tx = await fetchTx(s.signature);
    if (!tx) continue;
    await processLogs(s.signature, s.slot, tx.meta?.logMessages, tx.blockTime);
    await db.cursor.insertOne({ signature: s.signature, slot: s.slot, at: new Date() }).catch(() => {});
  }
  await setState('indexer_cursor', sigs[sigs.length - 1].signature);
}

export function startIndexer(pid) {
  programId = pid;
  getProgram(programId);
  try {
    const c = wsConnection();
    wsSub = c.onLogs(programId, async (l) => {
      if (l.err) return;
      try {
        await processLogs(l.signature, null, l.logs, null);
        await db.cursor.insertOne({ signature: l.signature, at: new Date(), via: 'ws' }).catch(() => {});
      } catch (e) { log.warn(`ws log handler: ${e.message}`); }
    }, config.commitment);
    log.info('indexer websocket subscribed');
  } catch (e) {
    log.warn(`indexer websocket unavailable, polling only: ${e.message}`);
  }
  const loop = async () => {
    try { await poll(); } catch (e) { log.warn(`indexer poll: ${e.message}`); }
    setTimeout(loop, config.indexerPollMs);
  };
  loop();
  const poolLoop = async () => {
    try { await syncAllPools(); } catch (e) { log.warn(`pool sync: ${e.message}`); }
    setTimeout(poolLoop, config.indexerPollMs * 6);
  };
  poolLoop();
}
