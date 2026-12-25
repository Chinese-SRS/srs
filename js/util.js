// util.js - small pure helpers. API:
//   uuidv7(now: number, rand?: () => number) -> string   RFC 9562 v7 id; `now` epoch ms, `rand` returns [0,1)
//   defaultRand() -> number                               crypto-backed [0,1)
//   sha1hex(data: string|ArrayBuffer|Uint8Array) -> Promise<string>   WebCrypto SHA-1, lowercase hex
//   canonicalJson(value) -> string                        sorted keys, no whitespace, undefined dropped
//   median(arr: number[]) -> number|null                  null for empty input
//   clampInt(raw, min, max, dflt) -> integer              parseInt(raw); NaN -> dflt; then clamped to [min, max]
//   parseClock(raw, hostname) -> {offset, label|null}     dev clock '?clock=+36h|+3d|-2h|+30m'; ONLY honoured when
//                                                         hostname is 127.0.0.1 or localhost (never on Pages)

export function defaultRand() {
  const a = new Uint32Array(1);
  globalThis.crypto.getRandomValues(a);
  return a[0] / 4294967296;
}

export function uuidv7(now, rand = defaultRand) {
  const ms = Math.floor(now);
  if (!(ms >= 0) || ms > 0xffffffffffff) throw new RangeError('uuidv7: bad timestamp');
  const hex = (n) => Math.floor(rand() * n).toString(16);
  let h = ms.toString(16).padStart(12, '0');
  h += '7';
  for (let i = 0; i < 3; i++) h += hex(16);
  h += (8 + Math.floor(rand() * 4)).toString(16);
  for (let i = 0; i < 15; i++) h += hex(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export async function sha1hex(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data)
    : data instanceof ArrayBuffer ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const d = await globalThis.crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
}

export function median(arr) {
  if (!arr || arr.length === 0) return null;
  const a = Array.from(arr).sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

export function clampInt(raw, min, max, dflt) {
  const n = parseInt(raw, 10);
  const v = Number.isFinite(n) ? n : dflt;
  return Math.max(min, Math.min(max, v));
}

export const DEV_HOSTS = ['127.0.0.1', 'localhost'];

export function parseClock(raw, hostname) {
  const none = { offset: 0, label: null };
  if (!raw || !DEV_HOSTS.includes(hostname)) return none;
  const m = /^\s*([+-]?)\s*(\d+(?:\.\d+)?)\s*([mhd])\s*$/.exec(raw); // a "+" in a query string arrives as a space
  if (!m) return none;
  const unit = { m: 60000, h: 3600000, d: 86400000 }[m[3]];
  const sign = m[1] === '-' ? -1 : 1;
  return { offset: sign * Number(m[2]) * unit, label: (sign < 0 ? '-' : '+') + m[2] + m[3] };
}
