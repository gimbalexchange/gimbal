// Permanent hosting for coin images and metadata on Arweave through ArDrive Turbo.
// Small files are free and need no account. Each upload is an ANS-104 data item
// signed with a one time ed25519 key, so no wallet is linked to the upload.
import crypto from 'node:crypto';

export const MAX_UPLOAD_BYTES = 100_000;
const UPLOAD_URL = 'https://upload.ardrive.io/v1/tx';
const GATEWAY = 'https://turbo-gateway.com/';

const sha384 = (b) => crypto.createHash('sha384').update(b).digest();

function deepHash(x) {
  if (Array.isArray(x)) {
    let acc = sha384(Buffer.from(`list${x.length}`));
    for (const c of x) acc = sha384(Buffer.concat([acc, deepHash(c)]));
    return acc;
  }
  return sha384(Buffer.concat([sha384(Buffer.from(`blob${x.length}`)), sha384(x)]));
}

function zigzag(n) {
  let v = BigInt(n) << 1n;
  const out = [];
  while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
}

function avroTags(tags) {
  if (!tags.length) return Buffer.alloc(0);
  const parts = [zigzag(tags.length)];
  for (const t of tags) {
    const n = Buffer.from(t.name);
    const v = Buffer.from(t.value);
    parts.push(zigzag(n.length), n, zigzag(v.length), v);
  }
  parts.push(zigzag(0));
  return Buffer.concat(parts);
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

export function dataItem(data, contentType) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const owner = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const tagBytes = avroTags([{ name: 'Content-Type', value: contentType }]);
  const msg = deepHash([Buffer.from('dataitem'), Buffer.from('1'), Buffer.from('2'), owner, Buffer.alloc(0), Buffer.alloc(0), tagBytes, data]);
  const sig = crypto.sign(null, msg, privateKey);
  const raw = Buffer.concat([Buffer.from([2, 0]), sig, owner, Buffer.from([0]), Buffer.from([0]), u64le(1), u64le(tagBytes.length), tagBytes, data]);
  return { raw, id: crypto.createHash('sha256').update(sig).digest('base64url') };
}

const ENDPOINTS = [UPLOAD_URL, 'https://turbo.ardrive.io/v1/tx'];

export async function upload(data, contentType) {
  if (data.length > MAX_UPLOAD_BYTES) throw Object.assign(new Error('file too large'), { status: 413 });
  let last = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const item = dataItem(data, contentType);
    const url = ENDPOINTS[attempt % ENDPOINTS.length];
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: item.raw, signal: AbortSignal.timeout(20_000) });
      if (res.ok) return GATEWAY + item.id;
      last = `${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`;
    } catch (e) { last = e.message; }
    console.warn(`[upload] ${url} attempt ${attempt + 1} failed: ${last}`);
    await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  throw Object.assign(new Error('upload failed, try again'), { status: 502 });
}
