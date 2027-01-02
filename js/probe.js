// probe.js - the Sunday listening probe, the 14-day transfer check and the HSK mock form (S11_spec items 7-9). Pure.
// A transfer check takes the words (and each word's holdout sentence) asked least recently, never-asked first.
// An offer is only good on the study day it was built for (offer.day).
// Both checks only ever write one event (`probe` / `transfer`): no card, no review row, no FSRS state, so nothing
// here reaches the budget or the new-word count. Laptop fold and ingest ignore / keep them as ordinary events.
//   currentBand(items, studied) -> 0..6     highest HSK level with >= 60% of its words studied (0: none)
//   nextBand(band) -> 1..6
//   probeOffer({now, items, studied, playable, events, skipped}) -> {kind:'probe', day, band, list:[{item, clip}]} | null
//   transferOffer({now, items, cards, sentences, reviews, events, playable, skipped}) ->
//        {kind:'transfer', day, list:[{item, sentence, clip}]} | null
//   levelOffer({now, items, playable, events, skipped}) -> {kind:'level', day, sizes, list:[{item, clip, band}]} | null
//        S18: 10 words of each HSK band 1-4, studied or not, one band after another; offered every 28 days
//   checkEvent(offer, answers[boolean], {id, device, ts}) -> the event; answers may stop short of the list
//   mockPayload({level, listening, reading, total, date}) -> payload | null   (strings from the form; blank total = sum)
import { dayKey, weekday } from './day.js';

export const CHECK_SIZE = 20;
export const BAND_SHARE = 0.6;
export const TRANSFER_EVERY = 14;
export const TRANSFER_MIN = 5;
export const TRANSFER_S = 4;
export const MAX_BAND = 6;
export const LEVEL_EVERY = 28;
export const LEVEL_BANDS = [1, 2, 3, 4];
export const LEVEL_EACH = 10;
export const LEVEL_MIN = 5; // fewer answers in a band say nothing about it

function seeded(text) {
  let a = 2166136261;
  for (const c of text) a = Math.imul(a ^ c.codePointAt(0), 16777619);
  a >>>= 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// the same day always gives the same order, whatever order the rows were read in
function shuffled(list, key, rand) {
  const out = list.slice().sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

export function currentBand(items, studied) {
  let band = 0;
  for (let level = 1; level <= MAX_BAND; level++) {
    const words = items.filter((i) => i.kind === 'word' && i.hsk_new === level);
    if (words.length && words.filter((i) => studied.has(i.id)).length / words.length >= BAND_SHARE) band = level;
  }
  return band;
}

export const nextBand = (band) => Math.min(band + 1, MAX_BAND);

export function probeOffer({ now, items, studied, playable, events = [], skipped = null }) {
  const day = dayKey(now);
  if (weekday(now) !== 0 || skipped === day) return null;
  if (events.some((e) => e.type === 'probe' && e.payload.day === day)) return null;
  const band = nextBand(currentBand(items, studied));
  const pool = items.filter((i) => i.kind === 'word' && i.hsk_new === band && !studied.has(i.id)
    && i.status !== 'probable' && i.status !== 'suspended' && i.clips && i.clips.v1 && playable(i.clips.v1));
  const list = shuffled(pool, (i) => i.id, seeded(`probe:${day}`)).slice(0, CHECK_SIZE)
    .map((item) => ({ item, clip: item.clips.v1 }));
  return list.length ? { kind: 'probe', day, band, list } : null;
}

export function transferOffer({
  now, items, cards, sentences, reviews, events = [], playable, skipped = null,
}) {
  const day = dayKey(now);
  if (skipped === day) return null;
  let first = null;
  const studyTimes = [
    ...reviews.filter((r) => !r.synthetic),
    ...events.filter((e) => e.type === 'introduce' && !e.payload.seed && !e.payload.probable),
  ];
  for (const x of studyTimes) if (first === null || x.ts < first) first = x.ts;
  if (first === null || daysBetween(dayKey(first), day) < TRANSFER_EVERY) return null;
  if (events.some((e) => e.type === 'transfer' && daysBetween(e.payload.day, day) < TRANSFER_EVERY)) return null;

  const flagged = new Set(events.filter((e) => e.type === 'flag').map((e) => e.payload.sentence_id));
  const known = new Set(cards.filter((c) => c.type === 'L1' && !c.suspended && c.state.s >= TRANSFER_S).map((c) => c.item_id));
  const held = new Map(); // item_id -> its usable holdout sentences
  for (const s of sentences) {
    if (!s.holdout || s.tombstoned || s.deleted || flagged.has(s.id) || !s.clip || !playable(s.clip)) continue;
    if (!held.has(s.item_id)) held.set(s.item_id, []);
    held.get(s.item_id).push(s);
  }
  // what earlier checks asked: id -> the last day it was asked (absent sorts first)
  const askedWord = new Map();
  const askedSentence = new Map();
  for (const e of events) {
    if (e.type !== 'transfer') continue;
    for (const [seen, ids] of [[askedWord, e.payload.ids], [askedSentence, e.payload.sentence_ids]]) {
      for (const id of ids || []) if (!(seen.get(id) >= e.payload.day)) seen.set(id, e.payload.day);
    }
  }
  // stable: ties keep the seeded order
  const oldest = (list, seen) => list.sort((a, b) => (seen.get(a.id) || '').localeCompare(seen.get(b.id) || ''));
  const rand = seeded(`transfer:${day}`);
  const pool = items.filter((i) => i.kind === 'word' && i.status !== 'suspended' && known.has(i.id) && held.has(i.id));
  const list = oldest(shuffled(pool, (i) => i.id, rand), askedWord).slice(0, CHECK_SIZE).map((item) => {
    const sentence = oldest(shuffled(held.get(item.id), (s) => s.id, rand), askedSentence)[0];
    return { item, sentence, clip: sentence.clip };
  });
  return list.length >= TRANSFER_MIN ? { kind: 'transfer', day, list } : null;
}

export function levelOffer({ now, items, playable, events = [], skipped = null }) {
  const day = dayKey(now);
  if (skipped && daysBetween(skipped, day) < 7) return null;
  // one stopped too early to give an estimate only waits until tomorrow
  if (events.some((e) => e.type === 'level' && daysBetween(e.payload.day, day) < (e.payload.est === null ? 1 : LEVEL_EVERY))) return null;
  const rand = seeded(`level:${day}`);
  const sizes = {};
  const picks = LEVEL_BANDS.map((band) => {
    const all = items.filter((i) => i.kind === 'word' && i.hsk_new === band);
    sizes[band] = all.length;
    return shuffled(all.filter((i) => i.status !== 'suspended' && i.clips && i.clips.v1 && playable(i.clips.v1)), (i) => i.id, rand)
      .slice(0, LEVEL_EACH).map((item) => ({ item, clip: item.clips.v1, band }));
  });
  if (picks.some((p) => p.length < LEVEL_EACH)) return null;
  const list = Array.from({ length: LEVEL_EACH }, (_, k) => picks.map((p) => p[k])).flat();
  return { kind: 'level', day, sizes, list };
}

function levelPayload(offer, answers, day) {
  const bands = LEVEL_BANDS.map((band) => {
    const got = answers.filter((_, k) => offer.list[k].band === band);
    return { band, n: got.length, known: got.filter(Boolean).length, size: offer.sizes[band] };
  });
  const est = bands.every((b) => b.n >= LEVEL_MIN) ? Math.round(bands.reduce((a, b) => a + (b.known / b.n) * b.size, 0)) : null;
  return { day, bands, est };
}

export function checkEvent(offer, answers, { id, device, ts }) {
  const n = answers.length;
  const known = answers.filter(Boolean).length;
  const day = dayKey(ts); // the study day it was answered on, not the day the offer was built
  if (offer.kind === 'level') return { id, device, ts, type: 'level', payload: levelPayload(offer, answers, day) };
  const asked = offer.list.slice(0, n);
  const payload = offer.kind === 'probe'
    ? { day, band: offer.band, n, known }
    : { day, n, known, ids: asked.map((x) => x.item.id), sentence_ids: asked.map((x) => x.sentence.id) };
  return { id, device, ts, type: offer.kind, payload };
}

export function mockPayload({ level, listening, reading, total, date }) {
  const int = (v) => (/^\d{1,3}$/.test(String(v).trim()) ? Number(v) : null);
  const l = int(level);
  const li = int(listening);
  const rd = int(reading);
  if (!(l >= 1 && l <= MAX_BAND) || li === null || rd === null) return null;
  const sum = String(total ?? '').trim() === '' ? li + rd : int(total);
  if (sum === null || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return null;
  return { level: l, listening: li, reading: rd, total: sum, date };
}
