// End to end on a local validator: the app deploys the program itself, a pair is added, then a
// coin is launched, bought, sold and graduated through the app's own API and crank.
import { spawn, execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync, writeFileSync } from 'node:fs';
import bs58 from 'bs58';
import anchor from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL, Transaction, SystemProgram } from '@solana/web3.js';
import { createMint, mintTo, getOrCreateAssociatedTokenAccount, TOKEN_PROGRAM_ID } from '@solana/spl-token';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const fx = (f) => path.join(here, 'fixtures', f);
const ledger = '/tmp/e2e-ledger';
const PORT = 3970;
const base = `http://127.0.0.1:${PORT}`;
const conn = new Connection('http://127.0.0.1:8899', 'confirmed');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[e2e]', ...a);

rmSync(ledger, { recursive: true, force: true });
const args = ['--reset', '--quiet', '--ledger', ledger, '--rpc-port', '8899'];
for (const [id, f] of Object.entries({ cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: 'damm_v2.so', metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s: 'token_metadata.so', CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'raydium_cpmm.so' })) args.push('--bpf-program', id, fx(f));
for (const a of ['AeLtDKgw3XnXbr3Kgfbcb7KiZULVCQ5mXaFDiG9n7EgW', 'D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2', 'DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8']) args.push('--account', a, fx(`${a}.json`));
const validator = spawn('solana-test-validator', args, { stdio: 'ignore' });
let app;
const stop = () => { try { app?.kill('SIGTERM'); } catch {} try { validator.kill('SIGTERM'); } catch {} };
process.on('exit', stop);

async function rpcUp() {
  for (let i = 0; i < 120; i++) { try { if ((await conn.getHealth?.()) || (await conn.getSlot()) >= 0) return; } catch {} await wait(500); }
  throw new Error('validator did not start');
}
const get = (u) => fetch(base + u).then(async (r) => [r.status, await r.json().catch(() => null)]);
const post = (u, b) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(`${u} ${r.status} ${j.error}`); return j; });

async function signSend(built, signer) {
  const tx = Transaction.from(Buffer.from(built.transaction, 'base64'));
  tx.partialSign(signer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  await conn.confirmTransaction({ signature: sig, blockhash: built.blockhash, lastValidBlockHeight: built.lastValidBlockHeight }, 'confirmed');
  return sig;
}

try {
  await rpcUp();
  const dev = Keypair.generate();
  const user = Keypair.generate();
  for (const k of [dev, user]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 100 * LAMPORTS_PER_SOL), 'confirmed');
  log('validator up, dev', dev.publicKey.toBase58());

  const env = {
    ...process.env, PORT: String(PORT), RPC_URL: 'http://127.0.0.1:8899', CLUSTER: 'localnet', MONGO_URI: 'mongodb://127.0.0.1:27017',
    DB_NAME: `gimbal_e2e_${Date.now()}`, PROGRAM_SO_PATH: path.join(root, 'target/deploy/living_pool.so'),
    DEV_PRIVATE_KEY: bs58.encode(dev.secretKey), CRANK_INTERVAL_MS: '3000', INDEXER_POLL_MS: '2000', FUNDING_POLL_MS: '2000',
  };
  app = spawn(process.execPath, [path.join(root, 'src/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const appLog = [];
  app.stdout.on('data', (d) => appLog.push(String(d)));
  app.stderr.on('data', (d) => appLog.push(String(d)));
  for (let i = 0; i < 240; i++) {
    const [s] = await get('/api/stats').catch(() => [0]);
    if (s === 200) break;
    await wait(1000);
    if (i === 239) throw new Error('app did not boot\n' + appLog.join('').slice(-3000));
  }
  log('app booted, program deployed by the app');

  // a USDC-like quote, and the pair added by the admin (the dev key)
  const usdc = await createMint(conn, user, user.publicKey, null, 6, undefined, undefined, TOKEN_PROGRAM_ID);
  const ua = await getOrCreateAssociatedTokenAccount(conn, user, usdc, user.publicKey);
  await mintTo(conn, user, usdc, ua.address, user, 10_000_000n * 1_000_000n);
  const idl = JSON.parse((await import('node:fs')).readFileSync(path.join(root, 'artifacts/living_pool.json'), 'utf8'));
  const program = new anchor.Program(idl, new anchor.AnchorProvider(conn, new anchor.Wallet(dev), { commitment: 'confirmed' }));
  const pid = new PublicKey(idl.address);
  const pairPda = PublicKey.findProgramAddressSync([Buffer.from('pair'), usdc.toBuffer()], pid)[0];
  await program.methods.addPair({ initialVirtualQuote: new anchor.BN(5_000e6), settleTarget: new anchor.BN(2_000e6), burnMin: new anchor.BN(1e6), enabled: true })
    .accountsPartial({ admin: dev.publicKey, config: PublicKey.findProgramAddressSync([Buffer.from('config')], pid)[0], quoteMint: usdc, pair: pairPda, systemProgram: SystemProgram.programId }).rpc();
  const [, pairs] = await get('/api/pairs');
  log('pairs', JSON.stringify(pairs));
  if (!pairs.pairs.some((p) => p.quoteMint === usdc.toBase58())) throw new Error('pair missing from /api/pairs');

  // launch against the pair with a first buy of 100
  const built = await post('/api/tx/create', { wallet: user.publicKey.toBase58(), name: 'Pair Coin', symbol: 'PAIR', uri: 'https://example.com/p.json', quoteMint: usdc.toBase58(), solIn: String(100e6) });
  const sig = await signSend(built, user);
  log('launched', built.mint, sig, 'tokens', built.quoteTokensOut);
  let coin;
  for (let i = 0; i < 30 && !coin; i++) { const [s, j] = await get(`/api/coins/${built.mint}`); if (s === 200) coin = j.coin; else await wait(1000); }
  if (!coin) throw new Error('coin not indexed');
  log('coin view', JSON.stringify({ quote: coin.quote, priceSol: coin.priceSol, progress: coin.progress }));

  const b2 = await post('/api/tx/buy', { wallet: user.publicKey.toBase58(), mint: built.mint, solIn: String(400e6) });
  await signSend(b2, user);
  const [, bal] = await get(`/api/wallet/${user.publicKey.toBase58()}?mint=${built.mint}&quote=${usdc.toBase58()}`);
  log('balance', JSON.stringify(bal));
  const s1 = await post('/api/tx/sell', { wallet: user.publicKey.toBase58(), mint: built.mint, tokensIn: String(BigInt(bal.tokens) / 2n) });
  await signSend(s1, user);
  log('sold half');
  const b3 = await post('/api/tx/buy', { wallet: user.publicKey.toBase58(), mint: built.mint, solIn: String(2_200e6) });
  await signSend(b3, user);
  log('bought past the graduation target, waiting for the crank');
  for (let i = 0; i < 40; i++) {
    const [, j] = await get(`/api/coins/${built.mint}`);
    if (j?.coin?.settled) { coin = j.coin; break; }
    await wait(1500);
  }
  if (!coin.settled) throw new Error('crank did not graduate the coin\n' + appLog.join('').split('\n').filter((l) => /crank|settle/i.test(l)).slice(-10).join('\n'));
  log('graduated', coin.dammPoolLink);
  const [, eng] = await get(`/api/coins/${built.mint}/engine?limit=20`);
  log('engine moves', eng.moves.map((m) => m.event).join(','));
  writeFileSync('/tmp/e2e_pairs.json', JSON.stringify({ base, mint: built.mint }));
  log('OK');
  if (process.env.KEEP) { log('keeping app up'); await wait(Number(process.env.KEEP)); }
} catch (e) {
  console.error('[e2e] FAILED', e.message);
  process.exitCode = 1;
} finally {
  stop();
}
