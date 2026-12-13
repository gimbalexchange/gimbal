// All runtime settings. Only MONGO_URI and TOKEN_CA have no default.
// Every other value can be overridden with the env var of the same name (see README).
const env = process.env;
const list = (v, d) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : d);
const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

// Public keyless mainnet endpoints, tried in order with automatic fallback.
export const MAINNET_RPCS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
  'https://solana.drpc.org',
  'https://rpc.ankr.com/solana',
  'https://solana-mainnet.public.blastapi.io',
  'https://endpoints.omniatech.io/v1/sol/mainnet/public',
  'https://solana.api.onfinality.io/public',
  'https://api.blockeden.xyz/solana/mainnet',
];

export const config = {
  mongoUri: env.MONGO_URI || '',
  tokenCa: env.TOKEN_CA || '',
  port: num(env.PORT, 3000),
  cluster: env.CLUSTER || 'mainnet-beta',
  rpcUrls: list(env.RPC_URLS || env.RPC_URL, MAINNET_RPCS),
  devPrivateKey: env.DEV_PRIVATE_KEY || '', // optional: an existing key to use as the fee wallet (never logged)
  wsUrl: env.WS_URL || '',
  collectionPrefix: env.COLLECTION_PREFIX || 'lp_',
  dbName: env.DB_NAME || 'livingpool',
  programSoPath: env.PROGRAM_SO_PATH || new URL('../artifacts/living_pool.so', import.meta.url).pathname,
  programIdlPath: env.PROGRAM_IDL_PATH || new URL('../artifacts/living_pool.json', import.meta.url).pathname,
  commitment: env.COMMITMENT || 'confirmed',
  fundingPollMs: num(env.FUNDING_POLL_MS, 15000),
  indexerPollMs: num(env.INDEXER_POLL_MS, 5000),
  crankIntervalMs: num(env.CRANK_INTERVAL_MS, 20000),
  treasuryIntervalMs: num(env.TREASURY_INTERVAL_MS, 10 * 60 * 1000),
  treasuryMinSol: num(env.TREASURY_MIN_SOL, 0.05),
  treasuryKeepSol: num(env.TREASURY_KEEP_SOL, 0.01),
  crankFundSol: num(env.CRANK_FUND_SOL, 0.05),
  devLaunchReserveSol: num(env.DEV_LAUNCH_RESERVE_SOL, 2.2), // kept in the dev wallet for the token launch and its 5% first buy
  deployBufferSol: num(env.DEPLOY_BUFFER_SOL, 0.05),
  maxDataLenFactor: num(env.MAX_DATA_LEN_FACTOR, 1.25), // programdata room for upgrades (ExtendProgram can add more later)
  writeChunkBytes: num(env.WRITE_CHUNK_BYTES, 900),
  writeConcurrency: num(env.WRITE_CONCURRENCY, 6),
  priorityMicroLamports: num(env.PRIORITY_MICRO_LAMPORTS, 20000),
  slippageBps: num(env.TREASURY_SLIPPAGE_BPS, 300),
  // Gimbal's own token: engine clocks and fee flow (rules themselves are fixed in src/platform/strategy.js)
  engineTickMs: num(env.ENGINE_TICK_MS, 1000),
  engineBeatMs: num(env.ENGINE_BEAT_MS, 250),
  engineSlowMs: num(env.ENGINE_SLOW_MS, 30000),
  autoClaim: env.AUTO_CLAIM === '1',
  engineOn: env.ENGINE_ON === '1',
  feeClaimMs: num(env.FEE_CLAIM_MS, 10 * 60 * 1000),
  feeRecycleMs: num(env.FEE_RECYCLE_MS, 60000),
  raydiumAmmConfig: env.RAYDIUM_AMM_CONFIG || 'D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2', // CPMM config index 0, used by settle_raydium
};

export const LAMPORTS = 1_000_000_000;

export function explorer(kind, value) {
  if (!value) return null;
  const base = `https://solscan.io/${kind}/${value}`;
  if (config.cluster === 'mainnet-beta') return base;
  if (config.cluster === 'devnet' || config.cluster === 'testnet') return `${base}?cluster=${config.cluster}`;
  return `${base}?cluster=custom&customUrl=${encodeURIComponent(config.rpcUrls[0])}`;
}
export const acct = (a) => (a ? { address: String(a), explorer: explorer('account', String(a)) } : null);
export const txLink = (s) => (s ? { signature: s, explorer: explorer('tx', s) } : null);
