import fs from 'node:fs';
import { Keypair, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } from '@solana/web3.js';
import { config, LAMPORTS, explorer } from './config.js';
import { db, getState, setState } from './db.js';
import { withRpc } from './rpc.js';
import { log } from './log.js';
import { loadWallets, importWallet, getOrCreateAux } from './wallets.js';
import { deployCost, deployProgram, readSo } from './deployer.js';
import { getProgram, idlProgramId, loadIdl, pdas, pickAccounts } from './program.js';
import { sendSigned } from './send.js';
import { devKeypair } from './devkey.js';

const sol = (l) => (l / LAMPORTS).toFixed(4);
// amounts to send are rounded up so sending exactly the printed number is enough
const solUp = (l) => (Math.ceil(l / 1e5) / 1e4).toFixed(4);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const runtime = {
  wallets: null,
  programId: null,
  configReady: false,
};

const programKeypairPath = () => new URL('../artifacts/living_pool-keypair.json', import.meta.url).pathname;

async function balance(pk) {
  return withRpc((c) => c.getBalance(pk), { label: 'getBalance' });
}

async function waitForFunding(items) {
  for (;;) {
    const lines = [];
    let ok = true;
    for (const it of items) {
      const bal = await balance(it.pubkey);
      if (bal < it.need) {
        ok = false;
        lines.push(`FUND ${it.role.toUpperCase()} ${it.pubkey.toBase58()} with ${solUp(it.need - bal)} SOL (needs ${solUp(it.need)} SOL total, has ${sol(bal)}) ${explorer('account', it.pubkey.toBase58())}`);
      }
    }
    if (ok) return;
    for (const l of lines) log.info(l);
    await wait(config.fundingPollMs);
  }
}

// The dev wallet pays another app wallet up to `need` lamports.
async function topUp(from, to, need) {
  const have = await balance(to);
  if (have >= need * 0.5) return;
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }),
    SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: need - have }),
  );
  const sig = await sendSigned(tx, [from], 'fund');
  log.info(`dev wallet funded ${to.toBase58()} with ${sol(need - have)} SOL tx ${sig}`);
}

export async function boot() {
  const w = await loadWallets();
  // with a dev key set, the dev wallet deploys and is the config admin
  const dev = devKeypair();
  if (dev) w.deployer = dev;
  runtime.wallets = w;
  log.info(`deployer ${w.deployer.publicKey.toBase58()}`);
  log.info(`crank    ${w.crank.publicKey.toBase58()}`);
  log.info(`treasury ${w.treasury.publicKey.toBase58()}`);

  const idl = loadIdl();
  if (!idl || !fs.existsSync(config.programSoPath)) {
    throw new Error(`program artifacts missing (${config.programSoPath}, ${config.programIdlPath})`);
  }

  // The program keypair must match the program's declared id (IDL address).
  const shipped = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(programKeypairPath(), 'utf8'))));
  const programKp = await importWallet('program', shipped);
  const declared = idlProgramId();
  if (declared && !declared.equals(programKp.publicKey)) {
    throw new Error(`stored program key ${programKp.publicKey.toBase58()} does not match declared id ${declared.toBase58()}`);
  }
  runtime.programId = programKp.publicKey;
  log.info(`program  ${programKp.publicKey.toBase58()}`);

  const deployed = await withRpc((c) => c.getAccountInfo(programKp.publicKey), { label: 'getProgram' });
  if (!deployed?.executable) {
    const so = readSo();
    const cost = await deployCost(so.length);
    log.info(`program binary ${so.length} bytes, ${cost.chunks} write txs; rent buffer ${sol(cost.bufRent)} + programdata ${sol(cost.pdRent)} + program ${sol(cost.progRent)} + fees ${sol(cost.fees)} + buffer ${sol(cost.buffer)} SOL`);
    await waitForFunding(dev
      ? [{ role: 'dev wallet', pubkey: dev.publicKey, need: cost.total + Math.round(config.crankFundSol * LAMPORTS) + Math.round(config.devLaunchReserveSol * LAMPORTS) }]
      : [
        { role: 'deployer', pubkey: w.deployer.publicKey, need: cost.total },
        { role: 'crank', pubkey: w.crank.publicKey, need: Math.round(config.crankFundSol * LAMPORTS) },
      ]);
    if (dev) await topUp(dev, w.crank.publicKey, Math.round(config.crankFundSol * LAMPORTS));
    const bufferKp = await getOrCreateAux(`buffer:${programKp.publicKey.toBase58()}`);
    const res = await deployProgram({ payer: w.deployer, programKp, bufferKp, so });
    // the loader makes a new program callable from the next slot on
    const deploySlot = await withRpc((c) => c.getSlot(config.commitment), { label: 'slot' });
    while ((await withRpc((c) => c.getSlot(config.commitment), { label: 'slot' })) <= deploySlot + 1) await wait(400);
    await setState('deploy', { programId: res.programId.toBase58(), programData: res.programData.toBase58(), signature: res.signature, at: new Date() });
  } else {
    if (dev) await topUp(dev, w.crank.publicKey, Math.round(config.crankFundSol * LAMPORTS));
    await waitForFunding([{ role: 'crank', pubkey: w.crank.publicKey, need: Math.round(config.crankFundSol * 0.2 * LAMPORTS) }]);
  }
  await setState('programId', programKp.publicKey.toBase58());

  await ensureConfig();
  return runtime;
}

export async function ensureConfig() {
  const programId = runtime.programId;
  const program = getProgram(programId);
  const configPda = pdas(programId).config;
  const info = await withRpc((c) => c.getAccountInfo(configPda), { label: 'getConfig' });
  if (!info) {
    const w = runtime.wallets;
    const def = program.idl.instructions.find((i) => i.name === 'initialize_config' || i.name === 'initializeConfig');
    const args = buildInitArgs(def, w);
    const accounts = pickAccounts('initialize_config', {
      config: configPda,
      admin: w.deployer.publicKey,
      authority: w.deployer.publicKey,
      payer: w.deployer.publicKey,
      protocolTreasury: w.treasury.publicKey,
      treasury: w.treasury.publicKey,
      program: programId,
      programData: PublicKey.findProgramAddressSync([programId.toBuffer()], new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'))[0],
    });
    const ixn = await program.methods[def.name.replace(/_([a-z])/g, (_, c) => c.toUpperCase())](...args).accountsPartial(accounts).instruction();
    const sig = await sendSigned(new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: config.priorityMicroLamports }), ixn), [w.deployer], 'initialize_config');
    log.info(`initialize_config tx ${sig}`);
    await setState('initConfig', { signature: sig, at: new Date() });
  }
  runtime.configReady = true;
  await setState('configReady', true);
  log.info(`config ${configPda.toBase58()} ready`);
}

// Fills initialize_config args by name. Fee and engine settings are the program's own defaults.
function buildInitArgs(def, w) {
  const values = {
    protocol_treasury: w.treasury.publicKey,
  };
  // Anchor's Program camelCases IDL names; values are keyed in snake_case
  const snake = (n) => n.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return def.args.map((a) => {
    const k = snake(a.name);
    if (k in values) return values[k];
    throw new Error(`initialize_config arg ${a.name} has no value`);
  });
}
