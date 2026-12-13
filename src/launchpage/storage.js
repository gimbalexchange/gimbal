// The storage the launch page expects (kv plus insert only key backups), on the app's MongoDB.
import bs58 from 'bs58';
import { db } from '../db.js';

const toJson = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

export function launchStorage() {
  const kv = () => db.launch_kv;
  const keys = () => db.launch_keys;
  return {
    kind: 'mongo',
    async kvGet(ns, key) {
      const row = await kv().findOne({ _id: `${ns}:${key}` });
      return row ? JSON.parse(row.v) : null;
    },
    async kvSet(ns, key, value) {
      const _id = `${ns}:${key}`;
      if (value === undefined) { await kv().deleteOne({ _id }); return; }
      await kv().updateOne({ _id }, { $set: { ns, k: String(key), v: toJson(value) } }, { upsert: true });
    },
    async backupKey({ label, publicKey, secret }) {
      const text = typeof secret === 'string' ? secret : bs58.encode(secret);
      try {
        await keys().insertOne({ _id: label, publicKey, secret: text, createdAt: new Date().toISOString() });
        return { inserted: true };
      } catch (e) {
        if (e?.code !== 11000) throw e;
      }
      const existing = await keys().findOne({ _id: label });
      if (existing && existing.secret === text && existing.publicKey === publicKey) return { inserted: false };
      throw new Error(`a different key is already backed up under "${label}"; backups are never overwritten`);
    },
    async getKey(label) {
      const row = await keys().findOne({ _id: label });
      return row ? { label: row._id, publicKey: row.publicKey, secret: row.secret, createdAt: row.createdAt } : null;
    },
  };
}
