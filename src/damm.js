import { PublicKey } from '@solana/web3.js';
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { DAMM_V2_PROGRAM_ID, RAYDIUM_CPMM_PROGRAM_ID } from './program.js';

// Meteora DAMM v2 (cp-amm) PDA derivations, matching the program's seeds.
const P = DAMM_V2_PROGRAM_ID;
const pda = (seeds, prog = P) => PublicKey.findProgramAddressSync(seeds, prog)[0];
const maxKey = (a, b) => (Buffer.compare(a.toBuffer(), b.toBuffer()) > 0 ? a : b);
const minKey = (a, b) => (Buffer.compare(a.toBuffer(), b.toBuffer()) > 0 ? b : a);

export const damm = {
  programId: P,
  poolAuthority: pda([Buffer.from('pool_authority')]),
  eventAuthority: pda([Buffer.from('__event_authority')]),
  pool: (configPk, a, b) => pda([Buffer.from('pool'), configPk.toBuffer(), maxKey(a, b).toBuffer(), minKey(a, b).toBuffer()]),
  customizablePool: (a, b) => pda([Buffer.from('cpool'), maxKey(a, b).toBuffer(), minKey(a, b).toBuffer()]),
  position: (nftMint) => pda([Buffer.from('position'), nftMint.toBuffer()]),
  positionNftAccount: (nftMint) => pda([Buffer.from('position_nft_account'), nftMint.toBuffer()]),
  tokenVault: (mint, pool) => pda([Buffer.from('token_vault'), mint.toBuffer(), pool.toBuffer()]),
};

// Raydium CPMM PDA derivations.
const R = RAYDIUM_CPMM_PROGRAM_ID;
export const cpmm = {
  programId: R,
  authority: pda([Buffer.from('vault_and_lp_mint_auth_seed')], R),
  pool: (ammConfig, m0, m1) => pda([Buffer.from('pool'), ammConfig.toBuffer(), m0.toBuffer(), m1.toBuffer()], R),
  vault: (pool, mint) => pda([Buffer.from('pool_vault'), pool.toBuffer(), mint.toBuffer()], R),
  lpMint: (pool) => pda([Buffer.from('pool_lp_mint'), pool.toBuffer()], R),
  observation: (pool) => pda([Buffer.from('observation'), pool.toBuffer()], R),
};

// Accounts for settle / engine_tick. dammConfig comes from our on-chain Config;
// the position NFT mint is our program's PDA ["position_nft", mint].
export function settleCandidates(mint, positionNftMint, dammConfig, quoteMint = NATIVE_MINT) {
  const m = new PublicKey(mint);
  const q = new PublicKey(quoteMint);
  const nft = new PublicKey(positionNftMint);
  const dammPool = damm.pool(new PublicKey(dammConfig), m, q);
  return {
    dammConfig: new PublicKey(dammConfig),
    dammProgram: P,
    dammPoolAuthority: damm.poolAuthority,
    dammEventAuthority: damm.eventAuthority,
    dammPool,
    dammPosition: damm.position(nft),
    positionNftMint: nft,
    positionNftAccount: damm.positionNftAccount(nft),
    dammTokenAVault: damm.tokenVault(m, dammPool),
    dammTokenBVault: damm.tokenVault(q, dammPool),
    wsolMint: NATIVE_MINT,
    token2022Program: TOKEN_2022_PROGRAM_ID,
  };
}
