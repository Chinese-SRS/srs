// budget.js - per-type times, single time-budget lane fill, backlog mode. API:
//   DEFAULT_SECONDS {L0,L1,probable,L2,L3,L4,R,W};  UNLOCK_SEC = 40;  MIN_SAMPLES = 50
//   DEFAULT_SETTINGS {new_per_day:10, budget_min:30, probable_per_day:15, zero_new_weekday:null, tone_colours:true, fuzz:true}
//   L0_CAP_MS = 120000, CARD_CAP_MS = 60000;  capMs(type, ms) -> ms capped for budget use (L0 120 s, all others 60 s)
//   spentTodaySec(rows, introEvents) -> seconds: sum of capped dur_ms of review rows + introduce events
//   perTypeSeconds(reviews, events?) -> {L0,L1,probable,L2,L3,L4,R}   medians (of CAPPED dur_ms) once >= 50 samples
//   The stored dur_ms is raw (idle time included); only budget/median uses are capped (idle time must not eat the budget).
//   newCandidates(items, cards, version?=items.length, runway?=null, limit?=Infinity, have?=ids of items with a card,
//        duo?=null)   S12: with duo.only, a word outside duo.words is not offered (pasted words, corrections and
//        grammar items still are), and the duo words outside the runway follow it in list order
//        -> item[]   first the pasted words
//        (gemini_named), then correction items (S8), then the duo words, then the rest (gap words); inside each seed_hint 'top', then the
//        runway order ({items:[{id, day}]}, list order), then the S4 fallback for everything outside the runway.
//        The sorted order is cached on the `items` array: status and cards are read on every call, but the sort keys
//        (seed_hint, source, hsk_new, freq_rank, hsk_order) must not change unless `version` or the `runway` object does.
//   probableCandidates(items, cards, limit?=Infinity, have?, duo?=null) -> item[]  status 'probable', with audio and no card,
//        by freq_rank (lane iii); that order is cached on `items` (freq_rank and id must not change). With duo.only, or
//        while a duo word is not started yet, only words in duo.words and pasted words (gemini_named), filtered before the limit; the id set is cached per duo object.
//   DEFAULT_RATES {pLapse:0.10, pFail:0.30};  missRates(reviews, now) -> {pLapse, pFail}  over the last 30 days, each
//        once >= 50 samples: pLapse = Again share of reviews of review-state cards; pFail = Hard/Again share of
//        first ratings of probables
//   Reserves (expected cost of the steps a miss adds): every due card + pLapse * relearning steps * L1 seconds; every
//        probable costs probable + pFail * learning steps * L1 seconds. dueSec includes the reserve.
//   planDay({dueQueue, buried, newCandidates, probableCandidates, unlockCandidates, settings,
//            spentTodaySec, introducedToday, probedToday, secs, rates?, pendingSec?=0, newFirst?=false,
//            keepUnlock?=null, now}) ->
//     keepUnlock {kind:'R'|'rung' (L2/L3), n}: before the unlock lane is filled in list order, up to n candidates of
//     that kind get their slot and seconds (same caps), so the kind listed last cannot starve. picks.unlock keeps the
//     list order.
//     recallCandidates (S13, type W): own lane, filled after new_floor; at most recall_per_day - recallToday, and
//        RECALL_LOAD - recallLoad (W cards done or due today). A new W card costs its learning steps at the W time; its
//        item gets no unlock that day.
//     newFirst (S12, words ranked weakest): the new_more lane fills before the unlock lane.
//     {lanes:{due,new_floor,recall,probable,unlock,new_more} (counts), picks:{same keys -> arrays},
//      backlog, estMinutes, dueSec, plannedSec, remainingSec}
//     unlockCandidates (lane iv, design 8.1): {type:'L2'|'L3'|'L4'|'R', ...}, taken in order. At most UNLOCK_MAX = 15
//        a day in all, of which L4 <= L4_MAX = 3 (l4Today = L4 cards already reviewed or due today) and New R cards
//        <= READ_MAX = 5 (readToday). unlockedToday counts what the lane already gave today. An unlock costs
//        UNLOCK_SEC, a New R card its learning steps at the R time. At most one candidate per item_id is taken.
//        {fresh: true} = a rebuilt '@vN' card waiting for its first rating: not on the zero-new day.
//     pendingSec: seconds still owed today by cards already started (session.recompute: remaining learning/relearning
//        steps, and reviews falling due before the next 04:00 rollover). Taken off the room for the fill lanes; it does
//        not change the backlog test or remainingSec (= B - spent).
//   OPTIONAL_TARGET = 0.9: probable, unlock and new_more fill only up to 0.9 x B (p90 <= B needs the mean below B).
//     The due and new_floor lanes may still use the full B. Backlog mode is unaffected.
// Planner check: planDay also takes `now` (needed for the zero-new weekday) and returns `picks` (the chosen
// entries/items) next to the spec's `lanes` counts, so the session can serve them.
import { weekday } from './day.js';
import { median } from './util.js';
import { LEARNING_STEPS, RELEARNING_STEPS } from './sched.js';
import { isCorrection } from './intake.js';
import { RECALL_LOAD } from './recall.js';

export const DEFAULT_SECONDS = { L0: 30, L1: 12, probable: 8, L2: 12, L3: 15, L4: 25, R: 6, W: 10 };
export const DEFAULT_RATES = { pLapse: 0.10, pFail: 0.30 };
export const UNLOCK_SEC = 40;
export const UNLOCK_MAX = 15;
export const L4_MAX = 3;
export const READ_MAX = 5;
export const MIN_SAMPLES = 50;
export const OPTIONAL_TARGET = 0.9;
const RATE_WINDOW_MS = 30 * 86400000;
export const DEFAULT_SETTINGS = {
  new_per_day: 10, budget_min: 30, probable_per_day: 15, zero_new_weekday: null, tone_colours: true, fuzz: true,
  recall_per_day: 0, // the app turns it on (app.js DEFAULTS); 0 keeps the older sim gates comparable
};

export const L0_CAP_MS = 120000;
export const CARD_CAP_MS = 60000;

export function capMs(type, ms) {
  return Math.min(ms, type === 'L0' ? L0_CAP_MS : CARD_CAP_MS);
}

export function spentTodaySec(rows = [], introEvents = []) {
  let ms = 0;
  for (const r of rows) if (typeof r.dur_ms === 'number' && r.dur_ms >= 0) ms += capMs(r.type, r.dur_ms);
  for (const e of introEvents) {
    const d = e.payload && e.payload.dur_ms;
    if (typeof d === 'number' && d >= 0) ms += capMs('L0', d);
  }
  return ms / 1000;
}

export function perTypeSeconds(reviews = [], events = []) {
  const bucket = {};
  const add = (k, ms) => { if (typeof ms === 'number' && ms >= 0) (bucket[k] ||= []).push(capMs(k, ms) / 1000); };
  for (const r of reviews) {
    if (r.synthetic) continue;
    add(r.lane === 'probable' ? 'probable' : r.type, r.dur_ms);
  }
  for (const e of events) if (e.type === 'introduce' && e.payload) add('L0', e.payload.dur_ms);
  const out = { ...DEFAULT_SECONDS };
  for (const k of Object.keys(out)) {
    if (bucket[k] && bucket[k].length >= MIN_SAMPLES) out[k] = median(bucket[k]);
  }
  return out;
}

export function missRates(reviews = [], now = 0) {
  let due = 0; let lapses = 0; let probes = 0; let fails = 0;
  for (const r of reviews) {
    if (r.synthetic || !r.pre || now - r.ts > RATE_WINDOW_MS) continue;
    if (r.pre.st === 2) { due++; if (r.rating === 1) lapses++; }
    else if (r.pre.st === 0 && r.lane === 'probable') { probes++; if (r.rating <= 2) fails++; }
  }
  return {
    pLapse: due >= MIN_SAMPLES ? lapses / due : DEFAULT_RATES.pLapse,
    pFail: probes >= MIN_SAMPLES ? fails / probes : DEFAULT_RATES.pFail,
  };
}

const orders = new WeakMap(); // items array -> {version, list}: every item of it, in new-item order

function newOrder(items, version, runway, duo) {
  const hit = orders.get(items);
  if (hit && hit.version === version && hit.runway === runway && hit.duo === duo) return hit.list;
  const words = new Map(((duo && duo.words) || []).map((w, k) => [w.id, k]));
  const inDuo = (i) => words.get(i.id) ?? words.size;
  const other = (i) => (words.has(i.id) ? 0 : 1); // gap words (duo.only false) never come before a Duolingo word
  const offered = (i) => !(duo && duo.only) || words.has(i.id) || i.gemini_named || isCorrection(i) || i.kind === 'grammar';
  const pos = new Map(((runway && runway.items) || []).map((r, k) => [r.id, k]));
  const at = (i) => pos.get(i.id) ?? pos.size;
  const rank = (i) => (i.source === 'mined' || i.source === 'gemini' ? 0 : 1);
  const top = (i) => (i.seed_hint === 'top' ? 0 : 1); // placement: tested wrong or unlikely known (S6)
  // Planner check (S8): design 12.2 puts pasted words at the top; correction cards come right after them.
  const lead = (i) => (i.gemini_named ? 0 : isCorrection(i) ? 1 : 2);
  // Planner call (2026-12-14): HSK frequency order (design 7.2 lane ii) = HSK level, then freq_rank, then file
  // order. hsk_order alone is the HSK file's alphabetical order (阿姨 first), which is not a frequency order.
  const num = (v) => (v == null ? Infinity : v);
  const list = items
    .map((i, n) => ({ i, n }))
    .filter((x) => offered(x.i))
    .sort((a, b) => lead(a.i) - lead(b.i) || other(a.i) - other(b.i) || top(a.i) - top(b.i) || at(a.i) - at(b.i) || inDuo(a.i) - inDuo(b.i)
      || rank(a.i) - rank(b.i) || num(a.i.hsk_new) - num(b.i.hsk_new)
      || num(a.i.freq_rank) - num(b.i.freq_rank) || num(a.i.hsk_order) - num(b.i.hsk_order) || a.n - b.n)
    .map((x) => x.i);
  orders.set(items, { version, runway, duo, list });
  return list;
}

// items with a card to study; a reading card alone (`ja_unknown` before the first rating) does not count
const studied = (cards) => new Set((cards instanceof Map ? [...cards.values()] : [...cards])
  .filter((c) => c.type !== 'R').map((c) => c.item_id));

// Planner check (speed only): the first `limit` matches of an ordered list; a session needs no more than a day's quota
// and calls this after every card.
function firstMatches(list, limit, match) {
  const out = [];
  for (let k = 0; k < list.length && out.length < limit; k++) if (match(list[k])) out.push(list[k]);
  return out;
}

export function newCandidates(items, cards, version = items.length, runway = null, limit = Infinity, have = studied(cards), duo = null) {
  // a correction item's audio is its sentence (session.start suspends one without a playable sentence)
  return firstMatches(newOrder(items, version, runway, duo), limit, (i) => !have.has(i.id)
    && (i.status == null || i.status === 'active')
    && (isCorrection(i) || (i.clip_ok === true && i.clips && i.clips.v1 && i.kind === 'word')));
}

const probOrders = new WeakMap(); // items array -> {length, list}: every item of it, by freq_rank then id

const duoSets = new WeakMap(); // duo object -> Set of its item ids
function duoIds(duo) {
  let set = duoSets.get(duo);
  if (!set) duoSets.set(duo, set = new Set((duo.words || []).map((w) => w.id)));
  return set;
}

export function probableCandidates(items, cards, limit = Infinity, have = studied(cards), duo = null) {
  const ids = duo ? duoIds(duo) : null;
  // gap words on: others are probed only once every Duolingo word has been started
  const only = ids && (duo.only || [...ids].some((id) => !have.has(id))) ? ids : null;
  let hit = probOrders.get(items);
  if (!hit || hit.length !== items.length) {
    const num = (v) => (v == null ? Infinity : v);
    const list = [...items].sort((a, b) => num(a.freq_rank) - num(b.freq_rank) || (a.id < b.id ? -1 : 1));
    probOrders.set(items, hit = { length: items.length, list });
  }
  return firstMatches(hit.list, limit,
    (i) => i.status === 'probable' && !have.has(i.id) && i.clip_ok === true && i.clips && i.clips.v1
      && (!only || only.has(i.id) || i.gemini_named));
}

export function planDay({
  dueQueue = [], buried = [], newCandidates: newC = [], probableCandidates = [], unlockCandidates = [],
  recallCandidates = [], recallToday = 0, recallLoad = 0,
  settings = {}, spentTodaySec = 0, introducedToday = 0, probedToday = 0, secs = DEFAULT_SECONDS, rates = DEFAULT_RATES,
  pendingSec = 0, unlockedToday = 0, readToday = 0, l4Today = 0, newFirst = false, keepUnlock = null, now,
}) {
  void buried; // buried siblings never count: they are simply not in dueQueue
  const S = { ...DEFAULT_SECONDS, ...secs };
  const R = { ...DEFAULT_RATES, ...rates };
  const st = { ...DEFAULT_SETTINGS, ...settings };
  const budget = st.budget_min * 60;
  const remainingSec = Math.max(0, budget - spentTodaySec);
  const picks = { due: dueQueue, new_floor: [], recall: [], probable: [], unlock: [], new_more: [] };
  const relearn = R.pLapse * RELEARNING_STEPS.length * S.L1; // per due card
  const dueSec = dueQueue.reduce((a, e) => a + (S[e.card.type] ?? S.L1) + relearn, 0);
  const result = (backlog, plannedSec) => ({
    lanes: Object.fromEntries(Object.entries(picks).map(([k, v]) => [k, v.length])),
    picks, backlog, estMinutes: plannedSec / 60, dueSec, plannedSec, remainingSec,
  });
  if (dueSec > remainingSec) return result(true, dueSec);

  let left = remainingSec - pendingSec - dueSec;
  let planned = dueSec;
  const take = (list, max, cost, into, from = 0) => {
    let used = 0;
    for (let k = from; k < list.length && into.length < max; k++) {
      if (cost > left + 1e-9) break; // tolerance: float sums of exact fits
      into.push(list[k]); left -= cost; planned += cost; used++;
    }
    return used;
  };
  const zero = st.zero_new_weekday != null && now != null && weekday(now) === st.zero_new_weekday;
  const newCost = S.L0 + 3 * S.L1;
  let used = 0;
  if (!zero) {
    const floor = Math.max(0, Math.min(8, st.new_per_day) - introducedToday);
    used = take(newC, floor, newCost, picks.new_floor);
  }
  left -= (1 - OPTIONAL_TARGET) * budget; // the lanes below are optional
  const recallMax = Math.min(st.recall_per_day - recallToday, RECALL_LOAD - recallLoad);
  take(recallCandidates, Math.max(0, recallMax), S.W * (1 + LEARNING_STEPS.length), picks.recall);
  if (!zero) {
    const probeCost = S.probable + R.pFail * LEARNING_STEPS.length * S.L1;
    take(probableCandidates, Math.max(0, st.probable_per_day - probedToday), probeCost, picks.probable);
  }
  const fillNew = () => {
    if (zero) return;
    const more = Math.max(0, st.new_per_day - introducedToday - picks.new_floor.length);
    take(newC, more, newCost, picks.new_more, used);
  };
  if (newFirst) fillNew();
  const room = { L4: L4_MAX - l4Today, R: READ_MAX - readToday };
  const readCost = S.R * (1 + LEARNING_STEPS.length);
  const taken = new Set(picks.recall.map((c) => c.item_id)); // one card per item a day
  const given = new Set();
  const give = (c) => {
    if (given.has(c) || given.size >= UNLOCK_MAX - unlockedToday) return false;
    if ((c.type in room && room[c.type] <= 0) || taken.has(c.item_id) || (zero && c.fresh)) return false;
    const cost = c.type === 'R' ? readCost : UNLOCK_SEC;
    if (cost > left + 1e-9) return false;
    given.add(c); left -= cost; planned += cost;
    if (c.item_id !== undefined) taken.add(c.item_id);
    if (c.type in room) room[c.type]--;
    return true;
  };
  if (keepUnlock) {
    const kind = (c) => (c.type === 'R' ? 'R' : c.type === 'L2' || c.type === 'L3' ? 'rung' : null);
    // Tight days: the kind ranked first gets one card before the reserved ones, unless unlocks were already given today.
    const kept = unlockCandidates.filter((c) => kind(c) === keepUnlock.kind);
    const firsts = unlockCandidates.filter((c) => kind(c) && kind(c) !== keepUnlock.kind);
    const both = new Set(firsts.map((c) => c.item_id));
    kept.sort((a, b) => both.has(a.item_id) - both.has(b.item_id)); // stable: items without a rival candidate first
    if (keepUnlock.n > 0 && !unlockedToday) firsts.some(give);
    for (let n = keepUnlock.n; n > 0 && kept.some(give);) n--;
  }
  for (const c of unlockCandidates) give(c);
  picks.unlock = unlockCandidates.filter((c) => given.has(c));
  if (!newFirst) fillNew();
  return result(false, planned);
}
