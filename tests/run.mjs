// Starts a local solana-test-validator with mainnet programs/accounts loaded
// from tests/fixtures (dumped from mainnet), deploys living_pool and runs the tests.
import { spawn, execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const fx = (f) => path.join(here, 'fixtures', f);
const ledger = path.join(root, 'test-ledger');

const MAINNET = 'https://api.mainnet-beta.solana.com';
const PROGRAMS = {
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: 'damm_v2.so',
  metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s: 'token_metadata.so',
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'raydium_cpmm.so',
};
const ACCOUNTS = [
  'AeLtDKgw3XnXbr3Kgfbcb7KiZULVCQ5mXaFDiG9n7EgW', // DAMM v2 static config (1% fee, OnlyB, full range)
  'D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2', // Raydium CPMM amm config index 0
  'DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8', // Raydium CPMM create pool fee receiver
];

// fetch fixtures if missing (dumped from mainnet)
for (const [id, f] of Object.entries(PROGRAMS)) {
  if (!existsSync(fx(f))) execSync(`solana program dump -u ${MAINNET} ${id} ${fx(f)}`, { stdio: 'inherit' });
}
for (const a of ACCOUNTS) {
  if (!existsSync(fx(`${a}.json`))) execSync(`solana account -u ${MAINNET} ${a} --output json -o ${fx(`${a}.json`)}`, { stdio: 'inherit' });
}

const programSo = path.join(root, 'target/deploy/living_pool.so');
const programKey = execSync(`solana-keygen pubkey ${path.join(root, 'artifacts/living_pool-keypair.json')}`).toString().trim();

rmSync(ledger, { recursive: true, force: true });
const args = ['--reset', '--quiet', '--ledger', ledger, '--rpc-port', '8899', '--bpf-program', programKey, programSo];
for (const [id, f] of Object.entries(PROGRAMS)) args.push('--bpf-program', id, fx(f));
for (const a of ACCOUNTS) args.push('--account', a, fx(`${a}.json`));
const validator = spawn('solana-test-validator', args, { stdio: 'ignore' });

async function waitRpc() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch('http://127.0.0.1:8899', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }) });
      const j = await r.json();
      if (j.result === 'ok') return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('validator did not start');
}

let code = 1;
try {
  await waitRpc();
  code = await new Promise((resolve) => {
    const t = spawn(process.execPath, ['--test', '--test-reporter=spec', path.join(here, process.argv[2] || 'living_pool.test.mjs')], {
      stdio: 'inherit',
      env: { ...process.env, PROGRAM_ID: programKey },
    });
    t.on('exit', (c) => resolve(c ?? 1));
  });
} finally {
  validator.kill('SIGTERM');
}
process.exit(code);
