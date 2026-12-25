// fold.js - rebuild the card cache from review_log + events (`introduce`, `unlock`, `ja_unknown`, `leech`) + bundle deltas.
// S9 event shapes (srs_core/fold.py and ingest must match):
//   ja_unknown {item_id, chars?, card_id?}   "didn't recognize a character". `card_id` ('<item>#R') is present only when
//                                            the tap creates the reading card (a kanji `variant` without one): an event
//                                            carrying it creates that card exactly like `introduce` / `unlock`.
//   ff_reject  {item_id}                     "not a false friend": no card effect; the item loses `false_friend` and the
//                                            tag lex.false_friend
//   A `new`-kanji item gets its R card from an ordinary `unlock` {item_id, card_id, type:'R'} beside its `introduce`.
// S10 event shapes (srs_core/fold.py and ingest must match; rules in web/js/ladder.js):
//   unlock {item_id, card_id, type}          type 'L2'|'L3'|'L4' (or 'R'); card_id '<item>#<type>'. Written with the
//                                            card's first rating, in the same commit; its ts is when the card was shown.
//   leech  {item_id, card_id, lapses}        written with the Again that crossed the line (lapses >= 6, or >= 4 with
//                                            s < 3): that card is suspended. A card_id ending '@vN' (a rebuilt card)
//                                            is a second leech: the item's status becomes 'suspended'. A first leech
//                                            changes no status: the item is in 'rebuild' while a suspended rung card has
//                                            no next version. The laptop creates '<item>#<type>@v2' with a New state
//                                            delta.
//   tone_trial (S6 shape) with context 'l2', item_id, wrong_syllables, tags, fail_tags, voice: an L2 pick.
//   Review rows: type 'L2'|'L3'|'L4'|'R', lane 'unlock' for a card's first rating; answer = what he picked or typed.
//   Holds are derived, never events (ladder.holds): foldCards gives held:false; the golden file lists held card ids.
// API:
//   readingUnlock(item_id, {id, device, ts}) -> the `unlock` event of an item's R card
//   foldStatus(events) -> Map item_id -> {status?, needs_l0?, hint?, ff_rejected?}   from `probable` / `status` /
//     `seed_hint` / `ff_reject` / `introduce` events. needs_l0 is set by a status event and cleared by a later non-seed, non-probable introduce.
//   applyStatus(item, folded) -> the item with status / needs_l0 / seed_hint / ff_reject applied (a laptop 'suspended' wins)
//   foldCards({reviews, events, deltas}) -> Map card_id -> card
//     card = {id, item_id, type, state, state_t, unlocked_at, suspended, held:false}   suspended by a `leech`
//   Input order never matters: a row wins by max (ts, device, seq); a delta wins when its state_t is larger.
// Planner check: a card is also created from a review row or a delta for an unknown card (id '<item>#<type>'),
// so laptop-side seeds without an `introduce` event still fold; `introduce` / `unlock` are the normal creators.
import { versionOf } from './ladder.js';

function parseId(id) {
  const k = id.lastIndexOf('#');
  return { item_id: id.slice(0, k), type: id.slice(k + 1).split('@')[0] };
}

const CARD_EVENTS = ['introduce', 'unlock', 'ja_unknown'];
const STATUS_EVENTS = ['probable', 'status', 'seed_hint', 'ff_reject', 'introduce', 'leech'];

export function readingUnlock(itemId, { id, device, ts }) {
  return { id, device, ts, type: 'unlock', payload: { item_id: itemId, card_id: `${itemId}#R`, type: 'R' } };
}

const keyLess = (a, b) => (a.ts !== b.ts ? a.ts < b.ts : a.device !== b.device ? a.device < b.device : (a.seq || 0) < (b.seq || 0));

export function foldStatus(events = []) {
  const out = new Map();
  const sorted = events.slice().sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const e of sorted) {
    const p = e.payload || {};
    if (!p.item_id || !STATUS_EVENTS.includes(e.type)) continue;
    const r = out.get(p.item_id) || {};
    if (e.type === 'probable') r.status = 'probable';
    else if (e.type === 'status') { r.status = p.status; r.needs_l0 = !!p.needs_l0; }
    else if (e.type === 'seed_hint') r.hint = p.hint;
    else if (e.type === 'ff_reject') r.ff_rejected = true;
    else if (e.type === 'leech') { if (versionOf(p.card_id || '') > 1) r.status = 'suspended'; }
    else if (!p.seed && !p.probable) r.needs_l0 = false;
    out.set(p.item_id, r);
  }
  return out;
}

export function applyStatus(item, folded) {
  if (!folded) return item;
  const out = { ...item };
  if (folded.status && item.status !== 'suspended') out.status = folded.status;
  if (folded.needs_l0) out.needs_l0 = true;
  if (folded.hint) out.seed_hint = folded.hint;
  if (folded.ff_rejected) {
    out.false_friend = null;
    out.tags = (item.tags || []).filter((t) => t !== 'lex.false_friend');
  }
  return out;
}

export function foldCards({ reviews = [], events = [], deltas = [] } = {}) {
  const out = new Map();
  const ensure = (id, itemId, type, at) => {
    let c = out.get(id);
    if (!c) {
      const p = parseId(id);
      c = {
        id, item_id: itemId || p.item_id, type: type || p.type,
        state: { st: 0, step: 0, s: 0, d: 0, due: at, last: null, reps: 0, lapses: 0 },
        state_t: at, unlocked_at: at, suspended: false, held: false,
        _k: null,
      };
      out.set(id, c);
    } else if (at < c.unlocked_at) {
      c.unlocked_at = at;
    }
    return c;
  };
  for (const e of events) {
    if (CARD_EVENTS.includes(e.type) && e.payload && e.payload.card_id) {
      const c = ensure(e.payload.card_id, e.payload.item_id, null, e.ts);
      if (e.ts < c.state_t && c._k === null) { c.state_t = e.ts; c.state.due = e.ts; } // earliest event wins, any order
    }
  }
  for (const r of reviews) {
    const c = ensure(r.card_id, r.item_id, r.type, r.ts);
    if (c._k === null || keyLess(c._k, r)) {
      c._k = { ts: r.ts, device: r.device, seq: r.seq };
      c.state = r.post;
      c.state_t = r.ts;
    }
  }
  // Planner check (speed only): one copy of each winning state, not one of every row that was newest for a while
  for (const c of out.values()) if (c._k !== null) c.state = JSON.parse(JSON.stringify(c.state));
  for (const d of deltas) {
    const c = ensure(d.card_id, null, null, d.state_t);
    if (d.state_t > c.state_t || (c._k === null && d.state_t >= c.state_t)) {
      c.state = JSON.parse(JSON.stringify(d.state));
      c.state_t = d.state_t;
    }
  }
  for (const e of events) {
    const c = e.type === 'leech' && e.payload && out.get(e.payload.card_id);
    if (c) c.suspended = true;
  }
  for (const c of out.values()) delete c._k;
  return out;
}
