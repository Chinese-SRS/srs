// crypt.js - envelope v1 + key derivation (S5_spec "Wire formats"). Used by the phone AND, under Node, by the laptop
// bridge (crypt_cli.mjs). WebCrypto only; no DOM. API:
//   ITERATIONS = 600000
//   defaultIterations() -> ITERATIONS, or 1000 under Node with env SRS_TEST_KDF=1 (tests only)
//   deriveKey(passphrase, saltBytes, iterations, {extractable=false}) -> Promise<CryptoKey>   PBKDF2-SHA256 -> AES-GCM 256
//   encryptBytes(key, bytes, flag=0) -> Promise<Uint8Array>   "SRS1" + flag + IV(12) + ciphertext+tag; AAD = 5 header bytes
//   decryptBytes(key, env) -> Promise<{flag, bytes}>          bytes are the plaintext as stored (still gzipped if flag 1)
//   encryptJson(key, obj) -> Promise<Uint8Array>              flag 1 (gzip), or flag 2 when CompressionStream is missing
//   decryptJson(key, env) -> Promise<any>                     flags 1 and 2 (a flag 0 envelope is rejected)
//   makeCryptoJson(passphrase, {iterations=ITERATIONS, salt?: Uint8Array|b64}) -> Promise<{cryptoJson, key}>
//   unlock(passphrase, cryptoJson, {allowWeakKdf=false}) -> Promise<CryptoKey>   throws BadPassphrase when the key
//     check fails, WeakKey below MIN_ITERATIONS rounds (allowWeakKdf: tests only, never the app)
//   class BadPassphrase, WeakKey, OldSystem extends Error
//   gzip(bytes) / gunzip(bytes) -> Promise<Uint8Array>
//   sha256hex(bytes) / gitBlobSha1(bytes) -> Promise<hex>     git sha = sha1("blob <len>\0" + bytes)
//   b64encode(bytes) -> string; b64decode(string) -> Uint8Array
// Error messages never contain the passphrase, key material or plaintext.
export const ITERATIONS = 600000;
export const MIN_ITERATIONS = 100000;

// The only place this side reads SRS_TEST_KDF. A browser has no `process`, so the phone always gets ITERATIONS.
// Only for a NEW crypto.json: unlocking uses the count stored in crypto.json.
export function defaultIterations() {
  return globalThis.process?.env?.SRS_TEST_KDF === '1' ? 1000 : ITERATIONS;
}

const MAGIC = [0x53, 0x52, 0x53, 0x31]; // "SRS1"
const HEADER = 5;
const IV_LEN = 12;
const TAG_LEN = 16;
const CHECK_TEXT = 'srs-key-check-v1';

export class BadPassphrase extends Error {
  constructor(message = 'wrong passphrase') { super(message); this.name = 'BadPassphrase'; }
}

export class WeakKey extends Error {
  constructor() { super('this sync key is too weak; re-run init-crypto'); this.name = 'WeakKey'; }
}

export class OldSystem extends Error {
  constructor() { super('This iOS is too old to read the data (needs iOS 16.4+)'); this.name = 'OldSystem'; }
}

const subtle = () => globalThis.crypto.subtle;
const toBytes = (b) => (b instanceof Uint8Array ? b
  : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b));
const hex = (buf) => Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');

export function b64encode(bytes) {
  const b = toBytes(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function b64decode(str) {
  const s = atob(String(str).replace(/\s+/g, '')); // GitHub wraps base64 in newlines
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function sha256hex(bytes) { return hex(await subtle().digest('SHA-256', toBytes(bytes))); }

export async function gitBlobSha1(bytes) {
  const b = toBytes(bytes);
  const head = new TextEncoder().encode(`blob ${b.length}\0`);
  const all = new Uint8Array(head.length + b.length);
  all.set(head); all.set(b, head.length);
  return hex(await subtle().digest('SHA-1', all));
}

async function pipe(bytes, stream) {
  const res = new Response(new Blob([toBytes(bytes)]).stream().pipeThrough(stream));
  return new Uint8Array(await res.arrayBuffer());
}
export function gzip(bytes) { return pipe(bytes, new CompressionStream('gzip')); }
export async function gunzip(bytes) {
  if (typeof globalThis.DecompressionStream !== 'function') throw new OldSystem();
  return pipe(bytes, new DecompressionStream('gzip'));
}

export async function deriveKey(passphrase, saltBytes, iterations, { extractable = false } = {}) {
  if (!Number.isInteger(iterations) || iterations < 1) throw new RangeError('deriveKey: bad iteration count');
  const base = await subtle().importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toBytes(saltBytes), iterations },
    base, { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt'],
  );
}

export async function encryptBytes(key, bytes, flag = 0) {
  if (flag !== 0 && flag !== 1 && flag !== 2) throw new RangeError('encryptBytes: bad flag');
  const header = Uint8Array.from([...MAGIC, flag]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_LEN));
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: header }, key, toBytes(bytes)));
  const out = new Uint8Array(HEADER + IV_LEN + ct.length);
  out.set(header); out.set(iv, HEADER); out.set(ct, HEADER + IV_LEN);
  return out;
}

export async function decryptBytes(key, env) {
  const e = toBytes(env);
  if (e.length < HEADER + IV_LEN + TAG_LEN || MAGIC.some((v, i) => e[i] !== v)) throw new Error('not an SRS1 envelope');
  const flag = e[4];
  if (flag > 2) throw new Error('unknown envelope flag');
  let plain;
  try {
    plain = await subtle().decrypt(
      { name: 'AES-GCM', iv: e.slice(HEADER, HEADER + IV_LEN), additionalData: e.slice(0, HEADER) },
      key, e.slice(HEADER + IV_LEN),
    );
  } catch (_) {
    throw new Error('decrypt failed (wrong key or damaged file)');
  }
  return { flag, bytes: new Uint8Array(plain) };
}

export async function encryptJson(key, obj) {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  if (typeof globalThis.CompressionStream === 'function') return encryptBytes(key, await gzip(raw), 1);
  return encryptBytes(key, raw, 2);
}

export async function decryptJson(key, env) {
  const { flag, bytes } = await decryptBytes(key, env);
  if (flag === 0) throw new Error('envelope holds raw bytes, not JSON');
  const raw = flag === 1 ? await gunzip(bytes) : bytes;
  return JSON.parse(new TextDecoder().decode(raw));
}

export async function makeCryptoJson(passphrase, { iterations = defaultIterations(), salt } = {}) {
  const s = salt === undefined || salt === null ? globalThis.crypto.getRandomValues(new Uint8Array(16))
    : typeof salt === 'string' ? b64decode(salt) : toBytes(salt);
  const key = await deriveKey(passphrase, s, iterations);
  const check = await encryptBytes(key, new TextEncoder().encode(CHECK_TEXT), 0);
  const cryptoJson = { v: 1, kdf: 'PBKDF2-SHA256', iterations, salt: b64encode(s), check: b64encode(check) };
  return { cryptoJson, key };
}

export async function unlock(passphrase, cryptoJson, { allowWeakKdf = false } = {}) {
  if (!cryptoJson || cryptoJson.v !== 1 || cryptoJson.kdf !== 'PBKDF2-SHA256') throw new Error('unsupported crypto.json');
  if (!allowWeakKdf && !(cryptoJson.iterations >= MIN_ITERATIONS)) throw new WeakKey();
  const key = await deriveKey(passphrase, b64decode(cryptoJson.salt), cryptoJson.iterations);
  let text = null;
  try {
    text = new TextDecoder().decode((await decryptBytes(key, b64decode(cryptoJson.check))).bytes);
  } catch (_) { /* fall through to BadPassphrase */ }
  if (text !== CHECK_TEXT) throw new BadPassphrase();
  return key;
}
