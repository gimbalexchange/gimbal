import express from 'express';
import anchor from '@coral-xyz/anchor';
import { PublicKey, Transaction, ComputeBudgetProgram, Keypair } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { config, acct, txLink } from './config.js';
import { getState } from './db.js';
import { withRpc } from './rpc.js';
import { runtime } from './bootstrap.js';
import { getProgram, pdas, pickAccounts, poolCandidates, ixAccountNames } from './program.js';
import { backupOnly } from './wallets.js';
import {
  listCoins, getCoin, listTrades, listEngineMoves, getCandles, getStats,
  programConfig, quoteBuy, quoteSell, isSettled,
} from './market.js';
import { upload, MAX_UPLOAD_BYTES } from './upload.js';
import { platformToken } from './token.js';

const { BN } = anchor;
const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

async function finalize(tx, feePayer, partialSigners = []) {
  const { blockhash, lastValidBlockHeight } = await withRpc((c) => c.getLatestBlockhash(config.commitment), { label: 'blockhash' });
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = feePayer;
  if (partialSigners.length) tx.partialSign(...partialSigners);
  return {
    transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
    blockhash,
    lastValidBlockHeight,
  };
}

function argsFor(name, values) {
  const def = getProgram(runtime.programId).idl.instructions.find((i) => camel(i.name) === camel(name));
  return def.args.map((a) => {
    const k = camel(a.name);
    if (!(k in values)) throw fail(`missing ${k}`);
    return values[k];
  });
}

const pk = (v, name) => { try { return new PublicKey(v); } catch { throw fail(`invalid ${name}`); } };
const amt = (v, name) => { if (!/^\d+$/.test(String(v ?? ''))) throw fail(`invalid ${name}`); return new BN(String(v)); };
const slippage = (v) => BigInt(Math.min(Math.max(Number(v ?? 500), 0), 5000));
const minAfter = (quote, slip) => new BN(((quote * (10000n - slip)) / 10000n).toString());

async function poolState(mint) {
  const program = getProgram(runtime.programId);
  const p = await withRpc(() => program.account.pool.fetchNullable(pdas(runtime.programId).pool(mint)), { label: 'pool' });
  if (!p) throw fail('pool not found', 404);
  return p;
}

const asReserves = (p) => ({ virtualSol: p.virtualSol.toString(), virtualToken: p.virtualToken.toString(), realToken: p.realToken.toString() });

async function buyInstructions(program, user, mint, creator, solIn, minTokensOut) {
  const accounts = pickAccounts('buy', poolCandidates(runtime.programId, mint, user, { creator }));
  const ixn = await program.methods.buy(...argsFor('buy', { solIn, minTokensOut })).accountsPartial(accounts).instruction();
  return [createAssociatedTokenAccountIdempotentInstruction(user, getAssociatedTokenAddressSync(mint, user, true), user, mint), ixn];
}

export function apiRouter({ platform = null } = {}) {
  const api = express.Router();
  api.use(express.json({ limit: '256kb' }));
  api.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'content-type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  api.get('/health', async (req, res) => {
    const out = { ok: true, service: 'gimbal', site: 'https://gimbal.exchange', x: 'https://x.com/gimbalexchange', cluster: config.cluster, time: new Date().toISOString() };
    if (runtime.configReady && runtime.programId) {
      out.program = acct(runtime.programId.toBase58());
      out.config = acct(pdas(runtime.programId).config.toBase58());
      out.treasury = acct(runtime.wallets.treasury.publicKey.toBase58());
      out.crank = acct(runtime.wallets.crank.publicKey.toBase58());
      const deploy = await getState('deploy');
      if (deploy?.signature) out.deployTx = txLink(deploy.signature);
      const crankLast = await getState('crank_last');
      if (crankLast) out.crankLastRun = crankLast.at;
    }
    const token = await platformToken().catch(() => null);
    if (token) out.token = acct(token.ca);
    res.json(out);
  });

  // The platform token's engine: every move with its transaction. Only while the token is live.
  api.get('/token/engine', async (req, res) => {
    const m = platform ? await platform.moves(Math.min(Number(req.query.limit) || 50, 200)).catch(() => null) : null;
    if (!m) return res.status(404).json({ error: 'not found' });
    const str = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
    res.json({
      token: acct(m.ca), wallet: acct(m.wallet), venue: m.venue, pool: acct(m.pool), totals: str(m.totals),
      moves: m.moves.map((x) => ({ kind: x.kind, venue: x.venue, sol: String(x.sol), tokens: String(x.tokens), at: new Date(x.at).toISOString(), ...(x.sig ? txLink(x.sig) : {}) })),
    });
  });

  // Everything below needs the on-chain config.
  api.use((req, res, next) => {
    if (!runtime.configReady) return res.status(503).json({ error: 'unavailable' });
    next();
  });

  const route = (fn) => async (req, res) => {
    try { res.json(await fn(req)); } catch (e) { res.status(e.status || 500).json({ error: String(e.message || e).slice(0, 300) }); }
  };

  api.get('/coins', route(async (req) => ({
    coins: await listCoins({
      limit: Math.min(Number(req.query.limit) || 50, 200),
      offset: Math.max(Number(req.query.offset) || 0, 0),
      sort: req.query.sort,
    }),
  })));

  api.get('/coins/:mint', route(async (req) => {
    const out = await getCoin(req.params.mint);
    if (!out) throw fail('not found', 404);
    return out;
  }));

  api.get('/coins/:mint/trades', route(async (req) => ({ trades: await listTrades(req.params.mint, Math.min(Number(req.query.limit) || 100, 500)) })));
  api.get('/coins/:mint/engine', route(async (req) => ({ moves: await listEngineMoves(req.params.mint, Math.min(Number(req.query.limit) || 100, 500)) })));
  api.get('/coins/:mint/candles', route(async (req) => getCandles(req.params.mint, req.query.interval)));
  api.get('/stats', route(() => getStats()));

  // Output amount only; the fee is returned with the transaction itself.
  api.get('/coins/:mint/quote', route(async (req) => {
    const mint = pk(req.params.mint, 'mint');
    const side = req.query.side === 'sell' ? 'sell' : 'buy';
    const amount = BigInt(amt(req.query.amount, 'amount').toString());
    const pool = asReserves(await poolState(mint));
    const feeBps = BigInt((await programConfig()).feeBps);
    const q = side === 'buy' ? quoteBuy(pool, amount, feeBps) : quoteSell(pool, amount, feeBps);
    return { side, amountIn: amount.toString(), amountOut: q.out.toString() };
  }));

  api.get('/wallet/:address', route(async (req) => {
    const owner = pk(req.params.address, 'address');
    const out = { address: owner.toBase58(), lamports: String(await withRpc((c) => c.getBalance(owner, config.commitment), { label: 'balance' })) };
    if (req.query.mint) {
      const ata = getAssociatedTokenAddressSync(pk(req.query.mint, 'mint'), owner, true);
      const bal = await withRpc((c) => c.getTokenAccountBalance(ata, config.commitment).catch(() => null), { label: 'tokenBalance' });
      out.tokens = bal?.value?.amount ?? '0';
    }
    return out;
  }));

  // Coin image and metadata JSON go to Arweave; returns the metadata uri for create_coin.
  api.post('/upload/metadata', route(async (req) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 32);
    const symbol = String(b.symbol || '').trim().slice(0, 10);
    if (!name || !symbol) throw fail('name and symbol are required');
    const m = /^data:(image\/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.image || ''));
    if (!m) throw fail('image is required');
    const bytes = Buffer.from(m[3], 'base64');
    if (bytes.length > MAX_UPLOAD_BYTES) throw fail('image too large', 413);
    const image = await upload(bytes, m[1]);
    const meta = { name, symbol, description: String(b.description || '').slice(0, 500), image };
    const links = {};
    for (const k of ['website', 'twitter', 'telegram']) {
      const v = String(b[k] || '').trim();
      if (/^https:\/\/\S{3,200}$/.test(v)) links[k] = v;
    }
    Object.assign(meta, links);
    if (Object.keys(links).length) meta.extensions = links;
    const uri = await upload(Buffer.from(JSON.stringify(meta)), 'application/json');
    return { uri, image };
  }));

  // ---- unsigned transactions for the user's wallet ----

  // create_coin, with an optional first buy in the same transaction.
  api.post('/tx/create', route(async (req) => {
    const b = req.body || {};
    const user = pk(b.wallet, 'wallet');
    const name = String(b.name || '').trim().slice(0, 32);
    const symbol = String(b.symbol || '').trim().slice(0, 10);
    const uri = String(b.uri || '').trim().slice(0, 200);
    if (!name || !symbol || !uri) throw fail('name, symbol and uri are required');
    const program = getProgram(runtime.programId);
    const mintKp = Keypair.generate();
    await backupOnly(`mint:${mintKp.publicKey.toBase58()}`, mintKp);
    const accounts = pickAccounts('create_coin', poolCandidates(runtime.programId, mintKp.publicKey, user));
    const ixn = await program.methods.createCoin(...argsFor('create_coin', { name, symbol, uri })).accountsPartial(accounts).instruction();
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600000 }), ixn);

    const out = {};
    if (b.solIn !== undefined && b.solIn !== '0') {
      const solIn = BigInt(amt(b.solIn, 'solIn').toString());
      const cfg = await programConfig();
      const curve = { virtualSol: cfg.initialVirtualSol, virtualToken: cfg.initialVirtualToken, realToken: cfg.curveTokenSupply };
      const q = quoteBuy(curve, solIn, BigInt(cfg.feeBps));
      const minOut = minAfter(q.out, slippage(b.slippageBps));
      tx.add(...await buyInstructions(program, user, mintKp.publicKey, user, new BN(solIn.toString()), minOut));
      Object.assign(out, { solIn: solIn.toString(), quoteTokensOut: q.out.toString(), minTokensOut: minOut.toString(), feeLamports: q.fee.toString() });
    }
    const mintSigner = ixAccountNames('create_coin').some((a) => a.name === 'mint' && a.signer);
    return { ...(await finalize(tx, user, mintSigner ? [mintKp] : [])), ...out, mint: mintKp.publicKey.toBase58(), mintLink: acct(mintKp.publicKey.toBase58()).explorer };
  }));

  api.post('/tx/buy', route(async (req) => {
    const b = req.body || {};
    const user = pk(b.wallet, 'wallet');
    const mint = pk(b.mint, 'mint');
    const solIn = amt(b.solIn, 'solIn');
    const p = await poolState(mint);
    if (isSettled({ phase: Object.keys(p.phase || {})[0] })) throw fail('this coin trades on its graduated pool');
    const q = quoteBuy(asReserves(p), BigInt(solIn.toString()), BigInt((await programConfig()).feeBps));
    const minOut = b.minTokensOut !== undefined ? amt(b.minTokensOut, 'minTokensOut') : minAfter(q.out, slippage(b.slippageBps));
    const program = getProgram(runtime.programId);
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }),
      ...await buyInstructions(program, user, mint, p.creator, solIn, minOut),
    );
    return { ...(await finalize(tx, user)), quoteTokensOut: q.out.toString(), minTokensOut: minOut.toString(), feeLamports: q.fee.toString() };
  }));

  api.post('/tx/sell', route(async (req) => {
    const b = req.body || {};
    const user = pk(b.wallet, 'wallet');
    const mint = pk(b.mint, 'mint');
    const tokensIn = amt(b.tokensIn, 'tokensIn');
    const p = await poolState(mint);
    if (isSettled({ phase: Object.keys(p.phase || {})[0] })) throw fail('this coin trades on its graduated pool');
    const q = quoteSell(asReserves(p), BigInt(tokensIn.toString()), BigInt((await programConfig()).feeBps));
    const minOut = b.minSolOut !== undefined ? amt(b.minSolOut, 'minSolOut') : minAfter(q.out, slippage(b.slippageBps));
    const program = getProgram(runtime.programId);
    const accounts = pickAccounts('sell', poolCandidates(runtime.programId, mint, user, { creator: p.creator }));
    const ixn = await program.methods.sell(...argsFor('sell', { tokensIn, minSolOut: minOut })).accountsPartial(accounts).instruction();
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), ixn);
    return { ...(await finalize(tx, user)), quoteSolOut: q.out.toString(), minSolOut: minOut.toString(), feeLamports: q.fee.toString() };
  }));

  // Relays a transaction the user's wallet signed and waits for confirmation.
  api.post('/tx/send', route(async (req) => {
    const b = req.body || {};
    const raw = Buffer.from(String(b.transaction || ''), 'base64');
    if (!raw.length) throw fail('transaction is required');
    const signature = await withRpc((c) => c.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 }), { label: 'send' });
    const blockhash = String(b.blockhash || '');
    const lastValidBlockHeight = Number(b.lastValidBlockHeight) || undefined;
    const conf = await withRpc((c) => (blockhash && lastValidBlockHeight
      ? c.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, config.commitment)
      : c.confirmTransaction(signature, config.commitment)), { label: 'confirm' });
    if (conf.value?.err) throw fail(`transaction failed: ${JSON.stringify(conf.value.err)}`);
    return { signature, signatureLink: txLink(signature).explorer };
  }));

  api.use((req, res) => res.status(404).json({ error: 'not found' }));
  return api;
}
