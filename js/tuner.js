// tuner.js - the weekly tune-up (docs/S18_tuning_spec.md) and the B1 goal numbers. Pure: no DOM, no store.
//   weekKey(now) -> 'YYYY-MM-DD'                       the Sunday that starts this tuning week
//   tuneWeek({now, settings, reviews, events}) -> {week, changes, advice, m} | null
//        null: this week is done already, or too little was studied in the 7 days before its Sunday. The window is
//        fixed (Sunday to Saturday), so opening the app on a later day of the week gives the same answer.
//        change = {id, sets: [{key, from, to}], why}. At most MAX_CHANGES, and no key twice.
//   tuneEvents(tune, {id(), device, ts}) -> [the `tune` event, one `settings` event per set {key,value,by:'tune',ref}]
//   undone(ev, events) -> Set of change ids taken back (a `settings` event with by:'undo', ref, change)
//   goal({now, items, cards, events}) -> {words, target, date, daysLeft, pace|null, projected|null, level|null}
// A `settings` event without by:'tune' is his own choice (an Undo too): that key is left alone for OWN_DAYS.
// Card time + tone time never grows: tone minutes are moved out of the card budget, never added to it.
import { dayKey, dayStart, weekday } from './day.js';
import { addDays, computeDashboard } from './dashboard.js';

export const GOAL = { date: '2027-03-31', words: 1200 };
export const MAX_CHANGES = 2;
export const OWN_DAYS = 14;
export const MIN_DAYS = 4; // studied days in the week
// A day counts as behind when this many, and this share, of its listening reviews were due before it began. Say-it and
// other cards do not count: the app itself moves them to the next day (one card per word a day). In the simulator a
// normal day has up to 25% late, the day after a missed one 45 to 65%.
export const LATE_CARDS = 20;
export const LATE_SHARE = 0.4;
export const LIMITS = { new_per_day: [5, 20], recall_per_day: [0, 15], tone_min: [3, 18], budget_min: [20, 240] };
const DAY = 86400000;
const pc = (r) => `${Math.round(r * 100)}%`;

export const weekKey = (now) => addDays(dayKey(now), -weekday(now));
const byTime = (list) => list.slice().sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

// the value he last had for a key before the tuner moved it (his own choice, or the default); an Undo takes back one
// move and says nothing about the ones before it
function baseOf(key, current, log) {
  let base = null;
  for (const e of log) {
    if (e.payload.key !== key || e.payload.by === 'undo') continue;
    if (e.payload.by !== 'tune') base = null;
    else if (base === null) base = e.payload.from;
  }
  return base === null ? current : base;
}

export function tuneWeek({ now, settings, reviews, events }) {
  const week = weekKey(now);
  const tunes = byTime(events.filter((e) => e.type === 'tune'));
  if (tunes.some((e) => e.payload.week === week)) return null;
  const end = dayStart(now) - weekday(now) * DAY - DAY / 4; // Saturday evening, on DST weekends too
  const from = addDays(week, -7);
  const old = end - 31 * DAY; // day keys are slow: leave out what no window reaches
  const rows = reviews.filter((r) => r.ts > old && r.ts < now && dayKey(r.ts) < week);
  const evs = events.filter((e) => e.ts > old && e.ts < now && dayKey(e.ts) < week);
  const d = computeDashboard({ now: end, settings, reviews: rows, events: evs });
  const days = d.minutes.filter((x) => x.day >= from && x.minutes > 0);
  if (days.length < MIN_DAYS) return null;

  const inWeek = (x) => dayKey(x.ts) >= from;
  const real = rows.filter((r) => !r.synthetic);
  const introduced = evs.filter((e) => e.type === 'introduce' && inWeek(e) && !e.payload.seed && !e.payload.probable).length;
  const firstSaid = real.filter((r) => r.type === 'W' && inWeek(r) && r.pre && r.pre.st === 0).length;
  const levels = new Map();
  for (const e of evs) {
    const p = e.payload;
    if (e.type !== 'tone_trial' || p.context !== 'block' || !(p.level >= 1) || !inWeek(e)) continue;
    const x = levels.get(p.level) || { level: p.level, n: 0, pass: 0 };
    x.n++;
    if (p.correct) x.pass++;
    levels.set(p.level, x);
  }
  const byDay = new Map(); // day -> {start, n, late} of its listening reviews
  for (const r of real) {
    if (r.type !== 'L1' || !r.pre || r.pre.st !== 2 || !inWeek(r)) continue;
    const key = dayKey(r.ts);
    const x = byDay.get(key) || { start: dayStart(r.ts), n: 0, late: 0 };
    x.n++;
    if (r.pre.due < x.start) x.late++;
    byDay.set(key, x);
  }
  const top = [...levels.values()].sort((a, b) => b.level - a.level)[0] || null;
  const m = {
    days: days.length,
    minutes: days.reduce((a, x) => a + x.minutes, 0) / days.length,
    late_days: [...byDay.values()].filter((x) => x.late >= LATE_CARDS && x.late >= LATE_SHARE * x.n).length,
    listen: d.retention.L1.d7, listen28: d.retention.L1.d28, say28: d.retention.W.d28,
    new_a_day: introduced / days.length, said_a_day: firstSaid / days.length,
    tone: top && { ...top, rate: top.pass / top.n },
    settings: Object.fromEntries(Object.keys(LIMITS).map((k) => [k, settings[k]])),
  };

  const log = byTime(events.filter((e) => e.type === 'settings' && e.payload));
  const own = new Set(log.filter((e) => e.payload.by !== 'tune' && e.ts > now - OWN_DAYS * DAY).map((e) => e.payload.key));
  const recent = (id) => tunes.some((e) => addDays(e.payload.week, OWN_DAYS) > week && e.payload.changes.some((c) => c.id === id));
  const base = (key) => baseOf(key, settings[key], log);
  const changes = [];
  const touched = new Set();
  const change = (id, moves, why) => {
    if (changes.length >= MAX_CHANGES) return false;
    const sets = [];
    for (const [key, by] of moves) {
      const [lo, hi] = LIMITS[key];
      const v = settings[key];
      const to = by < 0 ? Math.max(lo, v + by) : Math.min(hi, v + by);
      if (by < 0 ? to >= v : to <= v) continue; // at its limit, or he keeps it outside the limits
      sets.push({ key, from: v, to });
    }
    if (!sets.length || sets.some((s) => own.has(s.key) || touched.has(s.key))) return false;
    for (const s of sets) touched.add(s.key);
    changes.push({ id, sets, why });
    return true;
  };
  // minutes moved between tones and cards: the whole move or none of it
  const moveTone = (id, by, why) => {
    const [lo, hi] = LIMITS.tone_min;
    const to = settings.tone_min + by;
    if (to < lo || to > hi || settings.budget_min - by < LIMITS.budget_min[0]) return false;
    return change(id, [['tone_min', by], ['budget_min', -by]], why);
  };

  const { listen, listen28, say28, tone } = m;
  // two cuts for forgetting within 8 weeks, not undone, that did not lift his recall: fewer new words is not the cure, so stop there
  const cuts = tunes.filter((e) => addDays(e.payload.week, 56) > week && e.payload.m.listen.rate < 0.80
    && e.payload.changes.some((c) => c.id === 'new_down') && !undone(e, log).has('new_down')).slice(-2);
  const futile = cuts.length === 2 && listen.rate < cuts[0].payload.m.listen.rate + 0.03;
  const forgets = listen.n >= 50 && listen.rate < 0.80 && !futile;
  const behind = m.late_days >= 3;
  if (forgets || behind) {
    change('new_down', [['new_per_day', -3]], forgets ? `you remembered ${pc(listen.rate)} last week` : `reviews ran late on ${m.late_days} days`);
  }
  if (say28.n >= 40 && say28.rate < 0.70 && listen28.n >= 40 && listen28.rate > 0.85 && !recent('say_up')) {
    // a lane he does not fill has no room for more: then there is nothing to change
    if (settings.recall_per_day > 0 && m.said_a_day >= 0.8 * settings.recall_per_day) {
      change('say_up', [['recall_per_day', 2]], `you understand ${pc(listen28.rate)} but can say ${pc(say28.rate)}`);
    }
  }
  if (tone && tone.n >= 100) {
    if (tone.rate < 0.75 && !recent('tone_up')) moveTone('tone_up', 3, `tone level ${tone.level} is at ${pc(tone.rate)}`);
    else if (tone.rate >= 0.85 && settings.tone_min >= base('tone_min') + 3 && !recent('tone_up')) {
      moveTone('tone_back', -3, `tone level ${tone.level} is up to ${pc(tone.rate)}`);
    }
  }
  if (say28.n >= 40 && say28.rate >= 0.85 && settings.recall_per_day >= base('recall_per_day') + 2 && !recent('say_up')) {
    change('say_back', [['recall_per_day', -2]], `you can say ${pc(say28.rate)}`);
  }
  // more new words only when he uses up the ones he gets, has time left and nothing ran late
  // (the first two weeks look easy: the repeats of those words are still to come)
  const first = real.reduce((a, r) => Math.min(a, r.ts), now);
  const settled = dayKey(first) <= addDays(week, -14);
  const room = settled && m.late_days === 0 && m.minutes <= 0.85 * settings.budget_min && settings.new_per_day > 0
    && m.new_a_day >= 0.8 * settings.new_per_day;
  const below = settings.new_per_day < base('new_per_day');
  if (room && ((listen.n >= 100 && listen.rate > 0.92) || (below && listen.n >= 50 && listen.rate >= 0.87))) {
    const step = below ? Math.min(2, base('new_per_day') - settings.new_per_day) : 2;
    change('new_up', [['new_per_day', listen.rate > 0.92 ? 2 : step]], `you remembered ${pc(listen.rate)}, with time to spare`);
  }

  const advice = [];
  const probes = byTime(events.filter((e) => e.type === 'probe' && e.payload.n >= 10 && e.payload.day < week));
  const last = probes.slice(-4);
  if (last.length === 4 && last.every((e) => e.payload.band === last[0].payload.band)
    && addDays(last[0].payload.day, 21) <= last[3].payload.day && last[3].payload.day >= from) {
    const r = last.map((e) => e.payload.known / e.payload.n);
    if (r[2] + r[3] <= r[0] + r[1]) advice.push('Your listening probe has been flat for 3 weeks. Add a Chinese show or podcast most days.');
  }
  return { week, changes, advice, m };
}

export function tuneEvents(tune, { id, device, ts }) {
  const ref = id();
  const head = { id: ref, device, ts, type: 'tune', payload: tune };
  return [head, ...tune.changes.flatMap((c) => c.sets.map((s) => ({
    id: id(), device, ts, type: 'settings', payload: { key: s.key, value: s.to, from: s.from, by: 'tune', ref, change: c.id },
  })))];
}

export const undone = (ev, events) => new Set(events
  .filter((e) => e.type === 'settings' && e.payload.by === 'undo' && e.payload.ref === ev.id).map((e) => e.payload.change));

export function goal({ now, items, cards, events }) {
  const today = dayKey(now);
  const words = new Set(items.filter((i) => i.kind === 'word').map((i) => i.id));
  const met = new Set(cards.filter((c) => c.type === 'L1' && words.has(c.item_id)).map((c) => c.item_id)).size;
  const daysLeft = Math.max(0, Math.round((Date.parse(GOAL.date) - Date.parse(today)) / DAY));
  const intro = byTime(events.filter((e) => e.type === 'introduce' && !e.payload.seed && !e.payload.probable));
  // each word once, on the day it was first met
  const known = new Set(events.filter((e) => e.type === 'introduce' && (e.payload.seed || e.payload.probable)).map((e) => e.payload.item_id));
  const firsts = intro.filter((e) => words.has(e.payload.item_id) && !known.has(e.payload.item_id) && known.add(e.payload.item_id));
  let pace = null;
  if (intro.length) {
    const span = Math.min(14, Math.round((Date.parse(today) - Date.parse(dayKey(intro[0].ts))) / DAY));
    const from = addDays(today, -span); // whole days before today
    if (span >= 7) {
      pace = firsts.filter((e) => e.ts > now - 16 * DAY).map((e) => dayKey(e.ts)).filter((d) => d >= from && d < today).length / span;
    }
  }
  const check = byTime(events.filter((e) => e.type === 'level' && e.payload.est !== null)).pop();
  return {
    words: met, target: GOAL.words, date: GOAL.date, daysLeft, pace,
    projected: pace === null ? null : Math.round(met + pace * daysLeft),
    level: check ? { day: check.payload.day, est: check.payload.est } : null,
  };
}
