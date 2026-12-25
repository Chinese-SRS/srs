// sentences.js - pure sentence picking and clip choice (S7). No DOM, no store. API:
//   NO_REPEAT = 3, FAST_MIN_S = 7, FAST_EVERY = 3
//   bySentenceItem(sentences[]) -> Map<item_id, sentence[]>
//   clipIds(sentence) -> {normal, slow, fast, other}   from the laptop's clip, clip_slow, clip_fast, clip_other
//       (srs_core/sentences.py header)
//   pickSentence({sentences, history?, introduced?, flagged?, playable?, rand?}) -> sentence | null
//       sentences: one item's rows; history: sentence_id|null of the item's past reviews, oldest first;
//       introduced: sentence ids played at the item's L0; flagged: Set of locally flagged ids;
//       playable(clipId) -> boolean. null means: use the word clip.
//       Never a holdout, tombstoned, deleted or flagged row, one without a playable normal clip, or one heard in the
//       last NO_REPEAT reviews. Unheard rows first (random among them), else the one heard longest ago. An L0
//       sentence counts as heard (before every review) but not as one of the last NO_REPEAT reviews.
//   cardClips({sentence, item, card, playable?}) -> {arrival, kind:'normal'|'fast', slow, other, word}   clip ids
//       Without a sentence: the word's clips. Fast: card.state.s >= FAST_MIN_S and reps % FAST_EVERY === 0.
//       Other voice: the sentence's other-voice clip, else the word's.
export const NO_REPEAT = 3;
export const FAST_MIN_S = 7;
export const FAST_EVERY = 3;

export function clipIds(s) {
  return { normal: s.clip, slow: s.clip_slow, fast: s.clip_fast, other: s.clip_other };
}

export function bySentenceItem(sentences) {
  const out = new Map();
  for (const s of [...sentences].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (!out.has(s.item_id)) out.set(s.item_id, []);
    out.get(s.item_id).push(s);
  }
  return out;
}

// Planner check: a sentence whose normal clip is not on the phone is not served (the card would be silent).
export function pickSentence({
  sentences, history = [], introduced = [], flagged = new Set(), playable = () => true, rand = Math.random,
}) {
  const recent = new Set(history.slice(-NO_REPEAT));
  const past = [...introduced, ...history]; // everything heard, oldest first
  const usable = sentences.filter((s) => !s.holdout && !s.tombstoned && !s.deleted && !flagged.has(s.id)
    && !recent.has(s.id) && clipIds(s).normal && playable(clipIds(s).normal));
  if (!usable.length) return null;
  const unheard = usable.filter((s) => !past.includes(s.id));
  if (unheard.length) return unheard[Math.floor(rand() * unheard.length)];
  return usable.reduce((a, b) => (past.lastIndexOf(b.id) < past.lastIndexOf(a.id) ? b : a));
}

export function cardClips({ sentence, item, card, playable = () => true }) {
  const w = (item && item.clips) || {};
  const word = w.v1 || null;
  if (!sentence) return { arrival: word, kind: 'normal', slow: w.v1_slow || null, other: w.other || null, word };
  const c = clipIds(sentence);
  const has = (id) => (id && playable(id) ? id : null);
  const state = (card && card.state) || {};
  // Planner check: "1 review in 3" counts the card's FSRS reps, so it survives reloads and restores.
  const fast = state.s >= FAST_MIN_S && state.reps % FAST_EVERY === 0 ? has(c.fast) : null;
  return {
    arrival: fast || c.normal, kind: fast ? 'fast' : 'normal', slow: has(c.slow), other: has(c.other) || w.other || null, word,
  };
}
