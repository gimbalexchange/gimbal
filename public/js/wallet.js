// Wallet Standard connection (Phantom, Solflare, Backpack and any other compliant wallet)
// without an adapter framework. Transactions arrive unsigned from the API, the wallet
// signs them, and they are relayed and confirmed through /api/tx/send.
import { esc } from './format.js';

const STORAGE_KEY = 'gimbal.wallet';
const INSTALL = [
  ['Phantom', 'https://phantom.com/'],
  ['Solflare', 'https://solflare.com/'],
  ['Backpack', 'https://backpack.app/'],
];

const cluster = document.body.dataset.cluster || 'mainnet-beta';
const CHAIN = { 'mainnet-beta': 'solana:mainnet', devnet: 'solana:devnet', testnet: 'solana:testnet' }[cluster] || 'solana:localnet';

const wallets = new Set();
const listeners = new Set();
let current = null; // { wallet, account }
let restoring = false;

const isSolanaWallet = (w) => w?.features?.['standard:connect']
  && (w.features['solana:signTransaction'] || w.features['solana:signAndSendTransaction'])
  && (w.chains || []).some((c) => c.startsWith('solana:'));

const registry = {
  register(...ws) {
    for (const w of ws) if (isSolanaWallet(w)) wallets.add(w);
    restore();
    return () => ws.forEach((w) => wallets.delete(w));
  },
};

const emit = () => listeners.forEach((fn) => fn(address()));

export const address = () => current?.account.address || null;
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

async function use(w, silent = false) {
  const res = await w.features['standard:connect'].connect(silent ? { silent: true } : undefined);
  const account = (res?.accounts || w.accounts || [])[0];
  if (!account) return false;
  current = { wallet: w, account };
  localStorage.setItem(STORAGE_KEY, w.name);
  w.features['standard:events']?.on('change', ({ accounts }) => {
    if (!accounts) return;
    current = accounts[0] ? { wallet: w, account: accounts[0] } : null;
    emit();
  });
  emit();
  return true;
}

async function restore() {
  if (current || restoring) return;
  const name = localStorage.getItem(STORAGE_KEY);
  const w = name && [...wallets].find((x) => x.name === name);
  if (!w) return;
  restoring = true;
  try { await use(w, true); } catch { /* the wallet asks again on the next connect */ }
  restoring = false;
}

function picker() {
  return new Promise((resolve) => {
    const list = [...wallets];
    const el = document.createElement('div');
    el.className = 'picker';
    el.innerHTML = `<div role="dialog" aria-label="Connect a wallet"><b>Connect a wallet</b>${list.length
      ? list.map((w, i) => `<button type="button" class="w" data-i="${i}"><img src="${esc(w.icon)}" alt="">${esc(w.name)}</button>`).join('')
      : `<p>Install a Solana wallet to continue: ${INSTALL.map(([n, u]) => `<a href="${u}" target="_blank" rel="noopener">${n}</a>`).join(', ')}.</p>`}</div>`;
    const close = (v) => { el.remove(); resolve(v); };
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button.w');
      if (b) close(list[Number(b.dataset.i)]);
      else if (e.target === el) close(null);
    });
    document.body.append(el);
  });
}

export async function connect() {
  if (current) return address();
  const list = [...wallets];
  const w = list.length === 1 ? list[0] : await picker();
  if (!w) return null;
  await use(w);
  return address();
}

export async function disconnect() {
  const w = current?.wallet;
  current = null;
  localStorage.removeItem(STORAGE_KEY);
  emit();
  await w?.features['standard:disconnect']?.disconnect().catch(() => {});
}

const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (b) => btoa(String.fromCharCode(...b));

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b) break; s = `1${s}`; }
  return s;
}

export async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'Request failed');
  return json;
}

// Signs a transaction built by /api/tx/* and returns { signature, signatureLink }.
export async function signAndSend(built) {
  if (!current) throw new Error('Connect a wallet first');
  const { wallet: w, account } = current;
  const transaction = fromB64(built.transaction);
  // the wallet sends it itself when it can, so it simulates and guards the transaction the way it expects
  const sender = w.features['solana:signAndSendTransaction'];
  if (!sender) {
    const [out] = await w.features['solana:signTransaction'].signTransaction({ account, transaction, chain: CHAIN });
    return postJson('/api/tx/send', { transaction: toB64(out.signedTransaction), blockhash: built.blockhash, lastValidBlockHeight: built.lastValidBlockHeight });
  }
  const [out] = await sender.signAndSendTransaction({ account, transaction, chain: CHAIN });
  const signature = base58(out.signature);
  const suffix = cluster === 'mainnet-beta' ? '' : `?cluster=${cluster}`;
  return { signature, signatureLink: `https://solscan.io/tx/${signature}${suffix}` };
}

// Wallets announce themselves to the app and the app announces itself to wallets.
addEventListener('wallet-standard:register-wallet', (e) => e.detail(registry));
dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: registry }));
