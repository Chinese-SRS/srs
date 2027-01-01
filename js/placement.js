// placement.js - placement (design 11.3): Part A vocabulary by ear, the 2PL fit, Part B / C builders, seeding. No DOM. API:
//   rankItems(items) -> HSK 1-4 words with a clip, by freq_rank (rank = position, 1-based)
//   createPartA({items, decoys?, rand, playable?}) -> {next(), answer(index|null, rtMs), done(), result()}
//        playable(clipId) -> boolean: only words / decoys whose clip passes are asked. Ranks and bands still come from
//        all ranked words, so a missing clip does not move anyone's rank.
//        next() -> {n, band (1-based), id, decoy, clip, options:[gloss], answer:index|null} or null when finished
//        answer() -> the placement_answer payload {part:'A', item_id|decoy_id, band, rank, choice, correct, rt_ms}
//        result() -> {r50, s, range:[lo,hi], pick_rate:number|null, g, decoys:n|'none', n, answers}
//        Stop: two rounds at 40-60%, but not before MIN_ROUNDS rounds over >= 2 bands; or MAX_ITEMS. The fitted r50 is
//        at most (highest tested rank + BAND): nothing beyond that was measured.
//   guessRate(decoyAnswers) -> {rate, n}      Laplace (picks+1)/(decoys+4); no decoys -> rate 1
//   fitLogistic(obs[{rank, correct}], g) -> {r50, s} with s in [S_MIN, S_MAX];  pKnown(rank, {r50, s});
//   rangeOf({r50, s}) -> [lo, hi]
//   buildPartB(items, rand) -> 40 tone trials (20 singles, 5 per tone; 20 disyllables, one per tone pair where it exists)
//   buildPartC(items, rand) -> <= 20 trials {id, hanzi, band, options, answer} (kanji_class 'variant', 4 rank bands)
//   seedFromPlacement(result, items, now, {device?, appVer?, rand?, have?}) -> {rows, events, cards, seeded, probable}
//        write it with ONE store.commitBatch({rows, events, cards}); events end with placement_result
//        A retake: an item still 'probable' that was answered wrong, or now has P < 0.9 (and is not seeded), gets
//        status 'active' plus the 'top' seed hint.
// Planner check: the decoys measure how often he picks a gloss for an unknown word (pick_rate, Laplace-smoothed); a pick
// is right 1 time in 4, so the fit uses g = 0.25 * pick_rate (no decoys: g = 0.25). Using the pick rate itself as g
// would overcorrect; the spec's data section says "0.25 x P(chosen gloss)".
// Planner check: the 60-item stop counts decoy trials. Part A rounds are 5 words + 1 decoy.
import { foldCards, readingUnlock } from './fold.js';
import { singleTrial, disyllableTrial, toneWords } from './tone_block.js';
import { isSchedReady, schedCfg, newState, RETENTION } from './sched.js';
import { dayStart } from './day.js';
import { uuidv7, defaultRand } from './util.js';

export const BAND = 100;
export const PER_BAND = 5;
export const MAX_ITEMS = 60;
export const START_BAND = 4; // ranks 401-500
export const MAX_PER_DAY = 40;
export const FAST_MS = 3000;
export const MIN_ROUNDS = 4;
export const S_MIN = 40;
export const S_MAX = 600;
const DAY = 86400000;
const STOP_WORDS = new Set(('a an the to of be in on at for and or is are am do does with by from as it its one one\'s '
  + 'sb sth somebody something etc used very not no up out').split(' '));

const hasClip = (i) => i.kind === 'word' && i.clip_ok !== false && !!(i.clips && i.clips.v1);
const num = (v) => (v == null ? Infinity : v);
const byFreq = (a, b) => num(a.freq_rank) - num(b.freq_rank) || num(a.hsk_order) - num(b.hsk_order) || (a.id < b.id ? -1 : 1);
const gloss0 = (i) => i.duo_en || (Array.isArray(i.gloss) ? i.gloss[0] : i.gloss) || '';
const words = (g) => new Set(g.toLowerCase().split(/[^a-z']+/).filter((w) => w && !STOP_WORDS.has(w)));
const shares = (a, b) => { const x = words(a); return [...words(b)].some((w) => x.has(w)); };

function shuffle(a, rand) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; }
  return x;
}

export function rankItems(items) {
  return items.filter((i) => hasClip(i) && i.hsk_new >= 1 && i.hsk_new <= 4).sort(byFreq);
}

// up to `n` glosses from `pool` (then `wider`), distinct and sharing no content word with `target`
function distractors(target, pool, wider, n, rand) {
  const out = [];
  for (const list of [pool, wider]) {
    for (const i of shuffle(list, rand)) {
      if (out.length >= n) return out;
      const g = gloss0(i);
      if (g && !out.includes(g) && (!target || (g !== target && !shares(target, g)))) out.push(g);
    }
  }
  return out;
}

export const pKnown = (rank, { r50, s }) => 1 / (1 + Math.exp((rank - r50) / s));

export function rangeOf({ r50, s }) {
  const d = s * Math.log(4); // P = 0.8 .. 0.2
  return [Math.max(1, Math.round(r50 - d)), Math.max(1, Math.round(r50 + d))];
}

export function guessRate(decoyAnswers) {
  const n = decoyAnswers.length;
  if (!n) return { rate: 1, n: 0 };
  const picks = decoyAnswers.filter((a) => a.choice != null).length;
  return { rate: (picks + 1) / (n + 4), n };
}

export function fitLogistic(obs, g) {
  let best = { r50: 50, s: S_MIN }; let top = -Infinity;
  for (let r50 = 50; r50 <= 3200; r50 += 10) {
    for (let s = S_MIN; s <= S_MAX; s += 10) {
      let ll = 0;
      for (const o of obs) {
        const p = 1 / (1 + Math.exp((o.rank - r50) / s));
        const q = p + (1 - p) * g;
        ll += Math.log(Math.max(1e-12, o.correct ? q : 1 - q));
        if (ll <= top) break;
      }
      if (ll > top) { top = ll; best = { r50, s }; }
    }
  }
  return best;
}

export function createPartA({ items, decoys = [], rand = defaultRand, playable = () => true }) {
  const ranked = rankItems(items);
  const bands = [];
  for (let i = 0; i < ranked.length; i += BAND) bands.push(ranked.slice(i, i + BAND).map((w, k) => ({ w, rank: i + k + 1 })));
  const decoyPool = shuffle(decoys.filter((d) => decoyClip(d) && playable(decoyClip(d))), rand);
  const used = new Set();
  const answers = [];
  const tested = new Set(); // bands with a finished round
  let band = Math.max(0, Math.min(START_BAND, bands.length - 1));
  let round = []; let at = 0; let rounds = 0; let score = 0; let mid = 0; let finished = !bands.length; let cur = null;

  function buildRound() {
    const fresh = shuffle(bands[band].filter((e) => !used.has(e.w.id) && playable(e.w.clips.v1)), rand).slice(0, PER_BAND);
    if (!fresh.length) { finished = true; return; }
    const inBand = bands[band].map((e) => e.w);
    round = fresh.map((e) => {
      used.add(e.w.id);
      const g = gloss0(e.w);
      const options = shuffle([g, ...distractors(g, inBand, ranked, 3, rand)], rand);
      return { id: e.w.id, decoy: false, rank: e.rank, clip: e.w.clips.v1, options, answer: options.indexOf(g) };
    });
    const d = decoyPool.pop();
    if (d) {
      round.splice(Math.floor(rand() * (round.length + 1)), 0, {
        id: d.id, decoy: true, rank: null, clip: decoyClip(d), options: distractors(null, inBand, ranked, 4, rand), answer: null,
      });
    }
    at = 0; score = 0;
  }

  function endRound() {
    rounds++;
    const n = round.filter((t) => !t.decoy).length;
    const frac = score / n;
    if (frac >= 0.4 && frac <= 0.6) mid++;
    tested.add(band);
    if (mid >= 2 && rounds >= MIN_ROUNDS && tested.size >= 2) { finished = true; return; }
    if (frac >= 0.8) band += frac === 1 && rounds <= 3 ? 2 : 1;
    else if (frac <= 0.4) band -= 1;
    band = Math.max(0, Math.min(bands.length - 1, band));
    round = [];
  }

  function next() {
    if (finished || answers.length >= MAX_ITEMS) { finished = true; cur = null; return null; }
    if (at >= round.length) { round = []; buildRound(); }
    if (finished) { cur = null; return null; }
    cur = { ...round[at], n: answers.length + 1, band: band + 1 };
    return cur;
  }

  function answer(index, rtMs = 0) {
    if (!cur) throw new Error('placement.answer: no open trial');
    const t = cur;
    cur = null;
    const choice = index == null ? null : t.options[index];
    const correct = !t.decoy && index === t.answer;
    const a = { part: 'A', band: t.band, rank: t.rank, choice, correct, rt_ms: Math.max(0, Math.round(rtMs)) };
    a[t.decoy ? 'decoy_id' : 'item_id'] = t.id;
    answers.push(a);
    if (correct) score++;
    at++;
    if (at >= round.length) endRound();
    if (answers.length >= MAX_ITEMS) finished = true;
    return a;
  }

  function result() {
    const guess = guessRate(answers.filter((a) => a.decoy_id));
    const obs = answers.filter((a) => a.item_id);
    const g = 0.25 * guess.rate;
    const fit = fitLogistic(obs, g);
    const highest = obs.reduce((m, a) => Math.max(m, a.rank), 0);
    if (highest) fit.r50 = Math.min(fit.r50, highest + BAND);
    return {
      ...fit, range: rangeOf(fit), pick_rate: guess.n ? guess.rate : null, g, decoys: guess.n || 'none',
      n: answers.length, answers: answers.slice(),
    };
  }

  return { next, answer, done: () => finished, result };
}

// The laptop ships a decoy's clip as clips.v1 (srs_core/decoys.py).
export function decoyClip(d) { return (d.clips && d.clips.v1) || null; }

export function buildPartB(items, rand = defaultRand) {
  const pool = toneWords(items);
  const singles = shuffle(pool.filter((w) => w.syl.length === 1), rand);
  const doubles = shuffle(pool.filter((w) => w.syl.length === 2 && w.syl[0].t >= 1), rand);
  const picked = [];
  for (const t of [1, 2, 3, 4]) picked.push(...singles.filter((w) => w.syl[0].t === t).slice(0, 5).map(singleTrial));
  const two = [];
  for (const x of [1, 2, 3, 4]) {
    for (const y of [1, 2, 3, 4, 0]) {
      const w = doubles.find((d) => d.syl[0].t === x && d.syl[1].t === y);
      if (w) two.push(w);
    }
  }
  const extra = doubles.filter((w) => !two.includes(w)).slice(0, 20 - two.length); // fill missing pairs (e.g. 3-3)
  picked.push(...[...two, ...extra].map((w) => disyllableTrial(w, pool, rand)));
  return shuffle(picked, rand);
}

export function buildPartC(items, rand = defaultRand) {
  const ranked = rankItems(items);
  const size = Math.ceil(ranked.length / 4);
  const out = [];
  for (let b = 0; b < 4; b++) {
    const slice = ranked.slice(b * size, (b + 1) * size);
    for (const w of shuffle(slice.filter((i) => i.kanji_class === 'variant'), rand).slice(0, 5)) {
      const g = gloss0(w);
      const options = shuffle([g, ...distractors(g, slice, ranked, 3, rand)], rand);
      out.push({ id: w.id, hanzi: w.hanzi, band: b + 1, options, answer: options.indexOf(g) });
    }
  }
  return out;
}

// Due days 3..min(S, 21) after the seed day, round-robin, at most 40 a day; then up to day 21, then past it.
function dueDays() {
  const count = new Map();
  const cursor = new Map();
  const room = (d) => (count.get(d) || 0) < MAX_PER_DAY;
  const take = (d) => { count.set(d, (count.get(d) || 0) + 1); return d; };
  return (s) => {
    const last = Math.min(s, 21);
    const len = last - 2;
    const c = cursor.get(s) || 0;
    for (let k = 0; k < len; k++) {
      const d = 3 + ((c + k) % len);
      if (room(d)) { cursor.set(s, (c + k + 1) % len); return take(d); }
    }
    let d = last + 1;
    while (!room(d)) d++;
    return take(d);
  };
}

// item ids that already have a card to study; a reading card alone (`ja_unknown`) does not count
export const studiedIds = (cards) => new Set(cards.filter((c) => c.type !== 'R').map((c) => c.item_id));

export function seedFromPlacement(result, items, now, { device = 'phone', appVer = 'dev', rand = defaultRand, have = new Set() } = {}) {
  const ranked = rankItems(items);
  const tested = new Map();
  for (const a of result.answers || []) if (a.item_id) tested.set(a.item_id, a);
  const freqs = ranked.map((i) => num(i.freq_rank));
  const at = new Map(ranked.map((i, k) => [i.id, k + 1]));
  const rankOf = (i) => { // words outside HSK 1-4 take the position their frequency would have
    if (at.has(i.id)) return at.get(i.id);
    let lo = 0; let hi = freqs.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (freqs[m] < num(i.freq_rank)) lo = m + 1; else hi = m; }
    return i.freq_rank == null ? Infinity : lo + 1;
  };

  const rows = []; const events = []; const cards = [];
  const day0 = dayStart(now);
  const nextDay = dueDays();
  const cfg = isSchedReady() ? schedCfg('default') : null;
  let seq = 0; let probable = 0;
  const event = (type, payload) => events.push({ id: uuidv7(now, rand), device, ts: now, type, payload });
  const session = uuidv7(now, rand);

  const seed = (item, s) => {
    const d = nextDay(s);
    const due = dayStart(day0 + d * DAY + DAY / 2);
    const cardId = `${item.id}#L1`;
    const post = { st: 2, step: 0, s, d: 5, due, last: now, reps: 1, lapses: 0 };
    rows.push({
      id: uuidv7(now, rand), device, session, seq: ++seq, ts: now, card_id: cardId, item_id: item.id, type: 'L1', lane: 'seed',
      sentence_id: null, voice: null, rating: 0, synthetic: item.duo ? 'seed_duo' : 'seed_place', commit: null, answer: null,
      dur_ms: 0, replays: 0, slow: false, fast: false, other_voice: false, pre: newState(now), post,
      sched_cfg: cfg, retention: RETENTION.default, app_ver: appVer, uploaded: false,
    });
    event('introduce', { item_id: item.id, card_id: cardId, seed: true });
    if (item.status === 'probable') event('status', { item_id: item.id, status: 'active' });
    if (item.kanji_class === 'new') { // S9: a seed is an introduction, so new characters get their reading card
      const ev = readingUnlock(item.id, { id: uuidv7(now, rand), device, ts: now });
      events.push(ev);
      cards.push(foldCards({ events: [ev] }).get(ev.payload.card_id));
    }
    cards.push({
      id: cardId, item_id: item.id, type: 'L1', state: { ...post }, state_t: now, unlocked_at: now,
      suspended: false, held: false,
    });
  };

  const eligible = items.filter((i) => hasClip(i) && i.status !== 'suspended' && !have.has(i.id)).sort(byFreq);
  const hintTop = (item) => event('seed_hint', { item_id: item.id, hint: 'top' });
  // a retake: the old 'probable' no longer holds, so the word joins the new words, first in line
  const demote = (item) => event('status', { item_id: item.id, status: 'active' });
  for (const item of eligible) {
    const a = tested.get(item.id);
    if (a && a.correct) { seed(item, a.rt_ms <= FAST_MS ? 14 : 7); continue; }
    const p = pKnown(rankOf(item), result);
    const was = item.status === 'probable';
    if (item.duo) {
      if (!a && p >= 0.5) seed(item, 7);
      else { if (was) demote(item); hintTop(item); }
    } else if (!a && p >= 0.9) {
      event('probable', { item_id: item.id });
      probable++;
    } else if (was) {
      demote(item);
      hintTop(item);
    }
  }
  event('placement_result', {
    r50: result.r50, s: result.s, range: result.range || rangeOf(result), pick_rate: result.pick_rate ?? null,
    g: result.g ?? null, decoys: result.decoys, n: result.n, seeded: rows.length, probable, reading: result.reading || null,
  });
  return { rows, events, cards, seeded: rows.length, probable };
}
