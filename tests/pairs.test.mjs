// Custom pair pools on a local validator: a classic Token quote (USDC-like, 6 decimals) and a
// Token-2022 quote (tokenized-stock-like, 8 decimals), from launch through graduation and the engine.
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
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync, getAccount, getMint, createAssociatedTokenAccountIdempotentInstruction,
  createMint, mintTo, getOrCreateAssociatedTokenAccount,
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

const conn = new Connection('http://127.0.0.1:8899', 'confirmed');
const admin = Keypair.generate();
const creator = Keypair.generate();
const alice = Keypair.generate();
const bob = Keypair.generate();
const crank = Keypair.generate();
const treasury = Keypair.generate();

const provider = new anchor.AnchorProvider(conn, new anchor.Wallet(admin), { commitment: 'confirmed' });
const program = new anchor.Program(idl, provider);
const parser = new anchor.EventParser(PROGRAM_ID, program.coder);
const pda = (seeds, pid = PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds, pid)[0];
const b = (s) => Buffer.from(s);
const configPda = pda([b('config')]);
const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });
const dammEventAuthority = pda([b('__event_authority')], DAMM);

async function events(sig) {
  const tx = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
  if (tx.meta.err) throw new Error('tx failed ' + JSON.stringify(tx.meta.err));
  return [...parser.parseLogs(tx.meta.logMessages)];
}
const named = (evs, n) => evs.filter((e) => e.name === n);
async function airdrop(pk, sol) {
  await conn.confirmTransaction(await conn.requestAirdrop(pk, sol * LAMPORTS_PER_SOL), 'confirmed');
}

// one launched coin against one quote
function coin(quote, qprog) {
  const kp = Keypair.generate();
  const m = kp.publicKey;
  const pool = pda([b('pool'), m.toBuffer()]);
  const solVault = pda([b('sol_vault'), m.toBuffer()]);
  const positionNftMint = pda([b('position_nft'), m.toBuffer()]);
  const [hi, lo] = Buffer.compare(m.toBuffer(), quote.toBuffer()) > 0 ? [m, quote] : [quote, m];
  const dammPool = pda([b('pool'), DAMM_CONFIG.toBuffer(), hi.toBuffer(), lo.toBuffer()], DAMM);
  return {
    kp, mint: m, quote, qprog, pool, solVault, positionNftMint, dammPool,
    pair: pda([b('pair'), quote.toBuffer()]),
    engineToken: pda([b('engine_token'), m.toBuffer()]),
    tokenVault: getAssociatedTokenAddressSync(m, pool, true),
    quoteVault: getAssociatedTokenAddressSync(quote, pool, true, qprog),
    metadata: pda([b('metadata'), METAPLEX.toBuffer(), m.toBuffer()], METAPLEX),
    dammPosition: pda([b('position'), positionNftMint.toBuffer()], DAMM),
    positionNftAccount: pda([b('position_nft_account'), positionNftMint.toBuffer()], DAMM),
    dammVaultA: pda([b('token_vault'), m.toBuffer(), dammPool.toBuffer()], DAMM),
    dammVaultB: pda([b('token_vault'), quote.toBuffer(), dammPool.toBuffer()], DAMM),
    settleToken: getAssociatedTokenAddressSync(m, solVault, true),
    settleQuote: getAssociatedTokenAddressSync(quote, solVault, true, qprog),
  };
}
const fetchPool = (c) => program.account.pool.fetch(c.pool);
const qbal = async (c, a) => (await getAccount(conn, a, 'confirmed', c.qprog)).amount;
const tbal = async (a) => (await getAccount(conn, a)).amount;

async function create(c, name) {
  const sig = await program.methods.createCoinPair(name, name.slice(0, 4).toUpperCase(), 'https://example.com/p.json').accountsPartial({
    creator: creator.publicKey, config: configPda, pair: c.pair, mint: c.mint, pool: c.pool, solVault: c.solVault,
    tokenVault: c.tokenVault, engineToken: c.engineToken, quoteMint: c.quote, quoteVault: c.quoteVault, quoteProgram: c.qprog,
    metadata: c.metadata, tokenMetadataProgram: METAPLEX, tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId, rent: SYSVAR_RENT_PUBKEY,
  }).preInstructions([cu]).signers([creator, c.kp]).rpc();
  return events(sig);
}
function tradeAccs(c, user) {
  return {
    user: user.publicKey, config: configPda, pair: c.pair, pool: c.pool, mint: c.mint, tokenVault: c.tokenVault,
    engineToken: c.engineToken, userToken: getAssociatedTokenAddressSync(c.mint, user.publicKey),
    quoteMint: c.quote, quoteVault: c.quoteVault, userQuote: getAssociatedTokenAddressSync(c.quote, user.publicKey, false, c.qprog),
    quoteProgram: c.qprog, tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  };
}
async function buy(c, user, amount) {
  return events(await program.methods.buyPair(new BN(amount.toString()), new BN(0)).accountsPartial(tradeAccs(c, user))
    .preInstructions([cu]).signers([user]).rpc());
}
async function sell(c, user, amount) {
  return events(await program.methods.sellPair(new BN(amount.toString()), new BN(0)).accountsPartial(tradeAccs(c, user))
    .preInstructions([cu]).signers([user]).rpc());
}
function settleTx(c) {
  return program.methods.settlePair().accountsPartial({
    payer: crank.publicKey, config: configPda, pair: c.pair, pool: c.pool, mint: c.mint, solVault: c.solVault,
    tokenVault: c.tokenVault, engineToken: c.engineToken, quoteMint: c.quote, quoteVault: c.quoteVault,
    settleToken: c.settleToken, settleQuote: c.settleQuote, quoteProgram: c.qprog, dammConfig: DAMM_CONFIG,
    dammPoolAuthority: DAMM_POOL_AUTHORITY, dammPool: c.dammPool, dammPosition: c.dammPosition,
    positionNftMint: c.positionNftMint, positionNftAccount: c.positionNftAccount, dammTokenAVault: c.dammVaultA,
    dammTokenBVault: c.dammVaultB, dammEventAuthority, dammProgram: DAMM, tokenProgram: TOKEN_PROGRAM_ID,
    token2022Program: TOKEN_2022_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
  }).preInstructions([
    cu,
    createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, c.settleToken, c.solVault, c.mint),
    createAssociatedTokenAccountIdempotentInstruction(crank.publicKey, c.settleQuote, c.solVault, c.quote, c.qprog),
  ]).signers([crank]).rpc();
}
async function tick(c) {
  return events(await program.methods.engineTickPair().accountsPartial({
    caller: crank.publicKey, config: configPda, pair: c.pair, pool: c.pool, mint: c.mint, engineToken: c.engineToken,
    quoteMint: c.quote, quoteVault: c.quoteVault, quoteProgram: c.qprog, dammPoolAuthority: DAMM_POOL_AUTHORITY,
    dammPool: c.dammPool, dammPosition: c.dammPosition, positionNftAccount: c.positionNftAccount,
    dammTokenAVault: c.dammVaultA, dammTokenBVault: c.dammVaultB, dammEventAuthority, dammProgram: DAMM, tokenProgram: TOKEN_PROGRAM_ID,
  }).preInstructions([cu]).signers([crank]).rpc());
}
// a user trading on the graduated DAMM pool directly
async function dammSwap(c, user, quoteToToken, amountIn) {
  const userToken = getAssociatedTokenAddressSync(c.mint, user.publicKey);
  const userQuote = getAssociatedTokenAddressSync(c.quote, user.publicKey, false, c.qprog);
  const data = Buffer.concat([Buffer.from([248, 198, 158, 145, 225, 117, 135, 200]), new BN(amountIn.toString()).toArrayLike(Buffer, 'le', 8), Buffer.alloc(8)]);
  const k = (pubkey, w = false, s = false) => ({ pubkey, isWritable: w, isSigner: s });
  const ix = new TransactionInstruction({
    programId: DAMM, data,
    keys: [
      k(DAMM_POOL_AUTHORITY), k(c.dammPool, true),
      k(quoteToToken ? userQuote : userToken, true), k(quoteToToken ? userToken : userQuote, true),
      k(c.dammVaultA, true), k(c.dammVaultB, true), k(c.mint), k(c.quote), k(user.publicKey, false, true),
      k(TOKEN_PROGRAM_ID), k(c.qprog), k(DAMM), k(dammEventAuthority), k(DAMM),
    ],
  });
  return sendAndConfirmTransaction(conn, new Transaction().add(cu, ix), [user], { commitment: 'confirmed' });
}

// the pool's books must match what the quote vault really holds
async function vaultInvariant(c) {
  const p = await fetchPool(c);
  const held = await qbal(c, c.quoteVault);
  const sum = [p.realSol, p.engineSol, p.burnTankLamports, p.creatorFeesAccrued, p.protocolFeesAccrued]
    .reduce((a, x) => a + BigInt(x.toString()), 0n);
  assert.equal(held, sum, 'quote vault == books');
}

const Q = {}; // quotes: usdc (Token, 6 dp), stock (Token-2022, 8 dp)

before(async () => {
  for (const kp of [admin, creator, crank, treasury, alice, bob]) await airdrop(kp.publicKey, 50);
  Q.usdc = { mint: await createMint(conn, admin, admin.publicKey, null, 6, undefined, undefined, TOKEN_PROGRAM_ID), prog: TOKEN_PROGRAM_ID, unit: 1e6 };
  Q.stock = { mint: await createMint(conn, admin, admin.publicKey, null, 8, Keypair.generate(), undefined, TOKEN_2022_PROGRAM_ID), prog: TOKEN_2022_PROGRAM_ID, unit: 1e8 };
  for (const q of Object.values(Q)) {
    for (const u of [creator, alice, bob, treasury]) {
      const ata = await getOrCreateAssociatedTokenAccount(conn, admin, q.mint, u.publicKey, false, 'confirmed', undefined, q.prog);
      if (u !== creator && u !== treasury) await mintTo(conn, admin, q.mint, ata.address, admin, BigInt(1_000_000 * q.unit), [], undefined, q.prog);
    }
  }
});

test('config and the pair list', async () => {
  await program.methods.initializeConfig(treasury.publicKey)
    .accountsPartial({ admin: admin.publicKey, config: configPda, systemProgram: SystemProgram.programId }).rpc();
  const c = await program.account.config.fetch(configPda);
  await program.methods.updateConfig({ ...c, engine: { ...c.engine, anchorWindowSlots: new BN(0) } })
    .accountsPartial({ admin: admin.publicKey, config: configPda }).rpc();
  // USDC: starts at 5,000 virtual, graduates at 2,000 raised (test numbers)
  await program.methods.addPair({ initialVirtualQuote: new BN(5_000 * 1e6), settleTarget: new BN(2_000 * 1e6), burnMin: new BN(1e6), enabled: true })
    .accountsPartial({ admin: admin.publicKey, config: configPda, quoteMint: Q.usdc.mint, pair: pda([b('pair'), Q.usdc.mint.toBuffer()]), systemProgram: SystemProgram.programId }).rpc();
  // stock: 25 virtual shares, graduates at 10 shares raised
  await program.methods.addPair({ initialVirtualQuote: new BN(25 * 1e8), settleTarget: new BN(10 * 1e8), burnMin: new BN(1e5), enabled: true })
    .accountsPartial({ admin: admin.publicKey, config: configPda, quoteMint: Q.stock.mint, pair: pda([b('pair'), Q.stock.mint.toBuffer()]), systemProgram: SystemProgram.programId }).rpc();
  const p1 = await program.account.pairConfig.fetch(pda([b('pair'), Q.usdc.mint.toBuffer()]));
  assert.equal(p1.decimals, 6);
  assert.equal(p1.quoteProgram.toBase58(), TOKEN_PROGRAM_ID.toBase58());
  const p2 = await program.account.pairConfig.fetch(pda([b('pair'), Q.stock.mint.toBuffer()]));
  assert.equal(p2.decimals, 8);
  assert.equal(p2.quoteProgram.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58());
  // only the admin can add pairs
  const rogue = Keypair.generate();
  await airdrop(rogue.publicKey, 2);
  const fake = await createMint(conn, rogue, rogue.publicKey, null, 6);
  await assert.rejects(program.methods.addPair({ initialVirtualQuote: new BN(1), settleTarget: new BN(1), burnMin: new BN(0), enabled: true })
    .accountsPartial({ admin: rogue.publicKey, config: configPda, quoteMint: fake, pair: pda([b('pair'), fake.toBuffer()]), systemProgram: SystemProgram.programId })
    .signers([rogue]).rpc());
});

for (const [label, key] of [['USDC (Token)', 'usdc'], ['tokenized stock (Token-2022)', 'stock']]) {
  let c;
  test(`${label}: launch, buy, sell, engine catch and release`, async () => {
    const q = Q[key];
    c = coin(q.mint, q.prog);
    const ev = await create(c, key === 'usdc' ? 'Dollar Coin' : 'Stock Coin');
    assert.equal(named(ev, 'pairCoinCreated').length, 1);
    const p = await fetchPool(c);
    assert.equal(p.quoteMint.toBase58(), q.mint.toBase58());
    assert.equal(p.quoteProgram.toBase58(), q.prog.toBase58());
    assert.deepEqual(Object.keys(p.phase), ['curve']);
    // the SOL instructions refuse a pair pool
    await assert.rejects(program.methods.buy(new BN(1e6), new BN(0)).accountsPartial({
      user: alice.publicKey, config: configPda, pool: c.pool, mint: c.mint, solVault: c.solVault, tokenVault: c.tokenVault,
      engineToken: c.engineToken, userToken: getAssociatedTokenAddressSync(c.mint, alice.publicKey),
      tokenProgram: TOKEN_PROGRAM_ID, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
    }).signers([alice]).rpc(), /WrongPair/);

    const unit = q.unit;
    const a0 = await qbal(c, getAssociatedTokenAddressSync(q.mint, alice.publicKey, false, q.prog));
    const e1 = await buy(c, alice, (key === 'usdc' ? 300 : 1.5) * unit);
    const t1 = named(e1, 'trade')[0].data;
    assert.equal(t1.isBuy, true);
    assert.equal(t1.fee.toString(), String(Math.round((key === 'usdc' ? 3 : 0.015) * unit)));
    assert.equal(a0 - (await qbal(c, getAssociatedTokenAddressSync(q.mint, alice.publicKey, false, q.prog))), BigInt((key === 'usdc' ? 300 : 1.5) * unit));
    await buy(c, bob, (key === 'usdc' ? 500 : 2.5) * unit);
    await vaultInvariant(c);
    const bobTok = await tbal(getAssociatedTokenAddressSync(c.mint, bob.publicKey));
    const s = await sell(c, bob, bobTok);
    assert.equal(named(s, 'catch').length, 1, 'dump caught');
    const p2 = await fetchPool(c);
    assert.ok(p2.engineToken.toNumber() > 0);
    assert.equal(BigInt(p2.engineToken.toString()), await tbal(c.engineToken));
    await vaultInvariant(c);
    const r = await buy(c, bob, (key === 'usdc' ? 400 : 2) * unit);
    assert.equal(named(r, 'release').length, 1, 'pump released into');
    await vaultInvariant(c);
  });

  test(`${label}: fee claims pay out in the quote token`, async () => {
    const q = Q[key];
    const p = await fetchPool(c);
    const cq = getAssociatedTokenAddressSync(q.mint, creator.publicKey, false, q.prog);
    const before = await qbal(c, cq);
    await events(await program.methods.claimCreatorFeesPair().accountsPartial({
      recipient: creator.publicKey, config: configPda, pair: c.pair, pool: c.pool, quoteMint: q.mint, quoteVault: c.quoteVault,
      recipientQuote: cq, quoteProgram: q.prog,
    }).signers([creator]).rpc());
    assert.equal((await qbal(c, cq)) - before, BigInt(p.creatorFeesAccrued.toString()));
    const tq = getAssociatedTokenAddressSync(q.mint, treasury.publicKey, false, q.prog);
    await events(await program.methods.claimProtocolFeesPair().accountsPartial({
      recipient: treasury.publicKey, config: configPda, pair: c.pair, pool: c.pool, quoteMint: q.mint, quoteVault: c.quoteVault,
      recipientQuote: tq, quoteProgram: q.prog,
    }).signers([treasury]).rpc());
    assert.equal(await qbal(c, tq), BigInt(p.protocolFeesAccrued.toString()));
    // nobody else can claim the creator's fees
    await assert.rejects(program.methods.claimCreatorFeesPair().accountsPartial({
      recipient: alice.publicKey, config: configPda, pair: c.pair, pool: c.pool, quoteMint: q.mint, quoteVault: c.quoteVault,
      recipientQuote: getAssociatedTokenAddressSync(q.mint, alice.publicKey, false, q.prog), quoteProgram: q.prog,
    }).signers([alice]).rpc());
    await vaultInvariant(c);
  });

  test(`${label}: graduates into a Meteora DAMM v2 pool against the quote`, async () => {
    const q = Q[key];
    await assert.rejects(settleTx(c), /SettleTargetNotReached/);
    await buy(c, alice, (key === 'usdc' ? 1_800 : 9) * q.unit);
    const p0 = await fetchPool(c);
    assert.ok(p0.realSol.gte(new BN((key === 'usdc' ? 2_000 : 10) * q.unit)));
    const ev = await events(await settleTx(c));
    assert.equal(named(ev, 'settled').length, 1);
    const p = await fetchPool(c);
    assert.deepEqual(Object.keys(p.phase), ['settled']);
    const dp = await conn.getAccountInfo(c.dammPool);
    assert.ok(dp && dp.owner.equals(DAMM), 'DAMM pool exists');
    const nft = await getAccount(conn, c.positionNftAccount, 'confirmed', TOKEN_2022_PROGRAM_ID);
    assert.equal(nft.owner.toBase58(), c.pool.toBase58(), 'position held by the pool');
    assert.ok((await tbal(c.dammVaultA)) > 0n);
    assert.ok((await qbal(c, c.dammVaultB)) > 0n);
    const sqrt = dp.data.readBigUInt64LE(456) + (dp.data.readBigUInt64LE(464) << 64n);
    const dammP = Number(sqrt) ** 2 / 2 ** 128;
    const curveP = p0.virtualSol.toNumber() / p0.virtualToken.toNumber();
    assert.ok(Math.abs(dammP / curveP - 1) < 0.01, `price carried over ${dammP} vs ${curveP}`);
    assert.equal((await getMint(conn, c.mint)).supply + BigInt(p.totalBurned.toString()), 1_000_000_000_000_000n);
    // the vault keeps exactly the books after graduation
    const held = await qbal(c, c.quoteVault);
    const sum = [p.engineSol, p.burnTankLamports, p.creatorFeesAccrued, p.protocolFeesAccrued].reduce((a, x) => a + BigInt(x.toString()), 0n);
    assert.equal(held, sum);
    await assert.rejects(buy(c, alice, q.unit), /NotCurve/);
  });

  test(`${label}: engine ticks on the graduated pool, catching a dump`, async () => {
    const aliceTok = await tbal(getAssociatedTokenAddressSync(c.mint, alice.publicKey));
    await dammSwap(c, alice, false, aliceTok / 3n);
    const before = await fetchPool(c);
    const ev = await tick(c);
    const t = named(ev, 'engineTick')[0].data;
    assert.ok(t.feesClaimed.toNumber() > 0, 'position fees claimed in the quote');
    assert.equal(named(ev, 'catch').length, 1, 'dump caught on DAMM');
    const p = await fetchPool(c);
    assert.ok(p.engineToken.gt(before.engineToken));
    assert.equal(BigInt(p.engineToken.toString()), await tbal(c.engineToken));
    const held = await qbal(c, c.quoteVault);
    const sum = [p.engineSol, p.burnTankLamports, p.creatorFeesAccrued, p.protocolFeesAccrued].reduce((a, x) => a + BigInt(x.toString()), 0n);
    assert.equal(held, sum, 'books still match after the tick');
    // a pump on DAMM, then the engine sells into it
    await dammSwap(c, bob, true, BigInt((key === 'usdc' ? 800 : 4) * Q[key].unit));
    const ev2 = await tick(c);
    assert.ok(named(ev2, 'release').length === 1, 'released into the pump');
  });
}
