// Launch a token on Raydium LaunchLab with the dev buy in the same transaction. Local tool, plain Node 22.
//
//   npm run check     dry run only: reads the chain, works out the exact cost, builds and simulates. Sends nothing.
//   npm run launch    the same dry run, then asks you to type LAUNCH. Only then does anything go to the chain.
//   npm run claim     claims everything waiting: curve fees from before bonding, then the creator fee and the
//                     locked liquidity fees from the Raydium pool after bonding. Each one is simulated first.
//
// .env needs two values: DEV_PRIVATE_KEY (base58 or JSON array) and RPC_URL (Solana mainnet).
// The mint key is saved in backups/ before anything is sent and is never overwritten.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import BN from 'bn.js';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import * as R from '@raydium-io/raydium-sdk-v2';
import { claimPostBond } from './postbond.js';
import {
  Connection, Keypair, PublicKey, Transaction, SystemProgram, ComputeBudgetProgram,
} from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction, createCloseAccountInstruction,
} from '@solana/spl-token';

// ---------------------------------------------------------------- the coin
const TOKEN = {
  name: '',
  symbol: '',
  description: '',
  imageFile: '',
  website: '',
  twitter: '',
};
const DEV_BUY_PERCENT = 10;                // percent of total supply bought in the launch transaction
const PLATFORM = { name: '', website: '' };

// ---------------------------------------------------------------- fixed addresses and numbers
const PROG = R.LAUNCHPAD_PROGRAM;
const GLOBAL_CONFIG = new PublicKey('6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX');   // SOL quote, constant product curve
const CP_CONFIG = new PublicKey('2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB');       // after bonding (CPMM) config
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const CPMM_PROGRAM = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';

const DECIMALS = 6;
const SUPPLY = 1_000_000_000_000_000n;      // 1,000,000,000 tokens
const TOTAL_SELL = 793_100_000_000_000n;    // sold on the curve
const RAISE_LAMPORTS = 85_000_000_000n;     // graduates at 85 SOL
const FEE_DENOM = 1_000_000n;
const TOTAL_CURVE_FEE = 25_000n;            // 2.5% in total on the curve
const CREATOR_CURVE_FEE = 0n;
const SLIPPAGE_BPS = 50n;
const EXTRA_LAMPORTS = 50_000_000n;         // rents, Metaplex fee, network fees, margin (0.05 SOL)

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKUPS = path.join(here, 'backups');
const JOURNAL = path.join(BACKUPS, 'journal.json');
const bn = (v) => new BN(String(v));
const sol = (l) => (Number(l) / 1e9).toFixed(6) + ' SOL';
const ceilDiv = (a, b) => (a + b - 1n) / b;
const ATA = (owner, mint) => getAssociatedTokenAddressSync(mint, owner, false, TOKEN_PROGRAM);
const say = (...a) => console.log(...a);
const stop = (m) => { console.error('\nSTOPPED: ' + m); process.exit(1); };

function loadWallet() {
  const raw = (process.env.DEV_PRIVATE_KEY || '').trim();
  if (!raw) stop('DEV_PRIVATE_KEY is missing in .env');
  try {
    const bytes = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
    return bytes.length === 32 ? Keypair.fromSeed(bytes) : Keypair.fromSecretKey(bytes);
  } catch { stop('DEV_PRIVATE_KEY is not a valid base58 key or JSON array'); }
}

// ---------------------------------------------------------------- curve maths (same integer steps as the program)
export function curve(tokens, totalRate) {
  const rest = SUPPLY - TOTAL_SELL;
  const num = (RAISE_LAMPORTS * TOTAL_SELL * TOTAL_SELL) / rest;
  const den = (RAISE_LAMPORTS * TOTAL_SELL) / rest - RAISE_LAMPORTS;
  const virtualA = num / den;
  const virtualB = (RAISE_LAMPORTS * RAISE_LAMPORTS) / den;
  const net = ceilDiv(virtualB * tokens, virtualA - tokens);
  let gross = ceilDiv(net * FEE_DENOM, FEE_DENOM - totalRate);
  let out = 0n;
  for (;;) {
    const fee = ceilDiv(gross * totalRate, FEE_DENOM);
    out = ((gross - fee) * virtualA) / (virtualB + (gross - fee));
    if (out >= tokens) break;
    gross += 1n;
  }
  return { gross, out, minTokens: (out * (10_000n - SLIPPAGE_BPS)) / 10_000n, virtualA, virtualB };
}

// ---------------------------------------------------------------- free permanent hosting (Arweave through ArDrive Turbo)
const sha384 = (b) => crypto.createHash('sha384').update(b).digest();
function deepHash(x) {
  if (Array.isArray(x)) {
    let acc = sha384(Buffer.from('list' + x.length));
    for (const c of x) acc = sha384(Buffer.concat([acc, deepHash(c)]));
    return acc;
  }
  return sha384(Buffer.concat([sha384(Buffer.from('blob' + x.length)), sha384(x)]));
}
function zigzag(n) {
  let v = BigInt(n) << 1n; const out = [];
  while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v)); return Buffer.from(out);
}
function avroTags(tags) {
  if (!tags.length) return Buffer.alloc(0);
  const parts = [zigzag(tags.length)];
  for (const t of tags) {
    const n = Buffer.from(t.name), v = Buffer.from(t.value);
    parts.push(zigzag(n.length), n, zigzag(v.length), v);
  }
  parts.push(zigzag(0));
  return Buffer.concat(parts);
}
function u64le(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
export function dataItem(data, contentType, signer = nacl.sign.keyPair()) {
  const owner = Buffer.from(signer.publicKey);
  const tags = [{ name: 'Content-Type', value: contentType }];
  const tagBytes = avroTags(tags);
  const msg = deepHash([Buffer.from('dataitem'), Buffer.from('1'), Buffer.from('2'), owner, Buffer.alloc(0), Buffer.alloc(0), tagBytes, data]);
  const sig = Buffer.from(nacl.sign.detached(msg, signer.secretKey));
  const raw = Buffer.concat([Buffer.from([2, 0]), sig, owner, Buffer.from([0]), Buffer.from([0]), u64le(tags.length), u64le(tagBytes.length), tagBytes, data]);
  const id = crypto.createHash('sha256').update(sig).digest('base64url');
  return { raw, id };
}
async function upload(data, contentType) {
  if (data.length > 100_000) stop('file is ' + data.length + ' bytes, the free upload takes up to about 100 KB');
  const item = dataItem(data, contentType);
  const res = await fetch('https://upload.ardrive.io/v1/tx', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: item.raw });
  if (!res.ok) stop('upload failed: ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const url = 'https://turbo-gateway.com/' + item.id;
  for (let i = 0; i < 10; i++) {
    const got = await fetch(url).catch(() => null);
    if (got && got.ok) return url;
    await new Promise((r) => setTimeout(r, 1500));
  }
  stop('uploaded but ' + url + ' is not serving yet, run again in a minute');
}

// ---------------------------------------------------------------- journal and key backup (insert only)
function readJournal() { try { return JSON.parse(fs.readFileSync(JOURNAL, 'utf8')); } catch { return null; } }
function writeJournal(j) { fs.writeFileSync(JOURNAL, JSON.stringify(j, null, 2)); }
function mintKey(journal) {
  fs.mkdirSync(BACKUPS, { recursive: true });
  if (journal?.mint) {
    const file = path.join(BACKUPS, 'mint-' + journal.mint + '.json');
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, 'utf8')).secretKey));
  }
  const kp = Keypair.generate();
  const file = path.join(BACKUPS, 'mint-' + kp.publicKey.toBase58() + '.json');
  fs.writeFileSync(file, JSON.stringify({ address: kp.publicKey.toBase58(), secretKey: [...kp.secretKey], created: new Date().toISOString() }), { flag: 'wx' });
  writeJournal({ mint: kp.publicKey.toBase58(), state: 'pending' });   // every later run uses this same CA
  return kp;
}

// ---------------------------------------------------------------- transactions
export function accountsFor(wallet, mint) {
  const platformId = R.getPdaPlatformId(PROG, wallet).publicKey;
  const pool = R.getPdaLaunchpadPoolId(PROG, mint, WSOL).publicKey;
  return {
    platformId, pool,
    vaultA: R.getPdaLaunchpadVaultId(PROG, pool, mint).publicKey,
    vaultB: R.getPdaLaunchpadVaultId(PROG, pool, WSOL).publicKey,
    metadata: R.getPdaMetadataKey(mint).publicKey,
    auth: R.getPdaLaunchpadAuth(PROG).publicKey,
    platformFeeVault: R.getPdaPlatformVault(PROG, platformId, WSOL).publicKey,
    creatorFeeVault: R.getPdaCreatorVault(PROG, wallet, WSOL).publicKey,
    creatorAtaA: ATA(wallet, mint),
    creatorWsol: ATA(wallet, WSOL),
  };
}
export function platformIxs(admin, platformId, platformFee, imageUrl) {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    R.createPlatformConfig(
      PROG, admin, admin, admin, admin, platformId, CP_CONFIG, admin,
      { platformScale: bn(1_000_000), creatorScale: bn(0), burnScale: bn(0) },
      bn(platformFee), bn(CREATOR_CURVE_FEE),
      PLATFORM.name, PLATFORM.website, imageUrl, bn(0),
    ),
  ];
}
export function launchIxs(creator, mint, a, uri, devBuyLamports, minTokens) {
  const init = R.initializeV2(
    PROG, creator, creator, GLOBAL_CONFIG, a.platformId, a.auth, a.pool, mint, WSOL, a.vaultA, a.vaultB, a.metadata, TOKEN_PROGRAM,
    DECIMALS, TOKEN.name, TOKEN.symbol, uri,
    { type: 'ConstantCurve', totalSellA: bn(TOTAL_SELL), migrateType: 'cpmm', supply: bn(SUPPLY), totalFundRaisingB: bn(RAISE_LAMPORTS) },
    bn(0), bn(0), bn(0), 0,
  );
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    init,
    createAssociatedTokenAccountIdempotentInstruction(creator, a.creatorAtaA, creator, mint, TOKEN_PROGRAM),
    createAssociatedTokenAccountIdempotentInstruction(creator, a.creatorWsol, creator, WSOL, TOKEN_PROGRAM),
    SystemProgram.transfer({ fromPubkey: creator, toPubkey: a.creatorWsol, lamports: devBuyLamports }),
    createSyncNativeInstruction(a.creatorWsol),
    R.buyExactInInstruction(
      PROG, creator, a.auth, GLOBAL_CONFIG, a.platformId, a.pool, a.creatorAtaA, a.creatorWsol, a.vaultA, a.vaultB, mint, WSOL,
      TOKEN_PROGRAM, TOKEN_PROGRAM, a.platformFeeVault, a.creatorFeeVault, bn(devBuyLamports), bn(minTokens), bn(0),
    ),
    createCloseAccountInstruction(a.creatorWsol, creator, creator),
  ];
}

async function sendAndConfirm(conn, build, signers, label) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
    const tx = build(blockhash);
    tx.sign(...signers);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
    say('  ' + label + ' sent: ' + sig);
    for (;;) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) stop(label + ' failed on chain: ' + JSON.stringify(st.err));
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
      if ((await conn.getBlockHeight('confirmed')) > lastValidBlockHeight) break;   // expired: rebuild with the same keys
      await new Promise((r) => setTimeout(r, 1500));
    }
    say('  ' + label + ' expired before landing, sending again');
  }
  stop(label + ' did not land after 4 tries. Run again: the same mint key is reused.');
}

function legacyTx(ixs, feePayer, blockhash) {
  const tx = new Transaction();
  tx.feePayer = feePayer; tx.recentBlockhash = blockhash; tx.add(...ixs);
  return tx;
}

async function main() {
  const send = process.argv.includes('--send');
  const claim = process.argv.includes('--claim');
  if (!claim) {
    const empty = ['name', 'symbol', 'description', 'imageFile', 'website', 'twitter'].filter((k) => !String(TOKEN[k] || '').trim());
    if (!String(PLATFORM.name || '').trim()) empty.push('PLATFORM.name');
    if (!String(PLATFORM.website || '').trim()) empty.push('PLATFORM.website');
    if (empty.length) stop('fill in the TOKEN and PLATFORM blocks at the top of launch.js first. Empty: ' + empty.join(', '));
    if (!fs.existsSync(path.join(here, TOKEN.imageFile))) stop('image file ' + TOKEN.imageFile + ' is not in the launch folder');
  }
  const wallet = loadWallet();
  const me = wallet.publicKey;
  if (!process.env.RPC_URL) stop('RPC_URL is missing in .env');
  const conn = new Connection(process.env.RPC_URL, 'confirmed');
  say('wallet   ' + me.toBase58());

  if (claim) {
    // before bonding: the curve fees in the platform vault
    const platformId = R.getPdaPlatformId(PROG, me).publicKey;
    const vault = R.getPdaPlatformVault(PROG, platformId, WSOL).publicKey;
    const wsolAta = ATA(me, WSOL);
    const have = await conn.getBalance(vault);
    say('pre bond   fee vault ' + vault.toBase58() + ' holds ' + sol(have));
    if (have > 5_000_000) {
      const ixs = [
        createAssociatedTokenAccountIdempotentInstruction(me, wsolAta, me, WSOL, TOKEN_PROGRAM),
        R.claimPlatformFeeFromVault(PROG, platformId, me, R.getPdaPlatformFeeVaultAuth(PROG).publicKey, vault, wsolAta, WSOL, TOKEN_PROGRAM),
        createCloseAccountInstruction(wsolAta, me, me),
      ];
      const sig = await sendAndConfirm(conn, (bh) => legacyTx(ixs, me, bh), [wallet], 'pre bond claim');
      say('  claimed: https://solscan.io/tx/' + sig);
    } else say('  nothing waiting there');

    // after bonding: creator fee from the Raydium pool, and the fees on the locked liquidity
    const arg = process.argv[process.argv.indexOf('--claim') + 1];
    const mintStr = (arg && !arg.startsWith('--') ? arg : null) || readJournal()?.mint;
    if (!mintStr) stop('no coin on record here. Run: npm run claim -- <CA>');
    await claimPostBond({ conn, wallet, mint: new PublicKey(mintStr), cpConfig: CP_CONFIG, say });
    say('balance    ' + sol(await conn.getBalance(me)));
    return;
  }

  const journal = readJournal();
  if (journal?.state === 'done') stop('already launched: ' + journal.mint + ' (' + journal.signature + '). Delete backups/journal.json only if you mean to launch another coin.');

  // 1. live chain values
  const [balance, gcInfo, cpInfo] = await Promise.all([conn.getBalance(me), conn.getAccountInfo(GLOBAL_CONFIG), conn.getAccountInfo(CP_CONFIG)]);
  if (!gcInfo) stop('LaunchLab global config not found on this RPC (is RPC_URL mainnet?)');
  if (!cpInfo || cpInfo.owner.toBase58() !== CPMM_PROGRAM) stop('after bonding config is not owned by the Raydium CPMM program');
  const raydiumFee = BigInt(R.LaunchpadConfig.decode(gcInfo.data).tradeFeeRate.toString());
  const cp = R.CpmmConfigInfoLayout.decode(cpInfo.data);
  if (cp.disableCreatePool) stop('after bonding config has pool creation disabled');
  const platformFee = TOTAL_CURVE_FEE - raydiumFee - CREATOR_CURVE_FEE;
  if (platformFee < 0n) stop('Raydium curve fee is now ' + raydiumFee + ', above the 2.5% total');

  const mintKp = mintKey(journal);
  const mint = mintKp.publicKey;
  const a = accountsFor(me, mint);
  const platformInfo = await conn.getAccountInfo(a.platformId);
  let livePlatformFee = platformFee, liveCreatorFee = CREATOR_CURVE_FEE;
  if (platformInfo) {
    const p = R.PlatformConfig.decode(platformInfo.data);
    livePlatformFee = BigInt(p.feeRate.toString());
    liveCreatorFee = BigInt((p.creatorFeeRate ?? 0).toString());
    if (p.cpConfigId.toBase58() !== CP_CONFIG.toBase58()) stop('this wallet already has a platform with a different after bonding config (' + p.cpConfigId.toBase58() + '). Use a fresh wallet, or tell me to add the switch.');
  }
  const totalRate = raydiumFee + livePlatformFee + liveCreatorFee;
  const tokens = (SUPPLY * BigInt(DEV_BUY_PERCENT)) / 100n;
  const c = curve(tokens, totalRate);
  const need = c.gross + EXTRA_LAMPORTS;
  say('mint (CA) ' + mint.toBase58() + (journal?.mint ? '  (same key as the earlier run)' : ''));
  say('dev buy   ' + DEV_BUY_PERCENT + '% = ' + (Number(tokens) / 1e6).toLocaleString('en-US') + ' ' + TOKEN.symbol + ' for ' + sol(c.gross) + ' (curve fee ' + Number(totalRate) / 10000 + '%)');
  say('platform  ' + (platformInfo ? 'exists' : 'will be created') + '  ' + a.platformId.toBase58());
  say('balance   ' + sol(balance) + '   needed about ' + sol(need));
  if (BigInt(balance) < need) stop('the wallet needs ' + sol(need - BigInt(balance)) + ' more');

  // 2. metadata (uploaded once, kept in the journal)
  let { imageUrl, uri } = journal || {};
  if (!uri) {
    const img = fs.readFileSync(path.join(here, TOKEN.imageFile));
    imageUrl = await upload(img, TOKEN.imageFile.endsWith('.png') ? 'image/png' : 'image/jpeg');
    const links = { twitter: TOKEN.twitter, website: TOKEN.website };
    const meta = { name: TOKEN.name, symbol: TOKEN.symbol, description: TOKEN.description, createdOn: PLATFORM.website, image: imageUrl, ...links, extensions: links };
    uri = await upload(Buffer.from(JSON.stringify(meta)), 'application/json');
    writeJournal({ mint: mint.toBase58(), state: 'pending', imageUrl, uri });
  }
  say('image     ' + imageUrl);
  say('metadata  ' + uri);

  // 3. dry run: build everything and simulate what can be simulated. Nothing is sent in this part.
  const launchPrograms = new Set([PROG.toBase58(), ComputeBudgetProgram.programId.toBase58(), SystemProgram.programId.toBase58(), TOKEN_PROGRAM.toBase58(), 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL']);
  const pIxs = platformInfo ? null : platformIxs(me, a.platformId, platformFee, imageUrl);
  const ixs = launchIxs(me, mint, a, uri, c.gross, c.minTokens);
  for (const ix of ixs) if (!launchPrograms.has(ix.programId.toBase58())) stop('unexpected program in the launch transaction: ' + ix.programId.toBase58());

  async function simulate(list, signers, label, limit) {
    const { blockhash } = await conn.getLatestBlockhash('confirmed');
    const tx = legacyTx(list, me, blockhash);
    tx.sign(...signers);
    const before = BigInt(await conn.getBalance(me));
    const sim = await conn.simulateTransaction(tx, undefined, [me]);
    if (sim.value.err) stop(label + ' simulation failed: ' + JSON.stringify(sim.value.err) + '\n' + (sim.value.logs || []).slice(-8).join('\n'));
    const spent = before - BigInt(sim.value.accounts?.[0]?.lamports ?? 0);
    say('dry run   ' + label + ' passes, the wallet spends ' + sol(spent));
    if (spent > limit) stop(label + ' spends more than expected (' + sol(spent) + ' against ' + sol(limit) + ')');
  }
  let launchSimulated = false;
  if (pIxs) {
    await simulate(pIxs, [wallet], 'platform transaction', 20_000_000n);
    say('dry run   launch transaction is built (' + ixs.length + ' instructions). It is simulated right after the platform exists, before it is sent');
  } else {
    await simulate(ixs, [wallet, mintKp], 'launch transaction', need);
    launchSimulated = true;
  }
  if (!send) { say('\nCheck only. Nothing was sent.'); return; }

  // 4. the gate: nothing goes to the chain unless LAUNCH is typed
  say('\nEverything above is confirmed. Nothing has been sent yet.');
  say('Launching ' + TOKEN.name + ' ($' + TOKEN.symbol + '), CA ' + mint.toBase58() + ', dev buy ' + DEV_BUY_PERCENT + '% for ' + sol(c.gross) + '.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('Type LAUNCH to launch, anything else cancels: ')).trim();
  rl.close();
  if (answer !== 'LAUNCH') { say('Cancelled. Nothing was sent.'); return; }

  if (pIxs) await sendAndConfirm(conn, (bh) => legacyTx(pIxs, me, bh), [wallet], 'platform');
  if (!launchSimulated) await simulate(ixs, [wallet, mintKp], 'launch transaction', need);

  const sig = await sendAndConfirm(conn, (bh) => legacyTx(ixs, me, bh), [wallet, mintKp], 'launch');
  writeJournal({ mint: mint.toBase58(), state: 'done', signature: sig, imageUrl, uri });
  say('\nLAUNCHED');
  say('CA    ' + mint.toBase58());
  say('page  https://raydium.io/launchpad/token/?mint=' + mint.toBase58());
  say('tx    https://solscan.io/tx/' + sig);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => stop(e?.message || String(e)));
}
