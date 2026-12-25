// sched.js - FSRS-6 wrapper over globalThis.FSRS (vendored ts-fsrs 5.3.2). API:
//   RETENTION                                      {default:.90, sound:.93, false_friend:.92, high_freq:.87}
//   LEARNING_STEPS, RELEARNING_STEPS, MAX_INTERVAL constants
//   initSched({params?, fuzz?=true}) -> Promise<{[class]: sched_cfg}>   async once; after this all calls are sync
//   isSchedReady() -> boolean
//   schedCfg(cls) -> string                        12-char sched_cfg of a retention class (needs init)
//   retentionClass(card, item, ctx?) -> {name, retention}
//   toLib(state) -> ts-fsrs Card;  fromLib(card) -> canonical state
//   newState(due) -> canonical New state
//   rate(state, rating 1..4, now, cls) -> {post, cfg, retention}   (fuzz is seeded from `now`: pass the SAME now as preview)
//   preview(state, now, cls) -> {1..4: {post, label}}
//   intervalLabel(ms) -> '1m'|'10m'|'1.5h'|'3h'|'12h'|'3d'|'1.2mo'|'1.1y'   (unit picked from the rounded value; see fn)
//   retrievability(state, now) -> number in [0,1]  (New -> 0)
// Canonical state: {st, step, s, d, due, last, reps, lapses}; times are epoch ms.
import { canonicalJson, sha1hex } from './util.js';

export const RETENTION = { default: 0.90, sound: 0.93, false_friend: 0.92, high_freq: 0.87 };
export const LEARNING_STEPS = ['1m', '10m'];
export const RELEARNING_STEPS = ['10m'];
export const MAX_INTERVAL = 36500;

const conf = { params: null, fuzz: true, cfgs: null };
const cache = new Map();

function lib() {
  const F = globalThis.FSRS;
  if (!F) throw new Error('sched: globalThis.FSRS is not loaded');
  return F;
}

export function isSchedReady() { return conf.cfgs !== null; }

export async function initSched({ params, fuzz = true } = {}) {
  const F = lib();
  conf.params = Array.from(params && params.length ? params : F.default_w);
  conf.fuzz = !!fuzz;
  cache.clear();
  rMemo = new WeakMap();
  const cfgs = {};
  for (const [name, retention] of Object.entries(RETENTION)) {
    const full = await sha1hex(canonicalJson({
      model: 'FSRS-6', params: conf.params, retention, max_interval: MAX_INTERVAL,
      steps: LEARNING_STEPS, relearn_steps: RELEARNING_STEPS, fuzz: conf.fuzz,
    }));
    cfgs[name] = full.slice(0, 12);
  }
  conf.cfgs = cfgs;
  return { ...cfgs };
}

export function schedCfg(cls) {
  if (!conf.cfgs) throw new Error('sched: call initSched() first');
  const name = typeof cls === 'string' ? cls : cls.name;
  const c = conf.cfgs[name];
  if (!c) throw new Error('sched: unknown retention class ' + name);
  return c;
}

function scheduler(cls) {
  const F = lib();
  const name = cls && cls.name ? cls.name : 'default';
  const retention = cls && cls.retention != null ? cls.retention : RETENTION[name];
  const key = `${name}|${conf.fuzz}`;
  let s = cache.get(key);
  if (!s) {
    s = F.fsrs(F.generatorParameters({
      request_retention: retention, maximum_interval: MAX_INTERVAL,
      w: conf.params ? [...conf.params] : [...F.default_w],
      enable_fuzz: conf.fuzz, enable_short_term: true,
      learning_steps: [...LEARNING_STEPS], relearning_steps: [...RELEARNING_STEPS],
    }));
    cache.set(key, s);
  }
  return s;
}

export function retentionClass(card, item, ctx = {}) {
  const hit = [];
  if (card.type === 'L2' || (card.type === 'L1' && ctx && ctx.toneConfusion30d)) hit.push('sound');
  if (item && (item.false_friend || (item.tags || []).includes('lex.false_friend'))) hit.push('false_friend');
  if (item && item.freq_rank != null && item.freq_rank <= 300 && (card.type === 'L3' || card.type === 'L4')) hit.push('high_freq');
  // Planner call (spec): several matches -> highest retention (most conservative).
  let name = 'default';
  if (hit.length) name = hit.reduce((a, b) => (RETENTION[b] > RETENTION[a] ? b : a));
  return { name, retention: RETENTION[name] };
}

export function newState(due) {
  return { st: 0, step: 0, s: 0, d: 0, due, last: null, reps: 0, lapses: 0 };
}

export function toLib(state) {
  const F = lib();
  if (state.st === 0) {
    const c = F.createEmptyCard(new Date(state.due));
    c.learning_steps = state.step || 0;
    c.reps = state.reps || 0;
    c.lapses = state.lapses || 0;
    return c;
  }
  const last = state.last == null ? undefined : new Date(state.last);
  return {
    due: new Date(state.due), stability: state.s, difficulty: state.d,
    elapsed_days: 0,
    scheduled_days: last ? Math.max(0, Math.round((state.due - state.last) / 86400000)) : 0,
    learning_steps: state.step, reps: state.reps, lapses: state.lapses,
    state: state.st, last_review: last,
  };
}

export function fromLib(c) {
  return {
    st: c.state, step: c.learning_steps || 0, s: c.stability, d: c.difficulty,
    due: new Date(c.due).getTime(),
    last: c.last_review ? new Date(c.last_review).getTime() : null,
    reps: c.reps, lapses: c.lapses,
  };
}

function checkRating(r) {
  if (!Number.isInteger(r) || r < 1 || r > 4) throw new RangeError('sched: rating must be 1..4, got ' + r);
}

export function rate(state, rating, now, cls) {
  checkRating(rating);
  const c = cls || { name: 'default', retention: RETENTION.default };
  const rec = scheduler(c).next(toLib(state), new Date(now), rating);
  return { post: fromLib(rec.card), cfg: schedCfg(c), retention: c.retention };
}

export function intervalLabel(ms) {
  // The unit is chosen from the value as it will be displayed after rounding (29.6 d shows as 30 -> "1.0mo").
  if (ms < 60000) return '1m';
  const min = ms / 60000;
  if (Math.round(min) < 60) return Math.round(min) + 'm';
  const h = ms / 3600000;
  if (Math.round(h) < 24) {
    // 1 decimal under 10 h ("1.5h"), integer from 10 h; a trailing ".0" is dropped ("3h")
    return h < 9.95 ? h.toFixed(1).replace(/\.0$/, '') + 'h' : Math.round(h) + 'h';
  }
  const d = ms / 86400000;
  if (Math.round(d) < 30) return Math.round(d) + 'd';
  if (d < 365) return (d / 30).toFixed(1) + 'mo';
  return (d / 365).toFixed(1) + 'y';
}

export function preview(state, now, cls) {
  const c = cls || { name: 'default', retention: RETENTION.default };
  const rec = scheduler(c).repeat(toLib(state), new Date(now));
  const out = {};
  for (const r of [1, 2, 3, 4]) {
    const post = fromLib(rec[r].card);
    out[r] = { post, label: intervalLabel(post.due - now) };
  }
  return out;
}

// Planner check (speed only): ts-fsrs counts whole elapsed days, so R of one state object changes once a day; the queue
// asks for every due card after every review
let rMemo = new WeakMap(); // state -> {t (days), s, r}

export function retrievability(state, now) {
  if (state.st === 0) return 0;
  const t = state.last == null ? null : Math.max(0, Math.floor((now - state.last) / 86400000));
  const hit = t === null ? undefined : rMemo.get(state);
  if (hit && hit.t === t && hit.s === state.s) return hit.r;
  const r = Math.min(1, Math.max(0, scheduler(null).get_retrievability(toLib(state), new Date(now), false)));
  if (t !== null) rMemo.set(state, { t, s: state.s, r });
  return r;
}
