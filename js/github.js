// github.js - transport; the only code that knows GitHub's API (S5_spec, assumptions A1, A2, A8). API:
//   createGitHub({owner, repo, token, fetch?, base='https://api.github.com'}) -> gh
//     gh.putNew(path, bytes, message, {keepalive?}) -> {status:'created'|'exists'|'conflict'|'auth'|'retry'|'error', sha?, http}
//         never throws for HTTP or network failures (network -> 'retry', http 0; plus net:'blocked' when the browser
//         says it is online but the fetch was refused: CORS, captive portal, content blocker)
//     gh.netState() -> null (no request yet) | 'ok' | 'offline' | 'blocked'   of the last request
//     gh.getHead(etag) -> {status:'not_modified'} | {status:'ok', etag, json}        down/HEAD.json
//     gh.getRaw(path) -> Uint8Array;   gh.getJson(path) -> parsed JSON
//     gh.listTree(prefix) -> string[]  file paths under prefix (git trees API, recursive)
//     gh.getFileSha(path) -> string | null (absent)
//     All getters throw GitHubError.
//   class GitHubError extends Error { kind: 'auth'|'not_found'|'retry'|'error', http, net?: 'offline'|'blocked' }
// The token goes into the Authorization header only: never into a URL, a log line or an error message.
import { b64encode, b64decode } from './crypt.js';

export class GitHubError extends Error {
  constructor(kind, http, what) {
    super(`GitHub ${kind}${http ? ' (HTTP ' + http + ')' : ''}: ${what}`);
    this.name = 'GitHubError'; this.kind = kind; this.http = http;
  }
}

const encPath = (p) => String(p).split('/').map(encodeURIComponent).join('/');
const KEEPALIVE_MAX = 60000; // browsers refuse keepalive bodies over 64 KiB

// A refused fetch is a bare TypeError whatever the cause; only navigator.onLine tells the two apart.
const netOf = (e) => (e instanceof TypeError && globalThis.navigator && globalThis.navigator.onLine === true
  ? 'blocked' : 'offline');

function kindOf(res) {
  const s = res.status;
  if (s === 401) return 'auth';
  if (s === 403 || s === 429) { // 403 is also GitHub's rate-limit answer
    if (s === 429 || res.headers.get('retry-after') || res.headers.get('x-ratelimit-remaining') === '0') return 'retry';
    return 'auth';
  }
  if (s === 404) return 'not_found';
  if (s >= 500) return 'retry';
  return 'error';
}

export function createGitHub({ owner, repo, token, fetch: fetchFn, base = 'https://api.github.com' }) {
  const f = fetchFn || ((u, o) => globalThis.fetch(u, o));
  const root = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const headers = (accept, extra) => ({
    Authorization: `Bearer ${token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', ...extra,
  });
  const JSON_ACCEPT = 'application/vnd.github+json';

  let net = null;
  async function send(url, opts) {
    try {
      const res = await f(url, opts);
      net = 'ok';
      return res;
    } catch (e) {
      net = netOf(e);
      throw e;
    }
  }

  async function get(url, what, accept = JSON_ACCEPT, extra) {
    let res;
    try {
      res = await send(url, { method: 'GET', headers: headers(accept, extra), cache: 'no-store' });
    } catch (_) {
      const err = new GitHubError('retry', 0, `${what}: ${net === 'blocked' ? 'request blocked' : 'network error'}`);
      err.net = net;
      throw err;
    }
    return res;
  }
  async function need(res, what) {
    if (res.status !== 200) throw new GitHubError(kindOf(res), res.status, what);
    return res;
  }
  async function body(res, how, what) {
    try { return await res[how](); } catch (_) { throw new GitHubError('retry', res.status, `${what}: bad response body`); }
  }

  async function putNew(path, bytes, message, { keepalive = false } = {}) {
    const payload = JSON.stringify({ message, content: b64encode(bytes) });
    let res;
    try {
      res = await send(`${root}/contents/${encPath(path)}`, {
        method: 'PUT', headers: headers(JSON_ACCEPT, { 'Content-Type': 'application/json' }), body: payload,
        ...(keepalive && payload.length <= KEEPALIVE_MAX ? { keepalive: true } : {}),
      });
    } catch (_) {
      return { status: 'retry', http: 0, ...(net === 'blocked' ? { net } : {}) };
    }
    const http = res.status;
    if (http === 201 || http === 200) {
      let sha;
      try { sha = (await res.json()).content.sha; } catch (_) { /* the write landed either way */ }
      return { status: 'created', sha, http };
    }
    if (http === 422) return { status: 'exists', http };
    if (http === 409) return { status: 'conflict', http };
    const k = kindOf(res);
    return { status: k === 'auth' || k === 'retry' ? k : 'error', http };
  }

  async function getHead(etag) {
    const what = 'down/HEAD.json';
    const res = await get(`${root}/contents/down/HEAD.json`, what, JSON_ACCEPT, etag ? { 'If-None-Match': etag } : undefined);
    if (res.status === 304) return { status: 'not_modified' };
    await need(res, what);
    const doc = await body(res, 'json', what);
    let json;
    try { json = JSON.parse(new TextDecoder().decode(b64decode(doc.content))); } catch (_) {
      throw new GitHubError('error', 200, `${what}: not valid JSON`);
    }
    return { status: 'ok', etag: res.headers.get('etag'), json };
  }

  async function getRaw(path) {
    const res = await need(await get(`${root}/contents/${encPath(path)}`, path, 'application/vnd.github.raw'), path);
    return new Uint8Array(await body(res, 'arrayBuffer', path));
  }

  async function getJson(path) {
    const bytes = await getRaw(path);
    try { return JSON.parse(new TextDecoder().decode(bytes)); } catch (_) {
      throw new GitHubError('error', 200, `${path}: not valid JSON`);
    }
  }

  async function listTree(prefix) {
    const what = 'tree listing';
    const res = await get(`${root}/git/trees/HEAD?recursive=1`, what);
    if (res.status === 409) return []; // empty repository
    await need(res, what);
    const doc = await body(res, 'json', what);
    // Planner check: a truncated listing (> 100k entries) fails loudly rather than restoring part of the log.
    if (doc.truncated) throw new GitHubError('error', 200, 'tree listing truncated');
    return doc.tree.filter((e) => e.type === 'blob' && e.path.startsWith(prefix)).map((e) => e.path);
  }

  async function getFileSha(path) {
    const res = await get(`${root}/contents/${encPath(path)}`, path);
    if (res.status === 404) return null;
    await need(res, path);
    return (await body(res, 'json', path)).sha || null;
  }

  return { putNew, getHead, getRaw, getJson, listTree, getFileSha, netState: () => net };
}
