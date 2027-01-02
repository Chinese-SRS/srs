// dashboard.js - the numbers of the Stats screen (S11_spec item 6), pure: no DOM, no store.
// srs_core/dashboard.py is the same code for the laptop; web/tests/fixtures/dashboard_case.json holds rows and the
// expected numbers, checked by both. Change the two together.
//   computeDashboard({now, settings?:{budget_min}, items, cards, reviews, events, coach?}) ->
//     {today, budget_min,
//      retention: {L1,L2,L3,L4,R,tone: {d7:{n,pass,rate}, d28:{..}}},   rate null when n = 0
//      minutes: [{day, minutes, carried}] (14 study days, oldest first), backlog_days, overdue_now,
//      words_s21, leeches: [{item_id, hanzi, card_id, lapses, v2}], weak_trend: [{day, weak|null}] (14),
//      tone_pairs: [{pair, voice, n, pass, rate}], l4: {n,pass,rate}, coach: {..}|null, flags_28d,
//      probes: [], transfers: [], hsk_mocks: []}
// Choices the spec leaves open:
//   retention counts real reviews of review-state cards (pre.st 2); tone = tone-block trials.
//   carried = reviews of a review card that fell due before that study day began; backlog_days = days with any
//   (backlog mode itself is never logged). minutes = what the budget counts (capped reviews + L0 introductions).
//   v2: 'none' (no rebuilt card yet) | 'ready' (New) | 'studying' | 'leeched' (a rebuilt card that leeched too).
//   coach = HEAD.coach plus the bundle's coach_health (rejection_rate, flags, calls, cost_usd, route: last 7 days).
import { dayKey, dayStart } from './day.js';
import { capMs } from './budget.js';

export const MATURE_S = 21;
export const TREND_DAYS = 14;
const TYPES = ['L1', 'L2', 'L3', 'L4', 'R', 'W'];
const COACH_KEYS = ['ok', 'last_run', 'runway_days', 'paused', 'rejecting', 'rejection_rate', 'flags', 'calls', 'cost_usd', 'route'];

export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byTime = (list) => list.slice().sort((a, b) => a.ts - b.ts || cmp(a.id, b.id));
const share = (n, pass) => ({ n, pass, rate: n ? pass / n : null });
const tally = (list, ok) => share(list.length, list.filter(ok).length);

export function computeDashboard({ now, settings = {}, items = [], cards = [], reviews = [], events = [], coach = null }) {
  const today = dayKey(now);
  const from7 = addDays(today, -6);
  const from28 = addDays(today, -27);
  const days = Array.from({ length: TREND_DAYS }, (_, i) => addDays(today, i - TREND_DAYS + 1));
  const within = (from) => (x) => x.day >= from && x.day <= today;
  const real = byTime(reviews.filter((r) => !r.synthetic)).map((r) => ({ ...r, day: dayKey(r.ts) }));
  const sorted = byTime(events).map((e) => ({ ...e, p: e.payload || {}, day: dayKey(e.ts) }));
  const ofType = (t) => sorted.filter((e) => e.type === t);
  const trials = ofType('tone_trial').filter((e) => e.p.context === 'block');

  const retention = {};
  const windows = (list, ok) => ({ d7: tally(list.filter(within(from7)), ok), d28: tally(list.filter(within(from28)), ok) });
  for (const t of TYPES) {
    retention[t] = windows(real.filter((r) => r.type === t && r.pre && r.pre.st === 2), (r) => r.rating >= 2);
  }
  retention.tone = windows(trials, (e) => !!e.p.correct);

  const ms = new Map(days.map((d) => [d, 0]));
  const carried = new Map(days.map((d) => [d, 0]));
  for (const r of real) {
    if (!ms.has(r.day)) continue;
    if (typeof r.dur_ms === 'number' && r.dur_ms >= 0) ms.set(r.day, ms.get(r.day) + capMs(r.type, r.dur_ms));
    if (r.pre && r.pre.st === 2 && r.pre.due < dayStart(r.ts)) carried.set(r.day, carried.get(r.day) + 1);
  }
  for (const e of ofType('introduce')) {
    if (!ms.has(e.day) || e.p.seed || e.p.probable) continue;
    if (typeof e.p.dur_ms === 'number' && e.p.dur_ms >= 0) ms.set(e.day, ms.get(e.day) + capMs('L0', e.p.dur_ms));
  }
  const minutes = days.map((d) => ({ day: d, minutes: ms.get(d) / 60000, carried: carried.get(d) }));

  const itemById = new Map(items.map((i) => [i.id, i]));
  const cardById = new Map(cards.map((c) => [c.id, c]));
  const start = dayStart(now);
  const overdue = cards.filter((c) => !c.suspended && c.state.st === 2 && c.state.due < start).length;
  const mature = new Set(cards.filter((c) => c.type === 'L1' && !c.suspended && c.state.s >= MATURE_S
    && (itemById.get(c.item_id) || {}).kind === 'word').map((c) => c.item_id));

  const leeched = new Map(); // card_id -> its first leech event
  for (const e of ofType('leech')) if (e.p.card_id && !leeched.has(e.p.card_id)) leeched.set(e.p.card_id, e);
  const leeches = [...leeched.keys()].sort().map((id) => {
    const e = leeched.get(id);
    const itemId = e.p.item_id || id.slice(0, id.lastIndexOf('#'));
    const [base, v] = id.split('@v');
    const next = `${base}@v${(Number(v) || 1) + 1}`;
    const card = cardById.get(next);
    let v2 = 'none';
    if (leeched.has(next) || Number(v) > 1) v2 = 'leeched';
    else if (card) v2 = card.state.st === 0 ? 'ready' : 'studying';
    return { item_id: itemId, hanzi: (itemById.get(itemId) || {}).hanzi ?? null, card_id: id, lapses: e.p.lapses ?? null, v2 };
  });

  const snaps = new Map(); // day of the snapshot -> weak count (the last one of a day wins)
  for (const e of ofType('tag_stats')) {
    if (Array.isArray(e.p.tags) && e.p.day) snaps.set(e.p.day, e.p.tags.filter((t) => t.status === 'weak').length);
  }
  const weakTrend = days.map((d) => ({ day: d, weak: snaps.has(d) ? snaps.get(d) : null }));

  const pairs = new Map();
  for (const e of trials.filter(within(from28))) {
    for (const tag of e.p.tags || []) {
      if (!tag.startsWith('tone.pair.')) continue;
      const pair = tag.slice('tone.pair.'.length);
      const voice = e.p.voice || '';
      const key = `${pair}|${voice}`;
      const row = pairs.get(key) || { pair, voice, n: 0, pass: 0 };
      row.n++;
      if (!(e.p.fail_tags || []).includes(tag)) row.pass++;
      pairs.set(key, row);
    }
  }
  const tonePairs = [...pairs.values()].sort((a, b) => cmp(a.pair, b.pair) || cmp(a.voice, b.voice))
    .map((r) => ({ pair: r.pair, voice: r.voice, ...share(r.n, r.pass) }));

  const pick = (type, keys) => ofType(type).map((e) => Object.fromEntries(keys.map((k) => [k, e.p[k] ?? null])));

  return {
    today,
    budget_min: settings.budget_min ?? 90,
    retention,
    minutes,
    backlog_days: minutes.filter((m) => m.carried > 0).length,
    overdue_now: overdue,
    words_s21: mature.size,
    leeches,
    weak_trend: weakTrend,
    tone_pairs: tonePairs,
    l4: tally(real.filter((r) => r.type === 'L4').filter(within(from28)), (r) => r.rating >= 2),
    coach: coach ? Object.fromEntries(COACH_KEYS.map((k) => [k, coach[k] ?? null])) : null,
    flags_28d: ofType('flag').filter(within(from28)).length,
    probes: pick('probe', ['day', 'band', 'n', 'known']),
    transfers: pick('transfer', ['day', 'n', 'known']),
    hsk_mocks: pick('hsk_mock', ['date', 'level', 'listening', 'reading', 'total'])
      .sort((a, b) => cmp(a.date, b.date)),
  };
}

// ---- S12: tone-pair grid, weakness ranking, Duolingo counts (phone only: no dashboard.py twin) ----
export const WEAK_KEYS = ['tones', 'words', 'listening', 'reading'];
export const TONE_MINUTES = [12, 9, 6, 4];
export const GRID_DAYS = 28;
export const GRID_MIN = 4;
export const MISS_DAYS = 14;
export const MISS_MIN = 30;
export const MISS_GAP = 0.10;
export const NOTE_EVERY = 7;

export function weakRank(v) {
  return Array.isArray(v) && v.length === WEAK_KEYS.length && WEAK_KEYS.every((k) => v.includes(k)) ? v : WEAK_KEYS;
}

// The tone minutes to save: a number he changed himself wins; else a new place for 'tones' in the ranking sets it.
export function toneMinFor(oldRank, newRank, oldMin, typedMin) {
  const at = newRank.indexOf('tones');
  return typedMin === oldMin && at !== oldRank.indexOf('tones') ? TONE_MINUTES[at] : typedMin;
}

// first tone x second tone over the tone-block trials of the last 28 days; weakest = the 3 lowest with n >= 4
export function toneGrid(events, now) {
  const from = addDays(dayKey(now), 1 - GRID_DAYS);
  const cells = {};
  for (const e of events) {
    const p = e.payload;
    if (e.type !== 'tone_trial' || p.context !== 'block' || dayKey(e.ts) < from) continue;
    for (const tag of p.tags || []) {
      if (!tag.startsWith('tone.pair.')) continue;
      const pair = tag.slice('tone.pair.'.length);
      const c = cells[pair] || (cells[pair] = { pair, n: 0, pass: 0 });
      c.n++;
      if (!(p.fail_tags || []).includes(tag)) c.pass++;
    }
  }
  for (const c of Object.values(cells)) c.rate = c.pass / c.n;
  const weakest = Object.values(cells).filter((c) => c.n >= GRID_MIN && c.rate < 1)
    .sort((a, b) => a.rate - b.rate || b.n - a.n || cmp(a.pair, b.pair)).slice(0, 3);
  return { cells, weakest };
}

// {worst, rate, first, firstRate} when the last 14 days say the ranked-first skill is not the weakest; else null
export function weakMismatch({ now, rank, reviews = [], events = [] }) {
  const from = addDays(dayKey(now), 1 - MISS_DAYS);
  const recent = (x) => dayKey(x.ts) >= from;
  const real = reviews.filter((r) => !r.synthetic && recent(r));
  const lists = {
    tones: events.filter((e) => e.type === 'tone_trial' && e.payload.context === 'block' && recent(e))
      .map((e) => !e.payload.correct),
    words: real.filter((r) => r.type === 'L1' || r.type === 'W').map((r) => r.rating === 1),
    listening: real.filter((r) => r.type === 'L2' || r.type === 'L3').map((r) => r.rating === 1),
    reading: real.filter((r) => r.type === 'R').map((r) => r.rating === 1),
  };
  const rate = {};
  for (const [k, v] of Object.entries(lists)) if (v.length >= MISS_MIN) rate[k] = v.filter(Boolean).length / v.length;
  const first = weakRank(rank)[0];
  if (rate[first] === undefined) return null;
  const worst = Object.keys(rate).sort((a, b) => rate[b] - rate[a])[0];
  if (worst === first || rate[worst] - rate[first] < MISS_GAP - 1e-9) return null;
  return { worst, rate: rate[worst], first, firstRate: rate[first] };
}

// shown all of the day it first appeared, then not for a week
export function noteDue(shownDay, today) {
  return !shownDay || shownDay === today || addDays(shownDay, NOTE_EVERY) <= today;
}

// {words, practice, solid, fresh}: practice = a card to study (a reading card alone is none); solid = L1 stability
// >= 21 d; fresh = words first seen today, not counting the first import (the oldest `first` is all backlog)
export function duoCounts(duo, cards, now) {
  const words = (duo && duo.words) || [];
  if (!words.length) return null;
  const practice = new Set(cards.filter((c) => c.type !== 'R').map((c) => c.item_id));
  const solid = new Set(cards.filter((c) => c.type === 'L1' && !c.suspended && c.state.s >= MATURE_S).map((c) => c.item_id));
  const today = dayKey(now);
  const oldest = words.map((w) => w.first).filter(Boolean).sort()[0];
  return {
    words: words.length,
    practice: words.filter((w) => practice.has(w.id)).length,
    solid: words.filter((w) => solid.has(w.id)).length,
    fresh: words.filter((w) => w.first === today && w.first !== oldest).length,
  };
}

// The laptop's weekly_plan output as plain lines. A suggestion only: nothing reads it to change a setting.
export function planLines(weekly) {
  if (!weekly || typeof weekly !== 'object') return [];
  const out = [];
  if (typeof weekly.note_en === 'string' && weekly.note_en) out.push(weekly.note_en);
  if (Number.isInteger(weekly.new_per_day_suggested)) out.push(`Suggested new words a day: ${weekly.new_per_day_suggested}`);
  for (const [label, key] of [['Topics', 'topics'], ['Focus', 'focus_tags']]) {
    if (Array.isArray(weekly[key]) && weekly[key].length) out.push(`${label}: ${weekly[key].join(', ')}`);
  }
  if (typeof weekly.gemini_brief === 'string' && weekly.gemini_brief) out.push(`For Gemini: ${weekly.gemini_brief}`);
  return out;
}
