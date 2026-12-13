// Small key value store for the platform token (launch state, fee flow, engine state and moves),
// kept in the app's own lp_platform collection. BigInt values are stored as tagged strings.

const encode = (v) => {
  if (typeof v === 'bigint') return { __big: v.toString() };
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)]));
  return v;
};
const decode = (v) => {
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if (typeof v.__big === 'string' && Object.keys(v).length === 1) return BigInt(v.__big);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
  }
  return v;
};

export function createStore(collection) {
  return {
    async kvGet(ns, key) {
      const doc = await collection.findOne({ ns, key });
      return doc ? decode(doc.value) : null;
    },
    async kvSet(ns, key, value) {
      await collection.updateOne({ ns, key }, { $set: { value: encode(value), updatedAt: new Date() } }, { upsert: true });
    },
    // Insert only: returns false when the key already exists and leaves it untouched.
    async kvInsert(ns, key, value) {
      try {
        await collection.insertOne({ ns, key, value: encode(value), createdAt: new Date() });
        return true;
      } catch (e) {
        if (e?.code === 11000) return false;
        throw e;
      }
    },
    async kvList(ns, { desc = false, limit = 100 } = {}) {
      const rows = await collection.find({ ns }).sort({ key: desc ? -1 : 1 }).limit(limit).toArray();
      return rows.map((r) => ({ key: r.key, value: decode(r.value) }));
    },
  };
}

// Same interface in memory, for tests.
export function createMemoryStore() {
  const m = new Map();
  const id = (ns, key) => `${ns}\u0000${key}`;
  return {
    async kvGet(ns, key) { return m.has(id(ns, key)) ? structuredClone(m.get(id(ns, key)).value) : null; },
    async kvSet(ns, key, value) { m.set(id(ns, key), { ns, key, value: structuredClone(value) }); },
    async kvInsert(ns, key, value) { if (m.has(id(ns, key))) return false; m.set(id(ns, key), { ns, key, value: structuredClone(value) }); return true; },
    async kvList(ns, { desc = false, limit = 100 } = {}) {
      const rows = [...m.values()].filter((r) => r.ns === ns).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      if (desc) rows.reverse();
      return rows.slice(0, limit).map((r) => ({ key: r.key, value: structuredClone(r.value) }));
    },
  };
}
