// ladder.js - the card ladder rules (design 8.1). Pure and table-driven: no DOM, store or clock (the load sim uses it).
// Rungs L1..L4 (R, the reading card, is not a rung). `reviews` = one item's review rows in (ts, device, seq) order;
// synthetic seed rows are ignored everywhere. Every rule reads the ACTIVE card of a rung (not suspended, highest @vN).
// API:
//   RUNGS, RULES, MATURE_S, LEECH
//   versionOf(cardId) -> N of '@vN', else 1
//   activeCards(cards) -> {L1?, L2?, L3?, L4?}
//   rungsFor(item) -> rung types (correction: L1 + L3; grammar `g:` drill: L3 only)
//   eligible(item, {seeded}) -> boolean     seeds and probables climb only when mined, a false friend,
//                                           freq_rank <= 500 or gemini_named
//   holds(reviews, active) -> Set of held rung types (derived, never an event). State is per rung TYPE across all card
//                                           versions (v1, @v2): an Again on any version of rung k holds every rung above
//                                           k until a Good/Easy on rung k's ACTIVE card; a leech never releases a hold.
//                                           Two consecutive L4 ratings Again (any version) block L4; the block ends only
//                                           with a Good/Easy on the active L3 card. An L3 Good does not reset the L4
//                                           streak while L4 is not yet blocked.
//   heldCardIds(reviews, cards) -> Set      the card ids of one item that holds() holds
//   rebuilding(cards) -> boolean            a suspended rung card without its next version yet (status 'rebuild')
//   unlockable({item, cards, reviews, seeded, has?}) -> the rung to unlock next, or null
//                                           has: {L2?, L3?, L4?} false = no content to serve it with
//   mature(cards) -> boolean                stats label: every unlocked rung card has s >= 21
//   isLeech(post) -> boolean;  secondLeech(cardId) -> boolean (the card is already a rebuild)
//   lapsePattern(ratings) -> boolean        >= 2 Again in the last 5 L1 ratings: the tone-block pool (no tag fail)
import { isCorrection } from './intake.js';

export const RUNGS = ['L1', 'L2', 'L3', 'L4'];
export const MATURE_S = 21;
export const LEECH = { lapses: 6, softLapses: 4, softS: 3 };
export const ELIGIBLE_RANK = 500;
export const LAPSE_WINDOW = 5;
export const LAPSE_AGAIN = 2;
// minimum FSRS stability (days) of the lower rungs; `lastReal`: that many real L1 ratings, none of them Again
export const RULES = {
  L2: { s: { L1: 4 }, lastReal: 2 },
  L3: { s: { L2: 10, L1: 4 }, correction: { L1: 4 }, grammar: {} },
  L4: { s: { L3: 21 } },
};

export const versionOf = (cardId) => Number((/@v(\d+)$/.exec(cardId) || [0, 1])[1]);

export function activeCards(cards) {
  const out = {};
  for (const c of cards) {
    if (c.suspended || !RUNGS.includes(c.type)) continue;
    if (!out[c.type] || versionOf(c.id) > versionOf(out[c.type].id)) out[c.type] = c;
  }
  return out;
}

const isGrammar = (item) => item.kind === 'grammar';

export function rungsFor(item) {
  if (isGrammar(item)) return ['L3'];
  return isCorrection(item) ? ['L1', 'L3'] : RUNGS;
}

export function eligible(item, { seeded = false } = {}) {
  if (!seeded || isCorrection(item) || isGrammar(item)) return true;
  return item.source === 'mined' || item.source === 'gemini' || !!item.false_friend || !!item.gemini_named
    || (item.freq_rank != null && item.freq_rank <= ELIGIBLE_RANK);
}

export function holds(reviews, active) {
  const again = {};
  let streak = 0; let blocked = false;
  for (const r of reviews) {
    if (r.synthetic || !RUNGS.includes(r.type)) continue;
    const current = !!active[r.type] && active[r.type].id === r.card_id; // only this one can release
    if (r.rating === 1) again[r.type] = true;
    else if (r.rating >= 3 && current) again[r.type] = false;
    if (r.type === 'L4') {
      streak = r.rating === 1 ? streak + 1 : 0;
      if (streak >= 2) blocked = true;
    } else if (r.type === 'L3' && r.rating >= 3 && current && blocked) { streak = 0; blocked = false; }
  }
  const out = new Set();
  let below = false;
  for (const type of RUNGS) {
    if (below) out.add(type);
    if (again[type]) below = true;
  }
  if (blocked) out.add('L4');
  return out;
}

export function heldCardIds(reviews, cards) {
  const active = activeCards(cards);
  const held = holds(reviews, active);
  return new Set(Object.values(active).filter((c) => held.has(c.type)).map((c) => c.id));
}

export function rebuilding(cards) {
  const active = activeCards(cards);
  return cards.some((c) => c.suspended && RUNGS.includes(c.type) && !active[c.type]);
}

export function unlockable({ item, cards, reviews, seeded = false, has = {} }) {
  if (item.status === 'suspended' || item.status === 'probable' || !eligible(item, { seeded })) return null;
  const active = activeCards(cards);
  const held = holds(reviews, active);
  const unlocked = new Set(cards.map((c) => c.type)); // unlocked rungs stay unlocked, suspended or not
  for (const type of rungsFor(item)) {
    const rule = RULES[type];
    if (!rule || unlocked.has(type) || held.has(type) || has[type] === false) continue;
    const need = (isGrammar(item) && rule.grammar) || (isCorrection(item) && rule.correction) || rule.s;
    if (!Object.entries(need).every(([k, s]) => active[k] && active[k].state.s >= s)) continue;
    if (rule.lastReal) {
      const last = reviews.filter((r) => !r.synthetic && active.L1 && r.card_id === active.L1.id).slice(-rule.lastReal);
      if (last.length < rule.lastReal || last.some((r) => r.rating === 1)) continue;
    }
    if (type === 'L4' && (item.status === 'rebuild' || rebuilding(cards))) continue;
    return type;
  }
  return null;
}

export function mature(cards) {
  const active = Object.values(activeCards(cards));
  return active.length > 0 && active.every((c) => c.state.s >= MATURE_S);
}

export const isLeech = (post) => post.lapses >= LEECH.lapses || (post.lapses >= LEECH.softLapses && post.s < LEECH.softS);
export const secondLeech = (cardId) => versionOf(cardId) > 1;
export const lapsePattern = (ratings) => ratings.slice(-LAPSE_WINDOW).filter((r) => r === 1).length >= LAPSE_AGAIN;
