import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { config } from './config.js';

// The owner's dev wallet from DEV_PRIVATE_KEY (base58 or a JSON byte array). When set it deploys
// the program, pays for every other wallet the app needs, and launches the token. Never logged.
let cached;
export function devKeypair() {
  if (cached !== undefined) return cached;
  const raw = (config.devPrivateKey || '').trim();
  if (!raw) return (cached = null);
  const bytes = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
  cached = bytes.length === 32 ? Keypair.fromSeed(bytes) : Keypair.fromSecretKey(bytes);
  return cached;
}
