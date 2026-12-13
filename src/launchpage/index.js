// Private launch page: entry point. See WIRING.md.
// Storage mapping (shortflare's db.js store, on this app's storage):
//   state        kv namespace "launch", key "state": { launch, activeCa, pastLaunches }
//   page + pass  storage.backupKey label "launch:page" (insert only), read back with getKey
//   mint keys    storage.backupKey label "mint:<address>" (insert only), saved before use, never removed
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bs58 from 'bs58';
import { Connection, PublicKey } from '@solana/web3.js';
import { COIN } from './coin.js';
import { makeAdmin, newCreds } from './admin.js';
import { loadWallet } from './sol.js';
import { tokenMeta, TOKEN_PROGRAM } from './launch.js';
import { PAGE } from './page.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');
const NS = 'launch';
const BLANK = () => ({ launch: null, activeCa: null, pastLaunches: [] });
const METAPLEX = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const LIVE_CACHE_MS = 30_000;

export function makeStore(storage) {
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  const getState = async () => ({ ...BLANK(), ...((await storage.kvGet(NS, 'state')) || {}) });
  return {
    getState,
    setState: (patch) => serial(async () => { await storage.kvSet(NS, 'state', { ...(await getState()), ...patch }); }),
    // Insert only: storage.backupKey never overwrites and throws if a different key is under the same label.
    async insertKey(name, data) {
      await storage.backupKey({ label: name, publicKey: data.address, secret: Uint8Array.from(data.secretKey) });
    },
    async getKey(name) {
      const row = await storage.getKey(name);
      return row ? { address: row.publicKey, secretKey: [...bs58.decode(row.secret)] } : null;
    },
    archiveLaunch: (launch) => serial(async () => {
      const s = await getState();
      await storage.kvSet(NS, 'state', { ...s, launch: null, pastLaunches: [...(s.pastLaunches || []), { ...launch, archived: new Date().toISOString() }] });
    }),
  };
}

// Path + passcode, made once. Insert only, then read back and use what is stored (another boot may have won).
export async function pageCreds(storage) {
  const had = await storage.getKey('launch:page');
  if (had) return { path: had.publicKey, pass: had.secret };
  const c = newCreds();
  try { await storage.backupKey({ label: 'launch:page', publicKey: c.path, secret: c.pass }); } catch { /* someone else inserted first */ }
  const row = await storage.getKey('launch:page');
  return { path: row.publicKey, pass: row.secret };
}

// Reads the symbol out of the Metaplex metadata account (key, update authority, mint, name, symbol).
export function metadataSymbol(data) {
  const b = Buffer.from(data);
  let o = 1 + 32 + 32;
  const nameLen = b.readUInt32LE(o); o += 4 + nameLen;
  const symLen = b.readUInt32LE(o); o += 4;
  return b.subarray(o, o + symLen).toString('utf8').replace(/\0/g, '').trim();
}

export function createLaunchPage({ config = {}, storage, log = console.log, connection, fetchImpl, now = Date.now, env = process.env, wallet: injectedWallet, prepare, launch, host, postLaunchNeed, btcRecipient, galena } = {}) {
  if (!storage) throw new Error('launch page needs storage');
  const store = makeStore(storage);
  const fetch = fetchImpl || globalThis.fetch;
  const rpc = env.RPC_URL || config.solanaRpcUrl || '';
  let conn = connection || null;
  const getConn = () => (conn ||= new Connection(rpc || 'https://api.mainnet-beta.solana.com', 'confirmed'));
  const publicHost = () => (env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + env.RAILWAY_PUBLIC_DOMAIN : '');
  const bases = () => [COIN.siteUrl || config.siteUrl || '', publicHost()].filter(Boolean);
  let creds = null, admin = null;

  function getAdmin() {
    if (admin) return admin;
    const wallet = injectedWallet || loadWallet(config.devPrivateKey || env.DEV_PRIVATE_KEY);   // never logged
    admin = makeAdmin({ store, creds, wallet, conn: getConn(), bases: bases(), fetch, now, ...(prepare ? { prepare } : {}), ...(launch ? { launch } : {}), ...(host ? { host } : {}), ...(postLaunchNeed ? { postLaunchNeed } : {}), ...(btcRecipient ? { btcRecipient } : {}), ...(galena ? { galena } : {}) });
    return admin;
  }

  async function init() {
    creds = await pageCreds(storage);
    const base = publicHost() || COIN.siteUrl || config.siteUrl || 'https://<host>';
    // The two boot lines. Not printed for the in-memory storage tests use, unless config asks for it.
    if (storage.kind !== 'memory' || config.printLaunchPage) {
      log('launch page  ' + base + '/' + creds.path);
      log('passcode     ' + creds.pass);
    }
    return { path: creds.path };
  }

  async function state() {
    const s = await store.getState();
    const L = s.launch;
    return { activeCa: s.activeCa || null, launched: L?.status === 'done', mint: L?.mint || null, status: L?.status || null, signature: L?.signature || null, dryOkAt: L?.dryOkAt || null, pastLaunches: (s.pastLaunches || []).length };
  }
  async function activeCa() { return (await storage.kvGet(NS, 'state'))?.activeCa || null; }
  // true while the owner has paused the automatic SOL to BTC top ups from the launch page
  async function topupsPaused() { return Boolean((await storage.kvGet(NS, 'state'))?.topupsPaused); }

  let live = { at: 0, ca: null, value: null };
  async function liveCoin() {
    const ca = await activeCa();
    if (!ca) return null;
    if (live.ca === ca && now() - live.at < LIVE_CACHE_MS) return live.value;
    let value = null;
    try {
      const mint = new PublicKey(ca);
      const md = PublicKey.findProgramAddressSync([Buffer.from('metadata'), METAPLEX.toBuffer(), mint.toBuffer()], METAPLEX)[0];
      const [mi, mdi] = await Promise.all([getConn().getAccountInfo(mint), getConn().getAccountInfo(md)]);
      if (mi && mi.owner.equals(TOKEN_PROGRAM) && mdi) {
        const ticker = metadataSymbol(mdi.data);
        if (ticker) value = { ca, ticker };
      }
    } catch { value = null; }
    live = { at: now(), ca, value };
    return value;
  }

  const send = (res, code, type, body) => {
    res.statusCode = code;
    res.setHeader('content-type', type);
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  };
  async function readJson(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 10_000) break; }
    try { return JSON.parse(raw || '{}'); } catch { return {}; }
  }

  async function router(req, res, next = () => send(res, 404, 'text/plain', 'not found')) {
    try {
      const url = String(req.originalUrl || req.url || '/').split('?')[0];
      if (req.method === 'GET' && url === '/token.png') return send(res, 200, 'image/png', fs.readFileSync(path.join(PUBLIC, COIN.imageFile)));
      if (req.method === 'GET' && url === '/token.json') {
        const base = 'https://' + req.headers.host;
        return send(res, 200, 'application/json', JSON.stringify(tokenMeta(base + '/token.png', COIN.siteUrl || base)));
      }
      if (!creds) return next();
      const root = '/' + creds.path;
      if (url !== root && !url.startsWith(root + '/')) return next();
      if (req.method === 'GET' && url === root) {
        res.setHeader('x-robots-tag', 'noindex, nofollow');
        return send(res, 200, 'text/html; charset=utf-8', getAdminPage());
      }
      if (req.method === 'POST' && url === root + '/do') {
        const body = await readJson(req);
        let a;
        try { a = getAdmin(); } catch (e) { return send(res, 400, 'application/json', JSON.stringify({ lines: [], error: String(e?.message || e), status: null })); }
        const [code, json] = await a.handle(body);
        return send(res, code, 'application/json', JSON.stringify(json));
      }
      return send(res, 404, 'text/plain', 'not found');
    } catch (e) {
      return send(res, 500, 'text/plain', 'error');
    }
  }
  const getAdminPage = () => PAGE;
  return { router, init, state, activeCa, topupsPaused, liveCoin, coin: COIN };
}

