import { Connection } from '@solana/web3.js';
import { config } from './config.js';
import { log } from './log.js';

// Ordered pool of RPC connections. Every call goes through withRpc(), which
// tries the preferred endpoint first and falls through the list on failure.
const conns = config.rpcUrls.map((url) => ({
  url,
  conn: new Connection(url, { commitment: config.commitment, disableRetryOnRateLimit: true }),
  fails: 0,
  cooldownUntil: 0,
}));
let preferred = 0;

function order() {
  const now = Date.now();
  const idx = conns.map((_, i) => (preferred + i) % conns.length);
  const ready = idx.filter((i) => conns[i].cooldownUntil <= now);
  const cooling = idx.filter((i) => conns[i].cooldownUntil > now);
  return [...ready, ...cooling];
}

const isProgramError = (e) => {
  const m = String(e?.message || e);
  return /custom program error|Simulation failed|InstructionError|insufficient|already in use|blockhash not found/i.test(m) && !/429|fetch failed|ECONN|ETIMEDOUT|503|502|timeout/i.test(m);
};

export async function withRpc(fn, { label = 'rpc' } = {}) {
  let lastErr;
  for (const i of order()) {
    const c = conns[i];
    try {
      const res = await Promise.race([
        fn(c.conn, c.url),
        new Promise((_, rej) => setTimeout(() => rej(new Error('rpc timeout')), 30000)),
      ]);
      c.fails = 0;
      preferred = i;
      return res;
    } catch (e) {
      lastErr = e;
      if (isProgramError(e)) throw e; // a real on-chain error, not an endpoint problem
      c.fails += 1;
      c.cooldownUntil = Date.now() + Math.min(60000, 2000 * c.fails);
      log.warn(`${label} failed on ${new URL(c.url).host}: ${String(e?.message || e).slice(0, 160)}`);
    }
  }
  throw lastErr;
}

export function primaryConnection() {
  return conns[preferred].conn;
}

export function wsConnection() {
  const url = config.wsUrl
    ? config.rpcUrls[preferred]
    : conns[preferred].url;
  return new Connection(url, {
    commitment: config.commitment,
    wsEndpoint: config.wsUrl || undefined,
  });
}

export function rpcUrls() {
  return conns.map((c) => c.url);
}

// Sends a transaction a wallet signed. A node that is a few slots behind answers
// "Blockhash not found" in its preflight even though the blockhash is valid, so that
// answer moves on to the next node; if every node says it, the transaction is broadcast
// to all of them without preflight and the cluster decides.
export async function sendSigned(raw) {
  let lastErr;
  for (const i of order()) {
    try {
      return await conns[i].conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
    } catch (e) {
      lastErr = e;
      const m = String(e?.message || e);
      if (isProgramError(e) && !/blockhash not found/i.test(m)) throw e;
    }
  }
  if (!/blockhash not found/i.test(String(lastErr?.message || lastErr))) throw lastErr;
  const sigs = await Promise.allSettled(conns.map((c) => c.conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 5 })));
  const ok = sigs.find((r) => r.status === 'fulfilled');
  if (!ok) throw lastErr;
  return ok.value;
}
