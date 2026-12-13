import fs from 'node:fs';
import anchor from '@coral-xyz/anchor';
import { PublicKey, Keypair } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT } from '@solana/spl-token';
import { config } from './config.js';
import { primaryConnection } from './rpc.js';

const { Program, AnchorProvider, BorshCoder, EventParser } = anchor;

export const METADATA_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
export const DAMM_V2_PROGRAM_ID = new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG');
export const RAYDIUM_CPMM_PROGRAM_ID = new PublicKey('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');

let idl = null;
let program = null;
let coder = null;
let parser = null;

export function loadIdl() {
  if (idl) return idl;
  if (!fs.existsSync(config.programIdlPath)) return null;
  idl = JSON.parse(fs.readFileSync(config.programIdlPath, 'utf8'));
  return idl;
}

export function idlProgramId() {
  const i = loadIdl();
  return i?.address ? new PublicKey(i.address) : null;
}

// Read-only wallet: the backend builds instructions here, signing happens elsewhere.
const readonlyWallet = (pk) => ({
  publicKey: pk,
  signTransaction: async (t) => t,
  signAllTransactions: async (t) => t,
});

export function getProgram(programId) {
  if (program && program.programId.equals(programId)) return program;
  const i = loadIdl();
  if (!i) throw new Error('program IDL missing');
  const provider = new AnchorProvider(primaryConnection(), readonlyWallet(PublicKey.default), { commitment: config.commitment });
  program = new Program({ ...i, address: programId.toBase58() }, provider);
  coder = new BorshCoder(program.idl);
  parser = new EventParser(programId, coder);
  return program;
}

export function eventParser() { return parser; }
export function accountCoder() { return coder; }

// PDAs per SPEC.md
export const pdas = (programId) => ({
  config: PublicKey.findProgramAddressSync([Buffer.from('config')], programId)[0],
  pool: (mint) => PublicKey.findProgramAddressSync([Buffer.from('pool'), new PublicKey(mint).toBuffer()], programId)[0],
});

export const metadataPda = (mint) => PublicKey.findProgramAddressSync(
  [Buffer.from('metadata'), METADATA_PROGRAM_ID.toBuffer(), new PublicKey(mint).toBuffer()],
  METADATA_PROGRAM_ID,
)[0];

const camel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

function ixDef(name) {
  const i = loadIdl();
  const n = i.instructions.find((x) => x.name === name || camel(x.name) === camel(name));
  if (!n) throw new Error(`instruction ${name} not in IDL`);
  return n;
}

function flatAccounts(list, out = []) {
  for (const a of list) {
    if (a.accounts) flatAccounts(a.accounts, out);
    else out.push(a);
  }
  return out;
}

// Supplies every account in `candidates` whose name appears in the IDL for
// this instruction; the rest (fixed addresses, PDAs) are resolved by Anchor.
export function pickAccounts(name, candidates) {
  const def = ixDef(name);
  const out = {};
  for (const a of flatAccounts(def.accounts)) {
    const key = camel(a.name);
    if (candidates[key] !== undefined && candidates[key] !== null) out[key] = candidates[key];
  }
  return out;
}

export function ixAccountNames(name) {
  return flatAccounts(ixDef(name).accounts).map((a) => ({ name: camel(a.name), signer: !!a.signer, writable: !!a.writable, fixed: !!(a.address || a.pda) }));
}

export function methodsFor(name) {
  const p = program;
  return p.methods[camel(name)];
}

// Common account candidates for a pool on our program.
export function poolCandidates(programId, mint, user, extra = {}) {
  const P = pdas(programId);
  const m = new PublicKey(mint);
  const pool = P.pool(m);
  const u = user ? new PublicKey(user) : null;
  const userAta = u ? getAssociatedTokenAddressSync(m, u, true) : null;
  const seed = (name) => PublicKey.findProgramAddressSync([Buffer.from(name), m.toBuffer()], new PublicKey(programId))[0];
  const solVault = seed('sol_vault');
  return {
    solVault,
    engineToken: seed('engine_token'),
    engineWsol: seed('engine_wsol'),
    unwrapWsol: seed('unwrap'),
    positionNftMint: seed('position_nft'),
    settleToken: getAssociatedTokenAddressSync(m, solVault, true),
    settleWsol: getAssociatedTokenAddressSync(NATIVE_MINT, solVault, true),
    config: P.config,
    pool,
    mint: m,
    tokenMint: m,
    user: u, buyer: u, seller: u, signer: u, payer: u, trader: u, creator: u, owner: u, authority: u,
    userTokenAccount: userAta, userAta, userToken: userAta, traderTokenAccount: userAta,
    poolTokenVault: getAssociatedTokenAddressSync(m, pool, true),
    tokenVault: getAssociatedTokenAddressSync(m, pool, true),
    metadata: metadataPda(m),
    metadataProgram: METADATA_PROGRAM_ID,
    tokenMetadataProgram: METADATA_PROGRAM_ID,
    tokenProgram: TOKEN_PROGRAM_ID,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
    wsolMint: NATIVE_MINT,
    ...extra,
  };
}

// Convert Anchor-decoded values (BN, PublicKey, enums) into plain JSON.
export function plain(v) {
  if (v === null || v === undefined) return v;
  if (v instanceof PublicKey) return v.toBase58();
  if (anchor.BN.isBN(v)) return v.toString();
  if (Array.isArray(v)) return v.map(plain);
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    // Anchor enums decode as { variantName: {} }
    if (keys.length === 1 && v[keys[0]] && typeof v[keys[0]] === 'object' && Object.keys(v[keys[0]]).length === 0) return keys[0];
    const o = {};
    for (const k of keys) o[camel(k)] = plain(v[k]);
    return o;
  }
  return v;
}

export function freshKeypair() { return Keypair.generate(); }
