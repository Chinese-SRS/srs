// outbox.js - strictly serial uploader over the `outbox` store (S5_spec, design 13.1). API:
//   createOutbox(store) ->
//     enqueue({path, body: Uint8Array, kind, row_ids[], message?, created}) -> Promise   entry + `queued_in` mark, atomic
//     drain(gh, {now?, sleep?, rand?, retries=5, keepalive=false}) -> Promise<{sent, remaining, stopped}>
//         Each retry re-reads the outbox first and drops an entry that is no longer there.
//         stopped: null | 'auth' | 'retry' | 'error'. Oldest first. A second drain() while one runs for the same store
//         returns the running promise, so two PUTs are never in flight.
//         stopped 'error' also returns `http` and sets meta sync_error = drainErrorText(http); a later successful PUT
//         clears that message.
//   drainErrorText(http) -> string      drainIdle(store) -> Promise, resolved when no drain is running
//     flushOnHide(gh) -> Promise<result|null>   one attempt each, keepalive; does nothing if a drain is running (A6)
// Planner check: "backoff 1,2,4,8,16 s, up to 5 tries" is read as 5 RETRIES (6 PUTs) so all five delays are used.
// Planner check: an 'exists' path whose blob differs stays in the outbox with last_err and the drain goes on to the
// next entry; any other non-retryable answer (e.g. 404 repo) stops the drain, since every entry would hit it.
import { gitBlobSha1 } from './crypt.js';

const running = new WeakMap(); // store -> the drain in progress
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function backoffMs(n, rand = Math.random) {
  return Math.min(60000, 1000 * 2 ** n) * (0.75 + rand() * 0.5);
}

const DRAIN_ERROR = 'Sync failed: GitHub said ';
export function drainErrorText(http) {
  return `${DRAIN_ERROR}${http}${http === 404 ? ' (the token may not have access to this repo)' : ''}.`;
}

export function drainIdle(store) {
  return Promise.resolve(running.get(store)).then(() => {}, () => {});
}

export function createOutbox(store) {
  const enqueue = (entry) => store.commitOutbox({ tries: 0, last_err: null, ...entry });

  // one attempt: {done} | {retry, why} | {stop, why} | {skip, why}
  async function attempt(gh, e, keepalive) {
    const r = await gh.putNew(e.path, e.body, e.message || 'up', { keepalive });
    if (r.status === 'created') return { done: true };
    if (r.status === 'auth') return { stop: 'auth', why: 'auth' };
    if (r.status === 'conflict' || r.status === 'retry') return { retry: true, why: `${r.status} ${r.http}` };
    if (r.status === 'exists') {
      try {
        const sha = await gh.getFileSha(e.path);
        if (sha && sha === (await gitBlobSha1(e.body))) return { done: true };
      } catch (err) {
        if (err.kind === 'auth') return { stop: 'auth', why: 'auth' };
        return { retry: true, why: 'could not verify existing file' };
      }
      return { skip: true, why: 'path exists with different content' };
    }
    return { stop: 'error', why: `error ${r.http}`, http: r.http };
  }

  async function run(gh, { sleep = realSleep, rand = Math.random, retries = 5, keepalive = false }) {
    let sent = 0;
    let stopped = null;
    let http;
    const skipped = new Set();
    while (!stopped) {
      // re-read each round: entries queued while draining are picked up
      const next = (await store.allOutbox())
        .filter((e) => !skipped.has(e.path))
        .sort((a, b) => a.created - b.created || (a.path < b.path ? -1 : 1))[0];
      if (!next) break;
      for (let n = 0; ; n++) {
        // a purge may have removed the entry while this drain backed off: never send it again
        if (n && !(await store.allOutbox()).some((e) => e.path === next.path)) break;
        const r = await attempt(gh, next, keepalive);
        if (r.done) {
          await store.completeOutbox(next.path, next.row_ids || []);
          if (await store.getMeta('sync_paused')) await store.setMeta('sync_paused', null);
          if (String(await store.getMeta('sync_error')).startsWith(DRAIN_ERROR)) await store.setMeta('sync_error', null);
          sent++;
          break;
        }
        next.tries = (next.tries || 0) + 1;
        next.last_err = r.why;
        await store.updateOutbox(next); // never re-create an entry a purge removed
        if (r.skip) { skipped.add(next.path); break; }
        if (r.stop) {
          stopped = r.stop;
          if (r.stop === 'auth') await store.setMeta('sync_paused', 'auth');
          if (r.stop === 'error') { http = r.http; await store.setMeta('sync_error', drainErrorText(http)); }
          break;
        }
        if (n >= retries) { stopped = 'retry'; break; }
        await sleep(backoffMs(n, rand));
      }
    }
    const res = { sent, remaining: (await store.allOutbox()).length, stopped };
    return stopped === 'error' ? { ...res, http } : res;
  }

  function drain(gh, opts = {}) {
    let p = running.get(store);
    if (p) return p;
    p = run(gh, opts).finally(() => running.delete(store));
    running.set(store, p);
    return p;
  }

  function flushOnHide(gh) {
    if (running.has(store)) return Promise.resolve(null);
    return drain(gh, { retries: 0, keepalive: true });
  }

  return { enqueue, drain, flushOnHide };
}
