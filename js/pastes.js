// pastes.js - save, list and purge pasted tutor summaries (S8, design 12.2 / 12.4). No DOM. API:
//   applied(parsed, items, cards?) -> {ready:[{id, hanzi}], waiting:[hanzi], studying:[hanzi]}
//        studying = a word item that has a card or is suspended or probable (not promised as first); ready = another word
//        item with base audio (the next session serves it first); waiting = everything else
//   findDuplicate(store, text) -> Promise<{id, day} | null>   a saved paste with the same intake.normalizeRaw text
//   correctionLists(mistakes) -> {cards:[line], none:[line]}   only a `right` with Chinese characters gets a card
//   PURGE_NOTE                              the sentences of the purge confirmation about what stays
//   savePaste(store, {text, device, savedAnyway?, now?, rand?}) -> Promise<{event, ready, waiting, quick}>
//        one `intake` event {intake_id (= the event id), raw_text, parsed, warned[], saved_anyway}; sync sends it as its
//        own up/ file. quick = intake.quickWords, only when the text has no block. Refreshes tag_stats.
//   listPastes(store) -> Promise<[{id, ts, day, first, text, parsed}]>    newest first
//   topMistakes(events, now) -> [mistake]      TOP lines of today's pastes ("For Gemini today"; S10 builds the rest)
//   geminiText({intakeEvents, focus, reviews, items, now}) -> "For Gemini today" plain text ('' when there is nothing):
//        today's TOP mistakes, the weak focus tags, and up to 10 words with an Again in the last 3 study days
//   purgePaste(store, intakeId, {tombstone?, device, now?, rand?}) -> Promise
//        deletes the intake event and its outbox entry, writes purge {intake_id, tombstone_derived}; with tombstone,
//        this paste's correction sentences already on the phone are buried too (the laptop does the rest) and their
//        clip ids join meta `purged_clips`. Resolves to {clips}: the ids the caller must drop from the live audio.
import { parse, privacyHits, hitKinds, lexiconOf, quickWords, hasHan, normalizeRaw } from './intake.js';
import { foldStatus, applyStatus } from './fold.js';
import { isCorrection } from './intake.js';
import { refreshTagStats } from './tags.js';
import { purgeIntake } from './sync.js';
import { dayKey, dayStart } from './day.js';
import { uuidv7, defaultRand } from './util.js';

export function applied(parsed, items, cards = []) {
  const carded = new Set(cards.map((c) => c.item_id));
  const studied = new Set();
  const have = new Map();
  for (const i of items) {
    if (i.kind !== 'word') continue;
    if (carded.has(i.id) || i.status === 'suspended' || i.status === 'probable') studied.add(i.hanzi);
    else if (i.clip_ok === true && i.clips && i.clips.v1) have.set(i.hanzi, i);
  }
  const ready = [];
  const waiting = [];
  const studying = [];
  for (const hanzi of new Set(parsed.words.map((w) => w.hanzi))) {
    const item = have.get(hanzi);
    if (studied.has(hanzi)) studying.push(hanzi);
    else if (item) ready.push({ id: item.id, hanzi });
    else waiting.push(hanzi);
  }
  return { ready, waiting, studying };
}

export async function findDuplicate(store, text) {
  const raw = normalizeRaw(text);
  const e = (await store.eventsByType('intake')).find((x) => normalizeRaw(x.payload.raw_text) === raw);
  return e ? { id: e.id, day: dayKey(e.ts) } : null;
}

export const PURGE_NOTE = 'Exports you saved earlier are not changed. The spoken audio of derived cards stays inside '
  + 'encrypted audio packs.';

export async function savePaste(store, { text, device, savedAnyway = false, now = Date.now, rand = defaultRand }) {
  const ts = now();
  const id = uuidv7(ts, rand);
  const parsed = parse(text);
  const items = await store.allItems();
  const event = {
    id, device, ts, type: 'intake',
    payload: { intake_id: id, raw_text: text, parsed, warned: hitKinds(privacyHits(text, lexiconOf(items))), saved_anyway: savedAnyway },
  };
  await store.appendEvent(event);
  await refreshTagStats(store, ts);
  const status = foldStatus((await Promise.all(['introduce', 'probable', 'status'].map((t) => store.eventsByType(t)))).flat());
  const current = items.map((i) => applyStatus(i, status.get(i.id)));
  return { event, ...applied(parsed, current, await store.allCards()), quick: parsed.block ? [] : quickWords(text, items) };
}

const firstLine = (text) => (String(text).split(/\r\n|\r|\n/).find((l) => l.trim()) || '').trim().slice(0, 60);

export async function listPastes(store) {
  return (await store.eventsByType('intake')).reverse().map((e) => ({
    id: e.id, ts: e.ts, day: dayKey(e.ts), first: firstLine(e.payload.raw_text || ''),
    text: e.payload.raw_text || '', parsed: e.payload.parsed || { words: [], mistakes: [] },
  }));
}

export function topMistakes(events, now) {
  const today = dayKey(now);
  const texts = new Map(events.filter((e) => dayKey(e.ts) === today).map((e) => [normalizeRaw(e.payload.raw_text) || e.id, e]));
  return [...texts.values()].flatMap((e) => ((e.payload.parsed && e.payload.parsed.mistakes) || []).filter((m) => m.top));
}

const mistakeLine = (m) => `${m.wrong ? m.wrong + ' \u2192 ' : ''}${m.right}`;

export const RECENT_DAYS = 3;
export const RECENT_WORDS = 10;
const tagWords = (tag) => tag.replace('tone.pair.', 'tone pair ').replace('tone.single.', 'tone ');

// Planner check: "recent" = an Again today or on the two study days before; weak tags = the session's focus tags (<= 2).
export function geminiText({ intakeEvents = [], focus = [], reviews = [], items = [], now }) {
  const since = dayStart(now) - (RECENT_DAYS - 1) * 86400000;
  const byId = new Map(items.map((i) => [i.id, i]));
  const words = new Map();
  for (const r of reviews.slice().sort((a, b) => b.ts - a.ts)) {
    if (words.size >= RECENT_WORDS) break;
    const item = byId.get(r.item_id);
    if (r.synthetic || r.rating !== 1 || r.ts < since || !item || !item.hanzi || isCorrection(item)) continue;
    words.set(item.id, `${item.hanzi}${item.pinyin_marks ? ' ' + item.pinyin_marks : ''}`);
  }
  const lines = [];
  const top = topMistakes(intakeEvents, now);
  if (top.length) lines.push('Mistakes: ' + top.map(mistakeLine).join('; '));
  if (focus.length) lines.push('Weak: ' + focus.map(tagWords).join(', '));
  if (words.size) lines.push('Words: ' + [...words.values()].join(', '));
  return lines.length ? ['For Gemini today', ...lines].join('\n') : '';
}
export function correctionLists(mistakes) {
  return {
    cards: mistakes.filter((m) => hasHan(m.right)).map(mistakeLine),
    none: mistakes.filter((m) => !hasHan(m.right)).map((m) => `${mistakeLine(m)} (no card: needs Chinese characters)`),
  };
}

// the laptop normalizes punctuation and spaces before it builds a card, so compare without them
const bare = (s) => String(s ?? '').normalize('NFKC').replace(/[\s\p{P}]/gu, '');
const same = (a, b) => !!bare(a) && bare(a) === bare(b);

export async function purgePaste(store, intakeId, { tombstone = false, device, now = Date.now, rand = defaultRand }) {
  const ts = now();
  const old = (await store.eventsByType('intake')).find((e) => e.id === intakeId);
  const clips = new Set();
  if (tombstone && old) {
    const made = (old.payload.parsed && old.payload.parsed.mistakes) || [];
    const derived = (await store.allSentences()).filter((s) => s.kind === 'correction'
      && made.some((m) => same(m.right, s.zh) || same(m.wrong, s.wrong_text)));
    if (derived.length) {
      for (const s of derived) {
        const item = s.item_id ? await store.getItem(s.item_id) : null;
        const c = (item && item.clips) || {};
        for (const id of [s.clip, s.clip_slow, s.clip_fast, s.clip_other, c.v1, c.v1_slow, c.other]) if (id) clips.add(id);
      }
      await store.setMeta('purged_clips', [...new Set([...((await store.getMeta('purged_clips')) || []), ...clips])]);
      await store.putSentences(derived.map((s) => ({
        id: s.id, item_id: s.item_id, rev: s.rev || 0, tombstoned: true, deleted: true,
      })));
    }
  }
  await purgeIntake(store, intakeId, {
    id: uuidv7(ts, rand), device, ts, type: 'purge', payload: { intake_id: intakeId, tombstone_derived: !!tombstone },
  });
  await refreshTagStats(store, ts);
  return { clips: [...clips] };
}
