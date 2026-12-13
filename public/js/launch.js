// Launch flow: coin details, image and links, optional first buy, then one transaction.
import { esc, qty, tokens } from './format.js';
import { connect, address, signAndSend, postJson } from './wallet.js';
import { toast } from './common.js';

const form = document.getElementById('launch');
const steps = [...form.querySelectorAll('section[data-step]')];
const marks = [...form.querySelectorAll('.steps li')];
const next = form.querySelector('#next');
const back = form.querySelector('#back');
const err = form.querySelector('#err');
const review = form.querySelector('#review');
const IMAGE_SIZE = 400;
const BLOCKHASH_TTL_MS = 45000;

let step = 0;
let image = null; // data URL, resized
let uploaded = null; // { key, uri }
let built = null;

const field = (n) => form.elements[n].value.trim();
// the quote the coin launches against: SOL or a pair token
const quote = () => {
  const r = form.querySelector('input[name=quote]:checked');
  return r ? { mint: r.value, symbol: r.dataset.symbol, decimals: Number(r.dataset.decimals) } : { mint: 'SOL', symbol: 'SOL', decimals: 9 };
};
const solUnits = (v) => {
  const d = quote().decimals;
  const m = /^(\d*)(?:\.(\d*))?$/.exec(v);
  if (!m || (!m[1] && !m[2])) return null;
  const units = BigInt(m[1] || '0') * 10n ** BigInt(d) + BigInt(((m[2] || '') + '0'.repeat(d)).slice(0, d) || '0');
  return units > 0n ? units.toString() : null;
};
form.querySelectorAll('input[name=quote]').forEach((r) => r.addEventListener('change', () => {
  form.querySelector('#qunit').textContent = quote().symbol;
}));

function show(i) {
  step = i;
  steps.forEach((s, k) => s.classList.toggle('on', k === i));
  marks.forEach((m, k) => { m.classList.toggle('on', k === i); m.classList.toggle('done', k < i); });
  back.hidden = i === 0;
  next.textContent = i === steps.length - 1 ? 'Launch coin' : 'Continue';
  err.textContent = '';
}

// Square crop to 400px JPEG so the image always fits the free permanent upload.
function resize(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = IMAGE_SIZE; c.height = IMAGE_SIZE;
      const side = Math.min(img.width, img.height);
      c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, IMAGE_SIZE, IMAGE_SIZE);
      URL.revokeObjectURL(img.src);
      let q = 0.86, url = c.toDataURL('image/jpeg', q);
      while (url.length * 0.75 > 90_000 && q > 0.4) { q -= 0.08; url = c.toDataURL('image/jpeg', q); }
      resolve(url);
    };
    img.onerror = () => reject(new Error('That image could not be read'));
    img.src = URL.createObjectURL(file);
  });
}

form.elements.image.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    image = await resize(file);
    form.querySelector('#preview').src = image;
    form.querySelector('#drop').classList.add('has');
  } catch (x) { err.textContent = x.message; }
});

function validate(i) {
  if (i === 0) {
    if (!field('name')) return 'Add a name';
    if (!/^[A-Za-z0-9]{1,10}$/.test(field('symbol'))) return 'Ticker is up to 10 letters or digits';
  }
  if (i === 1) {
    if (!image) return 'Add an image';
    for (const k of ['website', 'twitter', 'telegram']) if (field(k) && !/^https:\/\/\S+$/.test(field(k))) return 'Links start with https://';
  }
  if (i === 2 && field('solIn') && !solUnits(field('solIn'))) return 'Enter a valid amount';
  return '';
}

async function build() {
  const meta = {
    name: field('name'), symbol: field('symbol').toUpperCase(), description: field('description'),
    website: field('website'), twitter: field('twitter'), telegram: field('telegram'), image,
  };
  const key = JSON.stringify(meta);
  if (uploaded?.key !== key) uploaded = { key, ...(await postJson('/api/upload/metadata', meta)) };
  const solIn = solUnits(field('solIn'));
  const q = quote();
  built = await postJson('/api/tx/create', { wallet: address(), name: meta.name, symbol: meta.symbol, uri: uploaded.uri, ...(q.mint !== 'SOL' ? { quoteMint: q.mint } : {}), ...(solIn ? { solIn } : {}) });
  built.at = Date.now();
  return { meta, solIn };
}

// Final step: the only place the trade fee for the first buy is shown.
function paintReview({ meta, solIn }) {
  const q = quote();
  const rows = [['Name', meta.name], ['Ticker', `$${meta.symbol}`]];
  if (q.mint !== 'SOL') rows.push(['Pair', `${meta.symbol} / ${q.symbol}`]);
  if (solIn) rows.push(['First buy', qty(solIn, q)], ['You receive', `${tokens(built.quoteTokensOut)} ${meta.symbol}`], ['Trade fee', qty(built.feeLamports, q)]);
  review.innerHTML = `<img src="${esc(image)}" alt=""><div>${rows.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>`;
}

async function waitForCoin(mint) {
  for (let i = 0; i < 30; i++) {
    const res = await fetch(`/api/coins/${mint}`).catch(() => null);
    if (res?.ok) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

back.addEventListener('click', () => show(Math.max(0, step - 1)));
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const problem = validate(step);
  if (problem) { err.textContent = problem; return; }
  next.disabled = true;
  try {
    if (step < 2) { show(step + 1); return; }
    if (!address() && !(await connect())) return;
    if (step === 2) {
      next.textContent = 'Preparing';
      paintReview(await build());
      show(3);
      return;
    }
    if (Date.now() - built.at > BLOCKHASH_TTL_MS) await build();
    next.textContent = 'Approve in your wallet';
    const sent = await signAndSend(built);
    toast(`$${field('symbol').toUpperCase()} is live`, sent.signatureLink);
    next.textContent = 'Opening terminal';
    await waitForCoin(built.mint);
    location.href = `/app/${built.mint}`;
  } catch (x) {
    show(step);
    err.textContent = x.message || 'Something went wrong';
  } finally {
    next.disabled = false;
  }
});

show(0);
