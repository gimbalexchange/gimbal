// The platform token: TOKEN_CA, or the token launched from the launch page once its CA is on the site.
// Address, Solscan link, buy link, its on-chain symbol and what its engine has done.
import { PublicKey } from '@solana/web3.js';
import { config, acct } from './config.js';
import { withRpc } from './rpc.js';
import { metadataPda } from './program.js';

const REFRESH_MS = 10 * 60 * 1000;
let cache = null;
let platform = null;

export function setPlatform(p) { platform = p; }
export const getPlatform = () => platform;
let launchPage = null;
export function setLaunchPage(l) { launchPage = l; }

function readBorshString(buf, off) {
  const len = buf.readUInt32LE(off);
  return [buf.subarray(off + 4, off + 4 + len).toString('utf8').replace(/\0/g, '').trim(), off + 4 + len];
}

async function readSymbol(mint) {
  const info = await withRpc((c) => c.getAccountInfo(metadataPda(new PublicKey(mint))), { label: 'tokenMetadata' });
  if (!info) return '';
  const [, afterName] = readBorshString(info.data, 1 + 32 + 32);
  const [symbol] = readBorshString(info.data, afterName);
  return /^[A-Za-z0-9]{1,10}$/.test(symbol) ? symbol.toUpperCase() : '';
}

// Returns null while there is no token. The symbol is '' until it has been read on chain.
export async function platformToken() {
  const live = platform ? await platform.siteToken().catch(() => null) : null;
  const fromPage = launchPage ? await launchPage.activeCa().catch(() => null) : null;
  const ca = config.tokenCa || fromPage || live?.ca;
  if (!ca) return null;
  if (!cache || cache.ca !== ca || Date.now() - cache.at > REFRESH_MS) {
    const symbol = await readSymbol(ca).catch(() => cache?.symbol || '');
    cache = { ca, symbol, at: Date.now() };
  }
  const token = {
    ca,
    link: acct(ca).explorer,
    symbol: cache.symbol,
    buyUrl: `https://raydium.io/launchpad/token/?mint=${ca}`,
  };
  if (live && live.ca === ca) token.engine = live.engine;
  return token;
}
