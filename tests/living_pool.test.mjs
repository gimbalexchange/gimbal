import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import anchor from '@coral-xyz/anchor';
import {
  Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL, ComputeBudgetProgram,
  Transaction, TransactionInstruction, SYSVAR_RENT_PUBKEY, sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT,
  getAssociatedTokenAddressSync, getAccount, getMint, createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction,
} from '@solana/spl-token';

const { BN } = anchor;
const here = path.dirname(fileURLToPath(import.meta.url));
const idl = JSON.parse(readFileSync(path.join(here, '../target/idl/living_pool.json'), 'utf8'));
const PROGRAM_ID = new PublicKey(process.env.PROGRAM_ID || idl.address);
idl.address = PROGRAM_ID.toBase58();

const DAMM = new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG');
const DAMM_CONFIG = new PublicKey('AeLtDKgw3XnXbr3Kgfbcb7KiZULVCQ5mXaFDiG9n7EgW');
const DAMM_POOL_AUTHORITY = new PublicKey('HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC');
const METAPLEX = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const RAY = new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
const RAY_CONFIG = new PublicKey('D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2');
const RAY_FEE = new PublicKey('DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8');

const conn = new Connection('http://127.0.0.1:8899', 'confirmed');
const admin = Keypair.generate();
const creator = Keypair.generate();
const alice = Keypair.generate();
const bob = Keypair.generate();
const crank = Keypair.generate();
const treasury = Keypair.generate();
const mintKp = Keypair.generate();
const mint = mintKp.publicKey;

const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: 'confirmed' });
const program = new anchor.Program(idl, provider);
const parser = new anchor.EventParser(PROGRAM_ID, program.coder);

const pda = (seeds, pid = PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds, pid)[0];
const b = (s) => Buffer.from(s);
const configPda = pda([b('config')]);
const poolPda = pda([b('pool'), mint.toBuffer()]);
const solVault = pda([b('sol_vault'), mint.toBuffer()]);
const engineToken = pda([b('engine_token'), mint.toBuffer()]);
const engineWsol = pda([b('engine_wsol'), mint.toBuffer()]);
const unwrapWsol = pda([b('unwrap'), mint.toBuffer()]);
const positionNftMint = pda([b('position_nft'), mint.toBuffer()]);
const tokenVault = getAssociatedTokenAddressSync(mint, poolPda, true);
const metadata = pda([b('metadata'), METAPLEX.toBuffer(), mint.toBuffer()], METAPLEX);

const [hi, lo] = Buffer.compare(mint.toBuffer(), NATIVE_MINT.toBuffer()) > 0 ? [mint, NATIVE_MINT] : [NATIVE_MINT, mint];
const dammPool = pda([b('pool'), DAMM_CONFIG.toBuffer(), hi.toBuffer(), lo.toBuffer()], DAMM);
const dammPosition = pda([b('position'), positionNftMint.toBuffer()], DAMM);
const positionNftAccount = pda([b('position_nft_account'), positionNftMint.toBuffer()], DAMM);
const dammVaultA = pda([b('token_vault'), mint.toBuffer(), dammPool.toBuffer()], DAMM);
const dammVaultB = pda([b('token_vault'), NATIVE_MINT.toBuffer(), dammPool.toBuffer()], DAMM);
const dammEventAuthority = pda([b('__event_authority')], DAMM);

const [t0, t1] = Buffer.compare(mint.toBuffer(), NATIVE_MINT.toBuffer()) < 0 ? [mint, NATIVE_MINT] : [NATIVE_MINT, mint];
const rayPool = pda([b('pool'), RAY_CONFIG.toBuffer(), t0.toBuffer(), t1.toBuffer()], RAY);
const rayAuthority = pda([b('vault_and_lp_mint_auth_seed')], RAY);
const rayLpMint = pda([b('pool_lp_mint'), rayPool.toBuffer()], RAY);
const rayVault0 = pda([b('pool_vault'), rayPool.toBuffer(), t0.toBuffer()], RAY);
const rayVault1 = pda([b('pool_vault'), rayPool.toBuffer(), t1.toBuffer()], RAY);
const rayObservation = pda([b('observation'), rayPool.toBuffer()], RAY);
const rayVaultToken = t0.equals(mint) ? rayVault0 : rayVault1;
const rayVaultWsol = t0.equals(mint) ? rayVault1 : rayVault0;

const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

async function events(sig) {
  const tx = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  assert.ok(tx, 'tx found');
  if (tx.meta.err) throw new Error('tx failed ' + JSON.stringify(tx.meta.err));
  return [...parser.parseLogs(tx.meta.logMessages)];
}
const named = (evs, n) => evs.filter((e) => e.name === n);
const pool = () => program.account.pool.fetch(poolPda);
const bal = async (a) => (await getAccount(conn, a)).amount;

async function airdrop(pk, sol) {
  const sig = await conn.requestAirdrop(pk, sol * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, 'confirmed');
}

function coinAccounts(m) {
  return {
    pool: pda([b('pool'), m.toBuffer()]),
    solVault: pda([b('sol_vault'), m.toBuffer()]),
    engineToken: pda([b('engine_token'), m.toBuffer()]),
    tokenVault: getAssociatedTokenAddressSync(m, pda([b('pool'), m.toBuffer()]), true),
    metadata: pda([b('metadata'), METAPLEX.toBuffer(), m.toBuffer()], METAPLEX),
  };
}
function tradeAccounts(user, m = mint) {
  const c = coinAccounts(m);
  return {
    user: user.publicKey, config: configPda, pool: c.pool, mint: m, solVault: c.solVault, tokenVault: c.tokenVault, engineToken: c.engineToken,
    userToken: getAssociatedTokenAddressSync(m, user.publicKey),
    tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  };
}
async function buy(user, sol, m = mint) {
  const sig = await program.methods.buy(new BN(Math.round(sol * LAMPORTS_PER_SOL)), new BN(0))
    .accountsPartial(tradeAccounts(user, m)).preInstructions([cu]).signers([user]).rpc();
  return events(sig);
}
async function sell(user, amount, m = mint) {
  const sig = await program.methods.sell(new BN(amount.toString()), new BN(0))
    .accountsPartial(tradeAccounts(user, m)).preInstructions([cu]).signers([user]).rpc();
  return events(sig);
}

// direct user swap on the DAMM v2 pool (outside our program) to move price / create fees
async function dammSwap(user, solToToken, amountIn) {
  const userToken = getAssociatedTokenAddressSync(mint, user.publicKey);
  const userWsol = getAssociatedTokenAddressSync(NATIVE_MINT, user.publicKey);
  const pre = [
    createAssociatedTokenAccountIdempotentInstruction(user.publicKey, userWsol, user.publicKey, NATIVE_MINT),
    createAssociatedTokenAccountIdempotentInstruction(user.publicKey, userToken, user.publicKey, mint),
  ];
  if (solToToken) {
    pre.push(SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: userWsol, lamports: amountIn }));
    pre.push(createSyncNativeInstruction(userWsol));
  }
  const data = Buffer.concat([Buffer.from([248, 198, 158, 145, 225, 117, 135, 200]), new BN(amountIn.toString()).toArrayLike(Buffer, 'le', 8), Buffer.alloc(8)]);
  const k = (pubkey, w = false, s = false) => ({ pubkey, isWritable: w, isSigner: s });
  const ix = new TransactionInstruction({
    programId: DAMM,
    data,
    keys: [
      k(DAMM_POOL_AUTHORITY), k(dammPool, true),
      k(solToToken ? userWsol : userToken, true), k(solToToken ? userToken : userWsol, true),
      k(dammVaultA, true), k(dammVaultB, true), k(mint), k(NATIVE_MINT), k(user.publicKey, false, true),
      k(TOKEN_PROGRAM_ID), k(TOKEN_PROGRAM_ID), k(DAMM), k(dammEventAuthority), k(DAMM),
    ],
  });
  return sendAndConfirmTransaction(conn, new Transaction().add(cu, ...pre, ix), [user], { commitment: 'confirmed' });
}

function dammPrice(data) {
  const sqrt = data.readBigUInt64LE(456) + (data.readBigUInt64LE(464) << 64n);
  return Number(sqrt) ** 2 / 2 ** 128;
}

function tickAccounts(withRaydium) {
  const accs = {
    caller: crank.publicKey, config: configPda, pool: poolPda, mint, solVault, engineToken, engineWsol, unwrapWsol,
    wsolMint: NATIVE_MINT, dammPoolAuthority: DAMM_POOL_AUTHORITY, dammPool, dammPosition, positionNftAccount,
    dammTokenAVault: dammVaultA, dammTokenBVault: dammVaultB, dammEventAuthority, dammProgram: DAMM,
    tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  };
  const rem = withRaydium
    ? [RAY_CONFIG, rayAuthority, rayPool, rayVaultToken, rayVaultWsol, rayObservation, RAY].map((pubkey, i) => ({ pubkey, isSigner: false, isWritable: [2, 3, 4, 5].includes(i) }))
    : [];
  return { accs, rem };
}
async function tick(withRaydium = false) {
  const { accs, rem } = tickAccounts(withRaydium);
  const sig = await program.methods.engineTick().accountsPartial(accs).remainingAccounts(rem)
    .preInstructions([cu]).signers([crank]).rpc();
  return events(sig);
}

before(async () => {
  for (const kp of [admin, creator, crank, treasury]) await airdrop(kp.publicKey, 20);
  await airdrop(alice.publicKey, 200);
  await airdrop(bob.publicKey, 200);
});

test('initialize and update config', async () => {
  await program.methods.initializeConfig(treasury.publicKey)
    .accountsPartial({ admin: admin.publicKey, config: configPda, systemProgram: SystemProgram.programId }).rpc();
  const c = await program.account.config.fetch(configPda);
  assert.equal(c.feeBps, 100);
  assert.equal(c.settleTargetLamports.toString(), String(85 * LAMPORTS_PER_SOL));
  assert.equal(c.engine.catchDropBps, 150);
  assert.equal(c.raydiumSplitBps, 5000, 'graduation settles half into Raydium CPMM by default');
  // test params: low settle target, anchor rolls every trade, small burn threshold; the Raydium split stays at its default
  await program.methods.updateConfig({
    ...c,
    settleTargetLamports: new BN(12 * LAMPORTS_PER_SOL),
    burnMinLamports: new BN(1_000_000),
    tickTipLamports: new BN(10_000),
    engine: { ...c.engine, anchorWindowSlots: new BN(0) },
  }).accountsPartial({ admin: admin.publicKey, config: configPda }).rpc();
  const c2 = await program.account.config.fetch(configPda);
  assert.equal(c2.raydiumSplitBps, 5000);
  assert.equal(c2.settleTargetLamports.toString(), String(12 * LAMPORTS_PER_SOL));
});

test('create_coin mints supply, metadata, revokes mint authority', async () => {
  const sig = await program.methods.createCoin('Test Coin', 'TEST', 'https://example.com/t.json')
    .accountsPartial({
      creator: creator.publicKey, config: configPda, mint, pool: poolPda, solVault, tokenVault, engineToken, metadata,
      tokenMetadataProgram: METAPLEX, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId, rent: SYSVAR_RENT_PUBKEY,
    }).preInstructions([cu]).signers([creator, mintKp]).rpc();
  const ev = await events(sig);
  assert.equal(named(ev, 'coinCreated').length, 1);
  const m = await getMint(conn, mint);
  assert.equal(m.supply, 1_000_000_000_000_000n);
  assert.equal(m.decimals, 6);
  assert.equal(m.mintAuthority, null);
  assert.equal(m.freezeAuthority, null);
  const md = await conn.getAccountInfo(metadata);
  assert.ok(md && md.owner.equals(METAPLEX), 'metadata account created');
  assert.ok(md.data.includes(Buffer.from('Test Coin')));
  const p = await pool();
  assert.deepEqual(Object.keys(p.phase), ['curve']);
  assert.equal(p.creator.toBase58(), creator.publicKey.toBase58());
});

let bobTokens = 0n;
test('buys move the curve, split fees and fire the burn', async () => {
  const ev1 = await buy(alice, 2);
  const t1 = named(ev1, 'trade')[0].data;
  assert.equal(t1.isBuy, true);
  assert.equal(t1.fee.toString(), String(0.02 * LAMPORTS_PER_SOL));
  const ev2 = await buy(bob, 4);
  bobTokens = await bal(getAssociatedTokenAddressSync(mint, bob.publicKey));
  assert.ok(bobTokens > 0n);
  const p = await pool();
  assert.ok(p.creatorFeesAccrued.toNumber() > 0);
  assert.ok(p.protocolFeesAccrued.toNumber() > 0);
  assert.ok(p.engineSol.toNumber() > 0);
  // 6 SOL of volume -> 0.06 fee -> 0.018 engine -> 0.0036 burn tank >= 0.001: burned in tx 1 or 2
  const burns = [...named(ev1, 'burn'), ...named(ev2, 'burn')];
  assert.ok(burns.length >= 1, 'burn fired');
  assert.ok(p.totalBurned.toNumber() > 0);
  const supply = (await getMint(conn, mint)).supply;
  assert.equal(supply, 1_000_000_000_000_000n - BigInt(p.totalBurned.toString()));
  // SOL vault invariant
  const lamports = await conn.getBalance(solVault);
  const sum = [p.solVaultBase, p.realSol, p.engineSol, p.burnTankLamports, p.creatorFeesAccrued, p.protocolFeesAccrued]
    .reduce((a, x) => a + BigInt(x.toString()), 0n);
  assert.equal(BigInt(lamports), sum);
});

test('dump triggers a catch', async () => {
  const before = await pool();
  const ev = await sell(bob, bobTokens);
  const tr = named(ev, 'trade')[0].data;
  assert.equal(tr.isBuy, false);
  const c = named(ev, 'catch');
  assert.equal(c.length, 1, 'catch fired');
  assert.ok(c[0].data.tokensBought.toNumber() > 0);
  const p = await pool();
  assert.equal(p.catches.toNumber(), before.catches.toNumber() + 1);
  assert.ok(p.engineToken.toNumber() > 0);
  assert.equal(BigInt(p.engineToken.toString()), await bal(engineToken));
});

test('pump triggers a release', async () => {
  const before = await pool();
  const ev = await buy(bob, 3);
  const r = named(ev, 'release');
  assert.equal(r.length, 1, 'release fired');
  assert.ok(r[0].data.solReceived.toNumber() > 0);
  const p = await pool();
  assert.equal(p.releases.toNumber(), before.releases.toNumber() + 1);
  assert.ok(p.engineToken.toNumber() < before.engineToken.toNumber());
});

test('realistic flow with the default 15s anchor window: dumps after a fast pump are caught', async () => {
  // same sequence the backend end to end run used: 5 x 4 SOL buys back to back, then two sells of a third each
  const c = await program.account.config.fetch(configPda);
  await program.methods.updateConfig({ ...c, engine: { ...c.engine, anchorWindowSlots: new BN(38) } })
    .accountsPartial({ admin: admin.publicKey, config: configPda }).rpc();
  const mint2Kp = Keypair.generate();
  const m2 = mint2Kp.publicKey;
  const ca = coinAccounts(m2);
  await program.methods.createCoin('Second', 'SEC', 'https://example.com/s.json').accountsPartial({
    creator: creator.publicKey, config: configPda, mint: m2, pool: ca.pool, solVault: ca.solVault, tokenVault: ca.tokenVault,
    engineToken: ca.engineToken, metadata: ca.metadata, tokenMetadataProgram: METAPLEX, tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId, rent: SYSVAR_RENT_PUBKEY,
  }).preInstructions([cu]).signers([creator, mint2Kp]).rpc();
  const carol = Keypair.generate();
  await airdrop(carol.publicKey, 60);
  let releases = 0;
  for (let i = 0; i < 5; i++) releases += named(await buy(carol, 4, m2), 'release').length;
  const held = await bal(getAssociatedTokenAddressSync(m2, carol.publicKey));
  const e1 = await sell(carol, held / 3n, m2);
  const e2 = await sell(carol, held / 3n, m2);
  const catches = [...named(e1, 'catch'), ...named(e2, 'catch')];
  assert.equal(catches.length, 2, 'both dumps caught');
  const p2 = await program.account.pool.fetch(ca.pool);
  assert.equal(p2.catches.toNumber(), 2);
  assert.ok(p2.engineToken.toNumber() > 0);
  assert.equal(BigInt(p2.engineToken.toString()), await bal(ca.engineToken));
  // the engine now holds coin: the next pump is met with a release
  const e3 = await buy(carol, 5, m2);
  assert.equal(named(e3, 'release').length, 1, 'pump after the dump releases inventory');
  assert.equal(releases, 0, 'no release while the engine held no coin');
});

test('creator and protocol fee claims', async () => {
  const p = await pool();
  const c0 = await conn.getBalance(creator.publicKey);
  let ev = await events(await program.methods.claimCreatorFees()
    .accountsPartial({ creator: creator.publicKey, pool: poolPda, solVault, systemProgram: SystemProgram.programId })
    .signers([creator]).rpc());
  assert.equal(named(ev, 'feesClaimed')[0].data.amount.toString(), p.creatorFeesAccrued.toString());
  assert.ok((await conn.getBalance(creator.publicKey)) > c0);
  const tr0 = await conn.getBalance(treasury.publicKey);
  ev = await events(await program.methods.claimProtocolFees()
    .accountsPartial({ caller: crank.publicKey, config: configPda, pool: poolPda, solVault, protocolTreasury: treasury.publicKey, systemProgram: SystemProgram.programId })
    .signers([crank]).rpc());
  assert.equal(BigInt(await conn.getBalance(treasury.publicKey)) - BigInt(tr0), BigInt(p.protocolFeesAccrued.toString()));
  const p2 = await pool();
  assert.equal(p2.creatorFeesAccrued.toNumber(), 0);
  assert.equal(p2.protocolFeesAccrued.toNumber(), 0);
  await assert.rejects(program.methods.claimCreatorFees()
    .accountsPartial({ creator: creator.publicKey, pool: poolPda, solVault, systemProgram: SystemProgram.programId })
    .signers([creator]).rpc());
});

test('settle moves liquidity into Meteora DAMM v2 with the position owned by the pool PDA', async () => {
  await assert.rejects(settleTx(), /SettleTargetNotReached|0x177/);
  await buy(alice, 8);
  const p0 = await pool();
  assert.ok(p0.realSol.toNumber() >= 12 * LAMPORTS_PER_SOL);
  const ev = await events(await settleTx());
  const s = named(ev, 'settled');
  assert.equal(s.length, 1);
  const p = await pool();
  assert.deepEqual(Object.keys(p.phase), ['settled']);
  assert.equal(p.dammPool.toBase58(), dammPool.toBase58());
  const dp = await conn.getAccountInfo(dammPool);
  assert.ok(dp && dp.owner.equals(DAMM), 'DAMM v2 pool exists');
  const pos = await conn.getAccountInfo(dammPosition);
  assert.ok(pos && pos.owner.equals(DAMM), 'DAMM v2 position exists');
  assert.equal(new PublicKey(pos.data.subarray(8, 40)).toBase58(), dammPool.toBase58());
  const nft = await getAccount(conn, positionNftAccount, 'confirmed', TOKEN_2022_PROGRAM_ID);
  assert.equal(nft.owner.toBase58(), poolPda.toBase58(), 'position NFT held by Pool PDA');
  assert.equal(nft.amount, 1n);
  assert.ok((await bal(dammVaultA)) > 0n && (await bal(dammVaultB)) > 0n);
  // curve price ~= DAMM price
  const curveP = p0.virtualSol.toNumber() / p0.virtualToken.toNumber();
  const dp2 = dammPrice(dp.data);
  assert.ok(Math.abs(dp2 / curveP - 1) < 0.01, `price carried over ${dp2} vs ${curveP}`);
  assert.ok(p.raydiumSolReserved.toNumber() > 0);
  await assert.rejects(buy(alice, 1), /NotCurve|0x1775/);
});

function settleTx() {
  return program.methods.settle().accountsPartial({
    payer: crank.publicKey, config: configPda, pool: poolPda, mint, solVault, tokenVault, engineToken, engineWsol,
    settleToken: getAssociatedTokenAddressSync(mint, solVault, true),
    settleWsol: getAssociatedTokenAddressSync(NATIVE_MINT, solVault, true),
    wsolMint: NATIVE_MINT, dammConfig: DAMM_CONFIG, dammPoolAuthority: DAMM_POOL_AUTHORITY, dammPool, dammPosition,
    positionNftMint, positionNftAccount, dammTokenAVault: dammVaultA, dammTokenBVault: dammVaultB,
    dammEventAuthority, dammProgram: DAMM, tokenProgram: TOKEN_PROGRAM_ID, token2022Program: TOKEN_2022_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).preInstructions([
    cu,
    createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, getAssociatedTokenAddressSync(mint, solVault, true), solVault, mint),
    createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, getAssociatedTokenAddressSync(NATIVE_MINT, solVault, true), solVault, NATIVE_MINT),
  ]).signers([crank]).rpc();
}

test('settle_raydium creates the Raydium CPMM split pool', async () => {
  const sig = await program.methods.settleRaydium().accountsPartial({
    payer: crank.publicKey, config: configPda, pool: poolPda, mint, solVault, tokenVault, engineToken, engineWsol,
    settleToken: getAssociatedTokenAddressSync(mint, solVault, true),
    settleWsol: getAssociatedTokenAddressSync(NATIVE_MINT, solVault, true),
    wsolMint: NATIVE_MINT, ammConfig: RAY_CONFIG, rayAuthority, rayPool, lpMint: rayLpMint,
    creatorLpToken: getAssociatedTokenAddressSync(rayLpMint, solVault, true),
    rayVault0, rayVault1, createPoolFee: RAY_FEE, observation: rayObservation, raydiumProgram: RAY,
    tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    rent: SYSVAR_RENT_PUBKEY,
  }).preInstructions([cu]).signers([crank]).rpc();
  const ev = await events(sig);
  assert.equal(named(ev, 'raydiumSettled').length, 1);
  const rp = await conn.getAccountInfo(rayPool);
  assert.ok(rp && rp.owner.equals(RAY), 'Raydium pool exists');
  const p = await pool();
  assert.equal(p.raydiumPool.toBase58(), rayPool.toBase58());
  assert.ok((await bal(rayVaultToken)) > 0n);
  const lp = await getAccount(conn, getAssociatedTokenAddressSync(rayLpMint, solVault, true));
  assert.ok(lp.amount > 0n, 'LP held by the vault PDA');
});

test('engine_tick after settle: claims DAMM fees and catches a dump with a real swap', async () => {
  // a user dumps on DAMM v2 directly -> fees + price below anchor
  const aliceTokens = await bal(getAssociatedTokenAddressSync(mint, alice.publicKey));
  await dammSwap(alice, false, aliceTokens / 3n);
  const before = await pool();
  const engTok0 = await bal(engineToken);
  const crank0 = await conn.getBalance(crank.publicKey);
  const ev = await tick(false);
  const t = named(ev, 'engineTick')[0].data;
  assert.ok(t.feesClaimed.toNumber() > 0, 'DAMM position fees claimed');
  assert.equal(t.action, 1, 'catch on DAMM');
  const c = named(ev, 'catch')[0].data;
  assert.equal(c.venue, 1);
  assert.ok(c.tokensBought.toNumber() > 0);
  assert.ok(c.priceAfter > c.priceBefore || c.priceAfter.gt(c.priceBefore));
  assert.ok((await bal(engineToken)) > engTok0);
  const p = await pool();
  assert.ok(p.creatorFeesAccrued.toNumber() > 0, 'creator share of DAMM fees accrued');
  assert.equal(p.ticks.toNumber(), before.ticks.toNumber() + 1);
  assert.equal(BigInt(p.engineSol.toString()) + BigInt(p.burnTankLamports.toString()), await bal(engineWsol));
  assert.equal(BigInt(p.engineToken.toString()), await bal(engineToken));
  // tip paid in lamports (fee payer is admin wallet, crank only signs)
  assert.equal((await conn.getBalance(crank.publicKey)) - crank0, t.tip.toNumber());
  // creator can claim post-settle fees in SOL
  const ev2 = await events(await program.methods.claimCreatorFees()
    .accountsPartial({ creator: creator.publicKey, pool: poolPda, solVault, systemProgram: SystemProgram.programId })
    .signers([creator]).rpc());
  assert.ok(named(ev2, 'feesClaimed')[0].data.amount.toNumber() > 0);
});

test('engine_tick after a pump releases inventory and corrects the venue gap with Raydium', async () => {
  await dammSwap(bob, true, 6 * LAMPORTS_PER_SOL);
  const before = await pool();
  const ev = await tick(true);
  const t = named(ev, 'engineTick')[0].data;
  const r = named(ev, 'release');
  assert.ok(r.length >= 1, 'release/drip fired');
  assert.equal(r[0].data.venue, 1);
  assert.ok([2, 3].includes(t.action));
  const p = await pool();
  assert.ok(p.engineToken.toNumber() < before.engineToken.toNumber() + 1);
  assert.ok(p.releases.toNumber() > before.releases.toNumber());
  // DAMM price is now above Raydium: the gap correction round trip ran (engine wsol did not shrink)
  const ray0 = await bal(rayVaultToken);
  const ev2 = await tick(true);
  const t2 = named(ev2, 'engineTick')[0].data;
  assert.ok(t2 !== undefined);
  const ray1 = await bal(rayVaultToken);
  assert.notEqual(ray0, ray1, 'engine traded on Raydium to close the gap');
  const p2 = await pool();
  const dammBurns = [...named(ev, 'burn'), ...named(ev2, 'burn')].filter((e) => e.data.venue === 1);
  assert.ok(dammBurns.length >= 1, 'burn via DAMM v2 swap after settle');
  assert.ok(p2.totalBurned.gt(before.totalBurned));
  assert.equal((await getMint(conn, mint)).supply, 1_000_000_000_000_000n - BigInt(p2.totalBurned.toString()));
  assert.equal(BigInt(p2.engineSol.toString()) + BigInt(p2.burnTankLamports.toString()), await bal(engineWsol));
});
