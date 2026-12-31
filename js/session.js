// session.js - session state machine + hot path (design 7.1). API:
//   createSession({store, sched?=sched.js namespace, audio, now, settings?, device?='phone', appVer?='dev', rand?}) -> session
//   session.start() -> Promise<{due, dueMinutes, newToday, backlog, unsynced}>
//     A card that start() creates from the log or a delta takes its flag from meta `cards_suspended`.
//   session.current() -> {mode:'L0'|'L1'|'L2'|'L3'|'L4'|'R'|'wait'|'done', card, item, lane, clips:{v1,v1_slow,other} (audio.url results),
//                         sentence (row|null), sclips (sentences.cardClips ids), arrival (clip ids to play on arrival),
//                         revealed, prehighlight (1|2|3|null), previews ({1..4:{post,label}}|null), aids}
//   session.flag() -> {write}                 L1 with a sentence: `flag` event, hidden at once; the row keeps its
//                                             sentence_id (it was heard)
//   S9 (design 8.1, 11.2): introducing a kanji_class 'new' item also writes the `unlock` of its R card (same write).
//     R cards are served by the R screen (S10).
//   session.jaUnknown(chars?) -> {write}      L1 reveal: `ja_unknown` event; a 'variant' item gets its R card with it
//   session.ffReject() -> {write, previews}   `ff_reject` event; the item loses false_friend and the 0.92 class at once
//   current().ffBanner: show the contrast banner, once per item: only with no earlier L0, review or banner.
//     ffButton(cur) -> boolean: the reveal of a flagged item without the banner still offers "Not a false friend".
//     current().jaMarked: the button was used on this card.
//     mode 'wait' (A4): nothing is servable but learning/relearning cards are due within 20 min; the object also has
//     {count, nextDueInMs}. A learning card is served at most 60 s before its due, never earlier.
//   session.recheck() -> current()            re-evaluates a 'wait'/'done' state now (the Done screen's Continue button)
//   session.introduce() -> {next, write}      L0 -> event + card; L1 comes after >= 2 other cards. On an item flagged
//                                             needs_l0 (probable rated Hard/Again) the existing card keeps its state
//   Probable lane (S6, design 8.1): an item with status 'probable' is served as L1 with lane 'probable', no L0. Its
//     first rating writes introduce{probable:true} (unless it exists), status{active, needs_l0} and the row in one
//     store.commitBatch. Hard/Again -> the item's L0 is served (top of today's new items) before its next L1 step.
//   session.aid(kind)                         'replay'|'slow'|'word'|'other'|'english' (L1; L3 'english' = Show English)
//   session.commit(kind) -> {prehighlight, previews}   'got'|'unsure'|'none'|'show' (no pre-highlight: L4, R); any aid
//                                             caps at Hard. Works on every review mode (L1, L2, L3, L4, R).
//   S10 (rules: ladder.js; screen content: rungs.js):
//   session.answer(x) -> {correct, prehighlight, previews}   L2: option index; L3: option index, or the typed string.
//        Right = Good (Hard after an aid), wrong = Again. An L2 pick also writes a `tone_trial` (context 'l2') with the
//        rating. current(): L2 {options:{options, answer}}, L3 {cloze:{hidden, target, typed, options, masked}}, L4
//        {production:{prompt, models}}; after answer(): {correct, picked}. Only L3 plays on arrival.
//   S12: meta `duo` is read at start() (budget.newCandidates). settings.weak_rank (when given): 'listening' above
//        'reading' puts the rung unlocks before the New R cards; 'words' first fills due + new before any unlock.
//        The kind listed second still gets 2 of the day's unlock slots (R, or L2/L3). `duo` also limits the probables.
//   Lane iv: a rung unlocks (lane 'unlock') when budget and caps allow. Its `unlock` event and card are written with the
//        first rating. New R cards share the lane. An item reviewed or introduced today unlocks nothing.
//        A rebuilt '@vN' card (New, from a laptop delta) waits in the same lane and counts against the same caps.
//   L4 is unlocked and served only with at least one playable model clip.
//   Holds are derived from the log (card.held, in memory only; stored cards keep held:false). A leech writes `leech`
//        and suspends the card with the rating (a rebuilt '@vN' card: the item too).
//   session.grade(rating 1..4) -> {next, write}        hot path: sync until the store write is issued
//     One store.commitReview(row, card) call = one atomic write (B1). The rating is computed at the SAME timestamp the
//     button labels used (commit time, stored on cur.previewT); that timestamp is also the row's `ts` (A1).
//   session.summary() -> {reviews, minutes, pctPass, pending, failed, clock_skew}
//   session.reconciled() -> number of cards rewritten from the log by start() (log wins over the cache; B1)
//   Budget: every re-plan passes planDay `pendingSec`, the time still owed today by cards already started (pendingSec()).
//   session.plan() -> last planDay result;  session.settings (live);  session.updateSetting(key, value) -> Promise
//   VOICE_V1 = 'zh-CN-XiaoxiaoNeural'
// Planner check: lane is 'new' when the rated card is still New (first rating), else 'due'. A New card left over from
// an earlier session (introduced, never rated) is served AFTER the due reviews and before new items (A5).
// Planner check (A6): if now <= card.state_t the effective time is state_t + 1 ms (strictly later, so the fold's
// (ts, device, seq) order always agrees with the cache); counted in summary().clock_skew.
// Planner check (A2): day counters live in a per-dayKey ledger filled from the store at start() and added to during
// the session; a rollover mid-session switches ledger entry. Rows other tabs write for the new day are not seen.
// Planner check: aid 'word' only caps the pre-highlight (no review-row field exists for it).
// Planner check (S10): an L2/L3/L4 card with nothing to show (no sentence, no item.production) is neither unlocked nor
// served. Lane iv order: New R first (else the ladder's 15 would starve it), then rebuilt '@vN' cards (lowest rung
// first), then new rungs HIGHEST first, each by frequency. Lowest-first starved L3 / L4 for the whole 56-day sim: the
// hundreds of waiting L2 unlocks took every slot the budget left.
// Planner check (S10): L4 <= 3 counts distinct L4 cards a study day, due ones included; its slots go to unburied cards.
// Planner check (S7): L0 plays the word and then a sentence (design L0 screen); the introduce event records it as
// `sentence_id`, so it counts as heard (sentences.pickSentence `introduced`), also after a reload.
// S8: a WORD of a pasted summary (intake events) makes its item gemini_named (first among the new items). A
// correction item is silent without its one sentence: it is suspended in memory when none is usable (or once flagged),
// and the NO_REPEAT rule does not apply to it.
// Planner check (S8): a correction item gets the normal L0 -> L1 ladder; L0 shows its sentence and the grey wrong text.
// Sentences, the runway, `introduce`, `flag` and `intake` events are read once at start() so that picking stays synchronous.
// Planner check: a probable card is held in memory when served and persisted with its first rating (no write when a
// session merely loads on Home, and no never-rated New cards left behind).
import * as schedMod from './sched.js';
import { buildQueue, isLearnAhead, REVIEW_AHEAD_MS } from './queue.js';
import { RUNGS, unlockable, activeCards, heldCardIds, versionOf, isLeech, secondLeech } from './ladder.js';
import { toneOptions, l3Sentences, cloze, typedMatches, productionOf } from './rungs.js';
import { l2Evidence } from './tags.js';
import {
  planDay, perTypeSeconds, missRates, newCandidates, probableCandidates, spentTodaySec, capMs, DEFAULT_SETTINGS,
  DEFAULT_SECONDS, DEFAULT_RATES, L4_MAX,
} from './budget.js';
import { pickSentence, cardClips, bySentenceItem } from './sentences.js';
import { recallPrompt, recallReady, recallOrder, sameMeaning } from './recall.js';
import { foldCards, foldStatus, applyStatus, readingUnlock } from './fold.js';
import { isCorrection, namedHanzi } from './intake.js';
import { dayKey, dayStart } from './day.js';
import { uuidv7, defaultRand, canonicalJson } from './util.js';

export const VOICE_V1 = 'zh-CN-XiaoxiaoNeural';
export const ffButton = (cur) => !!(cur.item && cur.item.false_friend) && !cur.ffBanner;
const DEFER_AFTER = 2;
export const REVIEW_MODES = ['L1', 'L2', 'L3', 'L4', 'R', 'W'];
// equal as canonical JSON; Planner check (speed only): identical fields are found without building the strings
function sameState(a, b) {
  const keys = Object.keys(a);
  if (keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])) return true;
  return canonicalJson(a) === canonicalJson(b);
}
const stored = (card) => ({ ...structuredClone(card), held: false }); // holds are derived, never persisted

export function createSession({
  store, sched = schedMod, audio = null, now, settings = {}, device = 'phone', appVer = 'dev', rand = defaultRand,
}) {
  const st = { ...DEFAULT_SETTINGS, ...settings };
  const sessionId = uuidv7(now(), rand);
  let seq = 0;
  const cards = new Map();
  const byItem = new Map(); // item_id -> Set of its card ids
  const revs = new Map(); // item_id -> its real review rows, in (ts, device, seq) order
  // Planner check (speed only): item_id -> the part of lane iv that depends only on the item, its cards and its log.
  // Dropped by stale() on every change to one of those. Nothing that depends on `playable` is kept (clips arrive).
  const ladderMemo = new Map(); // only the items with something in it
  const dirty = new Set(); // item ids to look at again
  const stale = (itemId) => { dirty.add(itemId); };
  const started = new Set(); // item ids with a card other than R (budget's candidate filter)
  let day = { from: 0, to: 0 }; // the current study day, for pendingSec
  const seeded = new Set(); // item ids that started as a seed or a probable check
  let drills = []; // tag-drill items (g:*)
  const items = new Map();
  const shown = new Map(); // item_id -> card_id reviewed this session
  const deferred = []; // {card_id, after}: L1 cards waiting for >= 2 other cards
  let secs = null;
  let rates; // lapse / probable-fail shares for the budget reserve
  let allItems = [];
  let runway = null;
  let duo = null;
  let sentences = new Map(); // item_id -> sentence rows
  const flagged = new Set(); // sentence ids
  const history = new Map(); // item_id -> sentence_id|null of each real review, oldest first
  const introHeard = new Map(); // item_id -> sentence ids played at its L0
  const hadL0 = new Set(); // item ids that were introduced through an L0
  const bannered = new Set(); // item ids whose false-friend banner was on screen in this session
  const listOf = (map, id) => { let h = map.get(id); if (!h) { h = []; map.set(id, h); } return h; };
  const playable = (id) => !!audio && (audio.has ? audio.has(id) : !!(audio.url && audio.url(id)));
  const ledger = new Map(); // dayKey -> {spent (capped s), intro, probed, unlocked, read (counts), l4 (card ids), seen (item ids)}
  let reconciledN = 0;
  let queue = []; let buried = []; let waiting = []; let planned = null;
  let cur = { mode: 'done', card: null, item: null, lane: null, clips: null };
  const tally = { reviews: 0, pass: 0, ms: 0, pending: 0, failed: 0, skew: 0 };

  const dayRec = (k) => { let r = ledger.get(k); if (!r) { r = { spent: 0, intro: 0, probed: 0, unlocked: 0, read: 0, rungs: 0, recall: 0, w: new Set(), l4: new Set(), seen: new Set() }; ledger.set(k, r); } return r; };
  // effective scheduling time of a card: never at or before its own state_t (clock moved backwards)
  function effTime(card) {
    const t = now();
    if (t <= card.state_t) { cur.skewed = true; return card.state_t + 1; }
    return t;
  }

  const clone = (x) => structuredClone(x);
  const setCard = (card) => {
    stale(card.item_id);
    if (card.type !== 'R') started.add(card.item_id);
    cards.set(card.id, card);
    if (!byItem.has(card.item_id)) byItem.set(card.item_id, new Set());
    byItem.get(card.item_id).add(card.id);
  };
  const mine = (itemId) => [...(byItem.get(itemId) || [])].map((id) => cards.get(id));
  const usableL3 = (itemId) => l3Sentences(sentences.get(itemId) || [], { flagged, playable });

  function applyHolds(itemId) {
    const list = mine(itemId);
    const log = revs.get(itemId);
    // Planner check (speed only): without an Again in the log nothing can be held
    const held = log && log.some((r) => r.rating === 1) ? heldCardIds(log, list) : new Set();
    for (const c of list) c.held = held.has(c.id);
  }

  // is there anything to show for this card?
  function servable(card) {
    const item = items.get(card.item_id);
    if (!item) return false;
    if (card.type === 'L2') return (item.syl || []).length > 0;
    if (card.type === 'L3') return usableL3(item.id).length > 0;
    if (card.type === 'L4') return hasModel(item);
    if (card.type === 'W') return canRecall(item);
    return true;
  }

  // W needs an English prompt, and the word's clip for the answer
  const canRecall = (item) => !!recallPrompt(item) && !!(item.clips && item.clips.v1) && playable(item.clips.v1);

  // holdout sentences belong to the transfer check: they never lend an L4 model its clip
  const served = (itemId) => (sentences.get(itemId) || []).filter((s) => !s.holdout);

  // L4 needs a model he can hear (as L3 needs its sentence clip)
  function hasModel(item) {
    const p = productionOf(item, served(item.id));
    return !!p && p.models.some((m) => m.clip && playable(m.clip));
  }

  function track(p) {
    tally.pending++;
    const q = Promise.resolve(p).then(
      () => { tally.pending--; },
      (e) => { tally.pending--; tally.failed++; throw e; },
    );
    q.catch(() => {}); // the caller may await `write`; avoid unhandled rejection if it does not
    return q;
  }

  function guard(fn) {
    try { return Promise.resolve(fn()); } catch (e) { return Promise.reject(e); }
  }

  function clipsFor(item) {
    const c = (item && item.clips) || {};
    const u = (id) => (id && audio && audio.url ? audio.url(id) : null);
    return { v1: u(c.v1), v1_slow: u(c.v1_slow), other: u(c.other) };
  }

  // Expected seconds still owed today by started cards that are not in the due queue: every remaining learning /
  // relearning step (a New card owes all learning steps), and one review (+ lapse reserve) for a review card that
  // falls due before the next 04:00 rollover.
  function pendingSec(t, today, live) {
    const S = { ...DEFAULT_SECONDS, ...secs };
    const pLapse = (rates || DEFAULT_RATES).pLapse;
    if (!(t >= day.from && t < day.to)) {
      const from = dayStart(t);
      day = { from, to: dayStart(from + 36 * 3600000) };
    }
    const rollover = day.to;
    const skip = new Set([...queue, ...buried].map((e) => e.card.id));
    for (const c of live.over) skip.add(c.id); // L4 beyond today's cap is not owed today
    let l4Room = L4_MAX - live.l4Today;
    let sum = 0;
    for (const c of cards.values()) {
      if (c.state.st !== 0 && c.state.due >= rollover) continue; // Planner check (speed only): the cheapest test first
      if (skip.has(c.id) || (c.type === 'R' && c.state.st === 0) || c.suspended || c.held || recallWaits(c, today)) continue;
      const item = items.get(c.item_id);
      if (!item || item.status === 'suspended') continue;
      const { st: state, step, due } = c.state;
      if (state === 0 && versionOf(c.id) > 1) continue; // a rebuilt card not started: a lane iv candidate
      if (state === 0) sum += schedMod.LEARNING_STEPS.length * S.L1;
      else if (state === 2) {
        if (shown.has(c.item_id) || (c.type === 'L4' && !today.l4.has(c.id) && l4Room-- <= 0)) continue;
        sum += (S[c.type] ?? S.L1) + pLapse * schedMod.RELEARNING_STEPS.length * S.L1;
      } else {
        const steps = state === 3 ? schedMod.RELEARNING_STEPS : schedMod.LEARNING_STEPS;
        sum += Math.max(1, steps.length - step) * S.L1;
      }
    }
    return sum;
  }

  // S13: another card of the word was shown today, so its recall waits a day (also after a reload)
  const recallWaits = (c, today) => c.type === 'W' && today.seen.has(c.item_id) && !today.w.has(c.id);

  // W cards of the study day: done, due now, or falling due before the next 04:00 rollover
  function recallLoad(t, today) {
    const end = dayStart(dayStart(t) + 36 * 3600000);
    const load = new Set(today.w);
    for (const c of cards.values()) {
      if (c.type === 'W' && c.state.st !== 0 && c.state.due < end && !c.suspended && !recallWaits(c, today) && servable(c)) load.add(c.id);
    }
    return load.size;
  }

  // The due queue. Cards with nothing to show stay out, and so do due L4 cards beyond the day's cap; the cap's slots
  // go to L4 cards that are not buried under a sibling.
  function dueQueue(t, today) {
    // Planner check (speed only): buildQueue drops New, suspended, held and not-yet-due cards anyway; drop them before
    // the content check of servable()
    const horizon = t + REVIEW_AHEAD_MS;
    const list = [];
    for (const c of cards.values()) {
      if (c.state.st !== 0 && !c.suspended && !c.held && !(c.state.due > horizon) && !recallWaits(c, today) && servable(c)) list.push(c);
    }
    const build = (l) => buildQueue({ cards: l, items, now: t, shownItems: shown, focusTags: st.focus_tags || [] });
    let q = build(list);
    const due = [...q.queue, ...q.waiting].map((e) => e.card).filter((c) => c.type === 'L4' && !today.l4.has(c.id))
      .sort((a, b) => a.state.due - b.state.due || (a.id < b.id ? -1 : 1));
    const room = Math.max(0, L4_MAX - today.l4.size);
    const over = new Set(due.slice(room));
    if (over.size) q = build(list.filter((c) => !over.has(c)));
    return { ...q, over, l4Today: today.l4.size + Math.min(room, due.length) };
  }

  // items with something shown, due or waiting today: no new card of theirs
  function busyItems(today) {
    const busy = new Set([...today.seen, ...shown.keys()]);
    for (const e of [...queue, ...buried, ...waiting]) busy.add(e.card.item_id);
    for (const d of deferred) if (cards.has(d.card_id)) busy.add(cards.get(d.card_id).item_id);
    return busy;
  }

  // S13: words that settled on L1 and have no recall card yet, the shakiest first
  function recallCandidates(busy) {
    if (!(st.recall_per_day > 0)) return [];
    const out = [];
    for (const itemId of started) {
      const id = `${itemId}#W`;
      if (busy.has(itemId) || cards.has(id)) continue;
      const item = items.get(itemId);
      const l1 = activeCards(mine(itemId)).L1;
      if (!recallReady({ item, l1, reviews: revs.get(itemId) || [] }) || !canRecall(item)) continue;
      out.push({ type: 'W', item_id: itemId, id, s: l1.state.s, at: l1.unlocked_at });
    }
    return out.sort(recallOrder);
  }

  // lane iv (design 8.1): New reading cards, then the next rung of each eligible item and the rebuilt '@vN' cards.
  // A pending R card does not block the item's rungs: planDay takes one of them.
  function unlockCandidates(busy) {
    const reads = []; const ups = [];
    for (const itemId of dirty) {
      const item = items.get(itemId);
      const m = item ? ladderFacts(item) : null;
      if (m && (m.reading || m.fresh.length || m.next)) ladderMemo.set(itemId, m);
      else ladderMemo.delete(itemId);
    }
    dirty.clear();
    for (const [itemId, m] of ladderMemo) { // any order: the two lists are sorted below
      const item = items.get(itemId);
      if (busy.has(itemId) || item.status === 'suspended') continue;
      if (m.reading) reads.push(m.reading);
      for (const x of m.fresh) {
        if (!x.card.held && servable(x.card)) ups.push(x.entry);
      }
      if (!m.next) continue;
      const { type } = m.next;
      // the rung the rules allow has nothing to show: ask again for the next one
      if ((type === 'L2' && !(item.syl || []).length) || (type === 'L3' && !usableL3(itemId).length)
        || (type === 'L4' && !hasModel(item))) {
        const has = {
          get L2() { return (item.syl || []).length > 0; },
          get L3() { return usableL3(itemId).length > 0; },
          get L4() { return hasModel(item); },
        };
        const other = unlockable({ item, cards: mine(itemId), reviews: revs.get(itemId) || [], seeded: seeded.has(itemId), has });
        if (other) ups.push(entry(other, item, `${itemId}#${other}`));
      } else ups.push(m.next);
    }
    // Planner check: rank (see entry), then frequency, then id; R cards are their own list
    const order = (x, y) => x.rank - y.rank || x.freq - y.freq || (x.id < y.id ? -1 : 1);
    const rank = st.weak_rank;
    if (rank && rank.indexOf('listening') < rank.indexOf('reading')) return [...ups.sort(order), ...reads.sort(order)];
    return [...reads.sort(order), ...ups.sort(order)];
  }

  const entry = (type, item, id, fresh) => ({
    type, item_id: item.id, id, freq: item.freq_rank ?? Infinity, ...(fresh ? { fresh: true } : {}),
    // rebuilt cards L1..L4 = 0..3; new rungs L4, L3, L2 = 7, 8, 9
    rank: fresh ? RUNGS.indexOf(type) : 10 - RUNGS.indexOf(type),
  });

  // {reading: the entry of a New R card | null, fresh: [{card, entry}] rebuilt New rung cards,
  //  next: the entry of the rung the rules allow | null}
  function ladderFacts(item) {
    const list = mine(item.id);
    const log = revs.get(item.id) || [];
    const reading = list.find((c) => c.type === 'R' && c.state.st === 0 && !c.suspended);
    const next = unlockable({ item, cards: list, reviews: log, seeded: seeded.has(item.id) });
    return {
      reading: reading && log.some((r) => r.type === 'L1') ? entry('R', item, reading.id) : null,
      fresh: Object.values(activeCards(list)).filter((c) => c.state.st === 0 && versionOf(c.id) > 1)
        .map((c) => ({ card: c, entry: entry(c.type, item, c.id, true) })),
      next: next ? entry(next, item, `${item.id}#${next}`) : null,
    };
  }

  // the unlock kind the ranking puts second still gets 2 of the day's slots (S12 P5)
  function keepUnlock(today) {
    const rank = st.weak_rank;
    if (!rank) return null;
    const reading = rank.indexOf('listening') < rank.indexOf('reading');
    return { kind: reading ? 'R' : 'rung', n: 2 - (reading ? today.read : today.rungs) };
  }

  function recompute() {
    const t = now();
    const today = dayRec(dayKey(t)); // a 04:00 rollover mid-session lands on a fresh entry (A2)
    const live = dueQueue(t, today);
    ({ queue, buried, waiting } = live);
    const busy = busyItems(today);
    planned = planDay({
      dueQueue: queue, buried,
      newCandidates: newCandidates(allItems, cards, allItems.length, runway, st.new_per_day, started, duo),
      newFirst: !!st.weak_rank && st.weak_rank[0] === 'words',
      probableCandidates: probableCandidates(allItems, cards, st.probable_per_day, started, duo),
      keepUnlock: keepUnlock(today),
      unlockCandidates: unlockCandidates(busy),
      recallCandidates: recallCandidates(busy), recallToday: today.recall, recallLoad: recallLoad(t, today),
      unlockedToday: today.unlocked + today.read, readToday: today.read, l4Today: live.l4Today,
      settings: st, spentTodaySec: today.spent, introducedToday: today.intro, probedToday: today.probed, secs, rates,
      pendingSec: pendingSec(t, today, live), now: t,
    });
    return t;
  }

  function show(mode, card, item, lane) {
    cur = {
      mode, card, item, lane, clips: clipsFor(item), shownAt: now(),
      revealed: false, commit: null, prehighlight: null, previews: null, correct: null, picked: null,
      aids: { replays: 0, slow: 0, other: 0, word: 0, english: 0 },
    };
    const fix = isCorrection(item);
    const heard = fix ? [] : history.get(item.id);
    const pick = (list, past) => pickSentence({
      sentences: list, history: past, introduced: introHeard.get(item.id), flagged, playable, rand,
    });
    let sentence = null;
    if (mode === 'L3') { // a cloze needs its sentence: repeat one rather than show nothing
      const list = usableL3(item.id);
      sentence = pick(list, heard) || pick(list, []);
    } else if (mode === 'L0' || mode === 'L1' || mode === 'L2') sentence = pick(sentences.get(item.id) || [], heard);
    cur.sentence = sentence;
    cur.sentenceId = sentence ? sentence.id : null;
    cur.jaMarked = false;
    cur.ffBanner = (mode === 'L0' || mode === 'L1') && !!item.false_friend && !bannered.has(item.id) && !hadL0.has(item.id)
      && !(history.get(item.id) || []).length;
    if (cur.ffBanner) bannered.add(item.id);
    if (mode === 'W') {
      cur.recall = { ...recallPrompt(item), also: sameMeaning(item, [...started].map((id) => items.get(id)).filter(Boolean)) };
    }
    cur.sclips = cardClips({ sentence, item, card, playable });
    cur.arrivalFast = mode === 'L1' && cur.sclips.kind === 'fast'; // kept for the row even after a flag
    // L0: the word, then its sentence. L1: the sentence alone (the word when there is none).
    cur.arrival = mode === 'L0' && sentence && !fix ? [(item.clips || {}).v1, cur.sclips.arrival] : [cur.sclips.arrival];
    if (mode === 'L2') cur.options = toneOptions(item, rand);
    if (mode === 'L3') {
      // Planner check (spec fallback): no masked clip -> the full sentence plays, the target is hidden on screen only.
      // With a masked clip, the slow and other-voice clips of the full sentence would give the answer away.
      const masked = sentence.clip_masked && playable(sentence.clip_masked) ? sentence.clip_masked : null;
      const full = cur.sclips;
      cur.cloze = { ...cloze(sentence, item, { typed: st.cloze_input === 'typed', rand }), masked: !!masked, full };
      cur.sclips = { ...full, arrival: masked || sentence.clip, kind: 'normal', slow: masked ? null : full.slow, other: masked ? null : full.other };
      cur.arrival = [cur.sclips.arrival];
    }
    if (mode === 'L4') cur.production = productionOf(item, served(item.id));
    if (mode === 'L2' || mode === 'L4' || mode === 'R' || mode === 'W') cur.arrival = []; // nothing to hear before he answers
    return cur;
  }

  function showCard(card) {
    const item = items.get(card.item_id);
    if (card.type !== 'L1') return show(card.type, card, item, card.state.st !== 0 ? 'due' : 'unlock');
    if (item.needs_l0) return show('L0', card, item, 'new'); // failed probable check: the L0 comes before the next L1
    const lane = card.state.st !== 0 ? 'due' : item.status === 'probable' ? 'probable' : 'new';
    return show('L1', card, item, lane);
  }

  function showUnlock(pick, t) {
    const item = items.get(pick.item_id);
    if (cards.has(pick.id)) return showCard(cards.get(pick.id)); // R, or a rebuilt card
    const stub = { // written with its first rating
      id: pick.id, item_id: pick.item_id, type: pick.type, state: schedMod.newState(t), state_t: t,
      unlocked_at: t, suspended: false, held: false,
    };
    return show(pick.type, stub, item, 'unlock');
  }

  // cards whose item still owes an L0 (it joins today's new items at the top)
  const owedL0 = () => {
    for (const c of cards.values()) { // no array copy: this runs after nearly every card
      if (c.type !== 'L1' || c.suspended || c.held) continue;
      const i = items.get(c.item_id);
      if (i && i.needs_l0 && i.status !== 'suspended') return c;
    }
    return undefined;
  };

  function advance() {
    const t = recompute();
    const usable = (d) => {
      const c = cards.get(d.card_id);
      return !!c && !c.suspended && !c.held && items.has(c.item_id) && servable(c);
    };
    const ready = deferred.find((d) => !d.leftover && d.after <= 0 && usable(d));
    if (ready) return showCard(cards.get(ready.card_id));
    const main = queue.find((e) => !isLearnAhead(e.card, t));
    if (main) return showCard(main.card);
    const left = deferred.find((d) => d.leftover && usable(d)); // A5: after the due reviews
    if (left) return showCard(cards.get(left.card_id));
    const owed = owedL0();
    if (owed) return showCard(owed);
    const { picks } = planned;
    const wordsFirst = !!st.weak_rank && st.weak_rank[0] === 'words';
    // recall comes before the new words, so stopping early does not skip it
    const pick = [...picks.recall, ...picks.new_floor, ...picks.probable,
      ...(wordsFirst ? [...picks.new_more, ...picks.unlock] : [...picks.unlock, ...picks.new_more])][0];
    if (pick && pick.item_id) return showUnlock(pick, t);
    if (pick) {
      const stub = {
        id: `${pick.id}#L1`, item_id: pick.id, type: 'L1', state: schedMod.newState(t), state_t: t,
        unlocked_at: t, suspended: false, held: false,
      };
      return pick.status === 'probable' ? show('L1', stub, pick, 'probable') : show('L0', stub, pick, 'new');
    }
    const wait = deferred.find(usable); // fewer than 2 others remain: serve it next
    if (wait) return showCard(cards.get(wait.card_id));
    const ahead = queue[0]; // learning card within 60 s of its due
    if (ahead) return showCard(ahead.card);
    if (waiting.length) {
      cur = {
        mode: 'wait', card: null, item: null, lane: null, clips: null, revealed: false, previews: null,
        count: waiting.length, nextDueInMs: Math.max(0, waiting[0].card.state.due - t),
      };
      return cur;
    }
    cur = { mode: 'done', card: null, item: null, lane: null, clips: null, revealed: false, previews: null };
    return cur;
  }

  function recheck() {
    if (cur.card) return cur;
    advance();
    return cur;
  }

  async function start() {
    if (sched.isSchedReady && !sched.isSchedReady()) {
      const params = await store.getMeta('sched.params');
      await sched.initSched({ params: params || undefined, fuzz: st.fuzz !== false });
    }
    const [cardList, itemList, reviews, intro, unlocks, deltas, flags, sentenceList, storedRunway, flagEvents, jaEvents, focus,
      ...statusEvents] = await Promise.all([
      store.allCards(), store.allItems(), store.allReviews(), store.eventsByType('introduce'),
      store.eventsByType('unlock'), store.allDeltas(), store.getMeta('cards_suspended'),
      store.allSentences(), store.getRunway(), store.eventsByType('flag'),
      store.eventsByType('ja_unknown'), store.getMeta('focus_tags'),
      store.eventsByType('probable'), store.eventsByType('status'), store.eventsByType('seed_hint'),
      store.eventsByType('ff_reject'), store.eventsByType('leech'),
    ]);
    const leeches = statusEvents[statusEvents.length - 1];
    const named = namedHanzi(await store.eventsByType('intake'));
    ladderMemo.clear(); dirty.clear(); started.clear();
    cards.clear(); byItem.clear(); revs.clear(); seeded.clear(); items.clear(); deferred.length = 0; shown.clear(); ledger.clear(); hadL0.clear(); bannered.clear();
    if (!settings.focus_tags) st.focus_tags = focus || [];
    for (const c of cardList) setCard(c);
    const statuses = foldStatus([...intro, ...statusEvents.flat()]);
    for (const i of itemList) {
      const item = applyStatus(i, statuses.get(i.id));
      items.set(i.id, item.kind === 'word' && named.has(item.hanzi) ? { ...item, gemini_named: true } : item);
    }
    allItems = [...items.values()]; // one array per load: newCandidates caches its sort order on it
    drills = allItems.filter((i) => i.kind === 'grammar');
    for (const g of drills) stale(g.id); // a tag drill has no card before its first L3
    runway = storedRunway;
    duo = await store.getMeta('duo');
    sentences = bySentenceItem(sentenceList);
    flagged.clear(); history.clear(); introHeard.clear();
    for (const e of flagEvents) if (e.payload && e.payload.sentence_id) flagged.add(e.payload.sentence_id);
    for (const e of intro) {
      if (e.payload && e.payload.sentence_id) listOf(introHeard, e.payload.item_id).push(e.payload.sentence_id);
      if (e.payload && !e.payload.seed && !e.payload.probable) hadL0.add(e.payload.item_id);
      else if (e.payload) seeded.add(e.payload.item_id);
    }
    const real_ = reviews.filter((r) => !r.synthetic)
      .sort((a, b) => a.ts - b.ts || (a.device < b.device ? -1 : a.device > b.device ? 1 : (a.seq || 0) - (b.seq || 0)));
    for (const r of real_) { listOf(history, r.item_id).push(r.sentence_id || null); listOf(revs, r.item_id).push(r); }
    for (const item of allItems) {
      if (isCorrection(item) && !pickSentence({ sentences: sentences.get(item.id) || [], flagged, playable })) {
        item.status = 'suspended';
      }
    }
    // B1: the log is the truth. Any cached card that disagrees with the fold of the log is rewritten from the fold
    // (a kill between the two writes of an older build, or a lost cache write, cannot leave them split).
    reconciledN = 0;
    // The stored bundle deltas go in too: without them a card whose newest state came from a bundle would be
    // reverted to the log state at every start.
    const folded = foldCards({ reviews, events: [...intro, ...unlocks, ...jaEvents, ...leeches], deltas });
    for (const f of folded.values()) {
      const c = cards.get(f.id);
      if (c && c.state_t === f.state_t && (c.suspended || !f.suspended) && sameState(c.state, f.state)) continue;
      const fixed = c ? { ...c, state: f.state, state_t: f.state_t, suspended: c.suspended || f.suspended }
        : { ...f, suspended: f.suspended || !!(flags && flags[f.id]) };
      await store.putCard(fixed);
      setCard(fixed);
      reconciledN++;
    }
    for (const id of byItem.keys()) applyHolds(id);
    secs = perTypeSeconds(reviews, intro);
    rates = missRates(reviews, now());
    const today = dayKey(now());
    const rows = await store.reviewsByDay(today);
    const todayAll = intro.filter((e) => dayKey(e.ts) === today && !(e.payload && e.payload.seed)); // seeds are not new items
    const todayIntro = todayAll.filter((e) => !(e.payload && e.payload.probable));
    Object.assign(dayRec(today), {
      spent: spentTodaySec(rows, todayIntro), intro: todayIntro.length, probed: todayAll.length - todayIntro.length,
      // a rebuilt card counts by its first rating (its `unlock` is the laptop's)
      unlocked: unlocks.filter((e) => dayKey(e.ts) === today && !/#[RW]$/.test(e.payload.card_id)
        && versionOf(e.payload.card_id) === 1).length
        + rows.filter((r) => r.type !== 'R' && r.type !== 'W' && r.pre && r.pre.st === 0 && versionOf(r.card_id) > 1).length,
      read: rows.filter((r) => r.type === 'R' && r.pre && r.pre.st === 0).length,
      rungs: unlocks.filter((e) => dayKey(e.ts) === today && /#L[23]$/.test(e.payload.card_id)).length
        + rows.filter((r) => /^L[23]$/.test(r.type) && r.pre && r.pre.st === 0 && versionOf(r.card_id) > 1).length,
      recall: rows.filter((r) => r.type === 'W' && r.pre && r.pre.st === 0).length,
      w: new Set(rows.filter((r) => r.type === 'W').map((r) => r.card_id)),
      l4: new Set(rows.filter((r) => r.type === 'L4').map((r) => r.card_id)),
      seen: new Set([...rows.map((r) => r.item_id), ...todayAll.map((e) => e.payload.item_id)]),
    });
    for (const c of cards.values()) {
      const item = items.get(c.item_id);
      if (c.type !== 'R' && c.state.st === 0 && versionOf(c.id) === 1 && !c.suspended
        && !(item && item.kind === 'grammar' && c.type !== 'L3')
        && !(isCorrection(item) && item.status === 'suspended')) {
        deferred.push({ card_id: c.id, after: 0, leftover: true });
      }
    }
    advance();
    return {
      due: planned.lanes.due,
      dueMinutes: Math.round(planned.dueSec / 60),
      newToday: planned.lanes.new_floor + planned.lanes.new_more,
      backlog: planned.backlog,
      unsynced: await store.countUnuploaded(),
    };
  }

  function bumpDeferred() { for (const d of deferred) d.after--; }

  function introduce() {
    if (cur.mode !== 'L0') throw new Error('session.introduce: current card is not an L0');
    const item = cur.item;
    const relearn = !!item.needs_l0 && cards.has(cur.card.id); // the card keeps its FSRS state
    // a relearning intro sorts strictly after the rating that asked for it (foldStatus orders by ts)
    const t = relearn ? Math.max(now(), cur.card.state_t + 1) : now();
    const dur = Math.max(0, t - cur.shownAt);
    const card = relearn ? cur.card : { ...cur.card, state: schedMod.newState(t), state_t: t, unlocked_at: t };
    setCard(card);
    item.needs_l0 = false;
    const ev = {
      id: uuidv7(t, rand), device, ts: t, type: 'introduce',
      payload: { item_id: item.id, card_id: card.id, dur_ms: dur, ...(cur.sentenceId ? { sentence_id: cur.sentenceId } : {}) },
    };
    if (cur.sentenceId) listOf(introHeard, item.id).push(cur.sentenceId);
    hadL0.add(item.id);
    const reading = readingFor(item, t);
    const write = track(guard(() => (reading
      ? store.commitBatch({ events: [ev, reading.event], cards: [stored(card), stored(reading.card)] })
      : store.commitIntroduce(ev, stored(card))))); // one atomic write (B1)
    const rec = dayRec(dayKey(t));
    rec.intro++; rec.seen.add(item.id); rec.spent += capMs('L0', dur) / 1000; tally.ms += dur;
    bumpDeferred();
    if (!relearn) deferred.push({ card_id: card.id, after: DEFER_AFTER }); // a relearning card waits for its FSRS due
    return { next: advance(), write };
  }

  // the R card a kanji_class 'new' item gets when introduced (New: lane iv serves it from a later day)
  function readingFor(item, t) {
    if (item.kanji_class !== 'new' || cards.has(`${item.id}#R`)) return null;
    const event = readingUnlock(item.id, { id: uuidv7(t, rand), device, ts: t });
    const card = foldCards({ events: [event] }).get(event.payload.card_id);
    setCard(card);
    return { event, card };
  }

  function jaUnknown(chars) {
    if (cur.mode !== 'L1') throw new Error('session.jaUnknown: not on an L1');
    const item = cur.item;
    const t = now();
    const cardId = `${item.id}#R`;
    const make = item.kanji_class === 'variant' && !cards.has(cardId);
    const ev = {
      id: uuidv7(t, rand), device, ts: t, type: 'ja_unknown',
      payload: { item_id: item.id, ...(chars ? { chars } : {}), ...(make ? { card_id: cardId } : {}) },
    };
    cur.jaMarked = true;
    let write;
    if (make) {
      const card = foldCards({ events: [ev] }).get(cardId);
      setCard(card);
      write = track(guard(() => store.commitBatch({ events: [ev], cards: [stored(card)] })));
    } else write = track(guard(() => store.appendEvent(ev)));
    return { write };
  }

  function ffReject() {
    if (cur.mode !== 'L0' && cur.mode !== 'L1') throw new Error('session.ffReject: no card on screen');
    const t = now();
    const item = cur.item;
    const ev = { id: uuidv7(t, rand), device, ts: t, type: 'ff_reject', payload: { item_id: item.id } };
    Object.assign(item, applyStatus(item, { ff_rejected: true }));
    stale(item.id);
    cur.ffBanner = false;
    // the labels on screen must stay the numbers grade() applies (A1)
    if (cur.mode === 'L1' && cur.revealed) cur.previews = sched.preview(cur.card.state, cur.previewT, classFor(cur.card, item));
    return { write: track(guard(() => store.appendEvent(ev))), previews: cur.previews };
  }

  function aid(kind) {
    if (cur.mode !== 'L1' && cur.mode !== 'L3') throw new Error('session.aid: not on a listening card');
    const key = { replay: 'replays', slow: 'slow', other: 'other', word: 'word', english: 'english' }[kind];
    if (!key) throw new Error('session.aid: unknown aid ' + kind);
    cur.aids[key]++;
  }

  function flag() {
    if ((cur.mode !== 'L1' && cur.mode !== 'L3') || !cur.sentence) throw new Error('session.flag: no sentence on screen');
    const t = now();
    const ev = {
      id: uuidv7(t, rand), device, ts: t, type: 'flag',
      payload: { sentence_id: cur.sentence.id, item_id: cur.item.id },
    };
    flagged.add(cur.sentence.id);
    stale(cur.item.id);
    if (isCorrection(cur.item)) cur.item.status = 'suspended';
    cur.sentence = null; // hidden at once; Replay and Slow fall back to the word
    cur.sclips = cardClips({ sentence: null, item: cur.item, card: cur.card, playable });
    return { write: track(guard(() => store.appendEvent(ev))) };
  }

  function classFor(card, item) {
    return sched.retentionClass(card, item, { toneConfusion30d: false });
  }

  // the labels on screen and the numbers grade() applies are computed at this one instant (A1)
  function reveal(base) {
    const a = cur.aids;
    const used = a.replays + a.slow + a.other + a.word + a.english > 0;
    cur.prehighlight = base == null ? null : used ? Math.min(base, 2) : base;
    cur.revealed = true;
    cur.previewT = effTime(cur.card);
    cur.previews = sched.preview(cur.card.state, cur.previewT, classFor(cur.card, cur.item));
    return { prehighlight: cur.prehighlight, previews: cur.previews };
  }

  function commit(kind) {
    if (!REVIEW_MODES.includes(cur.mode)) throw new Error('session.commit: not on a review card');
    const base = { got: 3, unsure: 2, none: 1, show: null }[kind];
    if (base === undefined) throw new Error('session.commit: unknown commit ' + kind);
    cur.commit = kind;
    return reveal(base);
  }

  function answer(x) {
    if ((cur.mode !== 'L2' && cur.mode !== 'L3') || cur.revealed) throw new Error('session.answer: nothing to answer');
    if (cur.mode === 'L2') {
      const pick = cur.options.options[x];
      cur.correct = x === cur.options.answer;
      cur.evidence = l2Evidence(cur.item, pick.syl);
      cur.answerText = pick.syl.map((y) => y.s).join(' ');
    } else if (cur.cloze.typed) {
      cur.correct = typedMatches(x, cur.cloze.syl);
      cur.answerText = String(x);
    } else {
      cur.correct = cur.cloze.options[x].correct;
      cur.answerText = cur.cloze.options[x].zh;
    }
    cur.picked = x;
    return { correct: cur.correct, ...reveal(cur.correct ? 3 : 1) };
  }

  function countUnlock(t, type) {
    if (type === 'W') return; // its own lane (grade counts it)
    const r = dayRec(dayKey(t));
    r.unlocked++;
    if (type === 'L2' || type === 'L3') r.rungs++;
  }

  function grade(rating) {
    if (!REVIEW_MODES.includes(cur.mode)) throw new Error('session.grade: not on a review card');
    const card = cur.card;
    const item = cur.item;
    const picked = cur.sentenceId ? (sentences.get(item.id) || []).find((s) => s.id === cur.sentenceId) : null;
    const t = cur.previewT != null ? cur.previewT : effTime(card);
    const real = now();
    if (cur.skewed) tally.skew++;
    const pre = clone(card.state);
    const cls = classFor(card, item);
    const { post, cfg, retention } = sched.rate(pre, rating, t, cls);
    const dur = Math.max(0, real - cur.shownAt); // raw: idle time stays in the log, budget uses cap it
    const voice = picked ? picked.voice || null : item.clips && item.clips.v1 ? VOICE_V1 : null;
    const row = {
      id: uuidv7(t, rand), device, session: sessionId, seq: ++seq, ts: t,
      card_id: card.id, item_id: card.item_id, type: card.type, lane: cur.lane,
      sentence_id: cur.sentenceId, voice,
      rating, synthetic: null, commit: cur.commit, answer: cur.answerText ?? null,
      dur_ms: dur, replays: cur.aids.replays, slow: cur.aids.slow > 0, fast: cur.arrivalFast, other_voice: cur.aids.other > 0,
      pre, post, sched_cfg: cfg, retention, app_ver: appVer, uploaded: false,
    };
    card.state = post; card.state_t = t;
    const events = [];
    let reading = null;
    const made = !cards.has(card.id);
    const at = Math.min(cur.shownAt, t);
    if (cur.lane === 'probable' && pre.st === 0) { // first rating of a probable check: outcome (design 8.1)
      if (made) {
        card.unlocked_at = at;
        events.push({ id: uuidv7(at, rand), device, ts: at, type: 'introduce', payload: { item_id: item.id, card_id: card.id, probable: true } });
        setCard(card);
        seeded.add(item.id);
        dayRec(dayKey(t)).probed++;
      }
      reading = readingFor(item, t);
      if (reading) events.push(reading.event);
      item.status = 'active';
      item.needs_l0 = rating <= 2;
      events.push({ id: uuidv7(t, rand), device, ts: t, type: 'status', payload: { item_id: item.id, status: 'active', needs_l0: rating <= 2 } });
    } else if (made) { // a rung's first rating: the unlock and its card go in the same write
      card.unlocked_at = at;
      events.push({ id: uuidv7(at, rand), device, ts: at, type: 'unlock', payload: { item_id: item.id, card_id: card.id, type: card.type } });
      setCard(card);
      countUnlock(t, card.type);
    } else if (pre.st === 0 && card.type !== 'R' && versionOf(card.id) > 1) countUnlock(t, card.type);
    if (cur.evidence) events.push({ id: uuidv7(t, rand), device, ts: t, type: 'tone_trial', payload: { ...cur.evidence, voice } });
    if (rating === 1 && card.type !== 'R' && card.type !== 'W' && isLeech(post)) {
      card.suspended = true;
      events.push({ id: uuidv7(t, rand), device, ts: t, type: 'leech', payload: { item_id: item.id, card_id: card.id, lapses: post.lapses } });
      if (secondLeech(card.id)) item.status = 'suspended';
    }
    let write; // NOT awaited (hot path); one atomic write (B1)
    if (events.length) {
      const put = reading ? [stored(card), stored(reading.card)] : [stored(card)];
      write = track(guard(() => store.commitBatch({ rows: [row], events, cards: put })));
    } else {
      write = track(guard(() => store.commitReview(row, stored(card))));
    }
    shown.set(card.item_id, card.id);
    listOf(history, card.item_id).push(cur.sentenceId);
    listOf(revs, card.item_id).push(row);
    applyHolds(card.item_id);
    stale(card.item_id);
    const rec = dayRec(dayKey(t));
    rec.seen.add(card.item_id);
    if (card.type === 'L4') rec.l4.add(card.id);
    if (card.type === 'R' && pre.st === 0) rec.read++;
    if (card.type === 'W') { rec.w.add(card.id); if (pre.st === 0) rec.recall++; }
    rec.spent += capMs(card.type, dur) / 1000; tally.ms += dur; tally.reviews++; if (rating >= 2) tally.pass++;
    const own = deferred.findIndex((d) => d.card_id === card.id);
    if (own >= 0) deferred.splice(own, 1);
    bumpDeferred();
    return { next: advance(), write };
  }

  function summary() {
    return {
      reviews: tally.reviews, minutes: tally.ms / 60000,
      pctPass: tally.reviews ? tally.pass / tally.reviews : 0,
      pending: tally.pending, failed: tally.failed, clock_skew: tally.skew,
    };
  }

  async function updateSetting(key, value) {
    st[key] = value;
    await store.appendEvent({ id: uuidv7(now(), rand), device, ts: now(), type: 'settings', payload: { key, value } });
    const user = (await store.getMeta('settings_user')) || {};
    user[key] = value;
    await store.setMeta('settings_user', user);
    if (secs) recompute();
  }

  return {
    start, current: () => cur, recheck, introduce, flag, jaUnknown, ffReject, aid, commit, answer, grade, summary, updateSetting, reconciled: () => reconciledN,
    plan: () => planned, settings: st, id: sessionId,
  };
}
