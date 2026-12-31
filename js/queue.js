// queue.js - due selection, ordering, sibling burying, learn-ahead. API:
//   LEARN_AHEAD_MS = 60 s      a learning/relearning card is served at most this long before its due (S4 planner rule)
//   REVIEW_AHEAD_MS = 20 min   a review card (st 2) is eligible this long before its due; also the horizon of `waiting`
//   isLearnAhead(card, now) -> boolean       st 1|3 with due > now (within LEARN_AHEAD_MS once in the queue)
//   buildQueue({cards, items, now, shownItems?, focusTags?}) -> {queue, buried, waiting}
//     waiting: learning/relearning cards due in (now + 60 s, now + 20 min]: NOT served early; the session reports
//     mode 'wait' with {count, nextDueInMs} when only these remain.
//     cards: array|Map|iterable of card; items: Map|array|object by id;
//     shownItems: Map item_id->card_id (or plain object); a Set/array of item ids buries every card of those items;
//     queue/buried entries are {card, lane:'due', r}.
// Planner check (A4): the old 20 min learn-ahead collapsed learning steps at session end (a Good on the 10 m step came
// back 1 s later). Now only the 60 s window above is served early; the rest waits (spec queue.js 2).
// Planner check: the spec says both "returns an ordered array" and "Returns {queue, buried}"; this returns the object.
import { retrievability } from './sched.js';

export const LEARN_AHEAD_MS = 60 * 1000;
export const REVIEW_AHEAD_MS = 20 * 60 * 1000;

export function isLearnAhead(card, now) {
  return (card.state.st === 1 || card.state.st === 3) && card.state.due > now;
}

function asArray(x) {
  if (!x) return [];
  if (Array.isArray(x)) return x;
  if (x instanceof Map) return [...x.values()];
  return [...x];
}

function itemLookup(items) {
  if (items instanceof Map) return (id) => items.get(id);
  if (Array.isArray(items)) { const m = new Map(items.map((i) => [i.id, i])); return (id) => m.get(id); }
  return (id) => (items || {})[id];
}

function shownLookup(s) {
  if (!s) return () => undefined;
  if (s instanceof Map) return (id) => (s.has(id) ? (s.get(id) ?? true) : undefined);
  if (s instanceof Set) return (id) => (s.has(id) ? true : undefined);
  if (Array.isArray(s)) { const set = new Set(s); return (id) => (set.has(id) ? true : undefined); }
  return (id) => (id in s ? (s[id] ?? true) : undefined);
}

export function buildQueue({ cards, items, now, shownItems = null, focusTags = [] }) {
  const itemOf = itemLookup(items);
  const shown = shownLookup(shownItems);
  const focus = new Set(focusTags || []);
  const reviewHorizon = now + REVIEW_AHEAD_MS;
  const learnHorizon = now + LEARN_AHEAD_MS;

  const elig = [];
  for (const card of asArray(cards)) {
    if (card.state.st === 0 || card.suspended || card.held) continue;
    const item = itemOf(card.item_id);
    if (!item || item.status === 'suspended') continue;
    if (item.kind === 'grammar' && card.type !== 'L3') continue; // tag-drill items (g:*) are L3 clozes only
    if (card.state.due > reviewHorizon) continue;
    const r = retrievability(card.state, now);
    const ahead = isLearnAhead(card, now);
    const learning = card.state.st === 1 || card.state.st === 3;
    const rank = learning && card.state.due > learnHorizon ? 3 : ahead ? 2 : learning ? 0 : 1;
    const tags = item.tags || [];
    const isFocus = rank === 1 && focus.size > 0 && tags.some((t) => focus.has(t));
    elig.push({ card, lane: 'due', r, rank, isFocus, bucket: Math.floor(r / 0.05) });
  }

  const cmp = (a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.rank === 1) {
      if (a.bucket !== b.bucket) return a.bucket - b.bucket;
      if (a.isFocus !== b.isFocus) return a.isFocus ? -1 : 1;
      if (a.r !== b.r) return a.r - b.r;
    }
    if (a.card.state.due !== b.card.state.due) return a.card.state.due - b.card.state.due;
    return a.card.id < b.card.id ? -1 : a.card.id > b.card.id ? 1 : 0;
  };
  elig.sort(cmp);

  // Sibling burying: one card per item.
  const byItem = new Map();
  for (const e of elig) {
    if (!byItem.has(e.card.item_id)) byItem.set(e.card.item_id, []);
    byItem.get(e.card.item_id).push(e);
  }
  const keep = new Set();
  const buriedSet = new Set();
  for (const [itemId, list] of byItem) {
    const sh = shown(itemId);
    if (sh !== undefined) {
      // reviewed this session: only the same card (learning steps repeating) stays
      for (const e of list) (typeof sh === 'string' && e.card.id === sh ? keep : buriedSet).add(e);
    } else {
      // S13: a recall card (W) yields to the item's other cards. Failed daily it would be due daily, and the
      // listening review of the very word he forgets would never come back.
      const others = list.filter((e) => e.card.type !== 'W');
      const pool = others.length ? others : list;
      let best = pool[0];
      for (const e of pool) if (e.r < best.r) best = e;
      for (const e of list) (e === best ? keep : buriedSet).add(e);
    }
  }
  const strip = (e) => ({ card: e.card, lane: 'due', r: e.r });
  return {
    queue: elig.filter((e) => keep.has(e) && e.rank < 3).map(strip),
    buried: elig.filter((e) => buriedSet.has(e)).map(strip),
    waiting: elig.filter((e) => keep.has(e) && e.rank === 3).map(strip),
  };
}
