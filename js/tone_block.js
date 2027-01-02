// tone_block.js - daily tone block (design 8.4) and the trial makers placement Part B reuses. No DOM, no clock of its own. API:
//   VOICE_REAL = 'real-ChenWang';  VOICE_SINGLE = 'zh-CN-XiaoxiaoNeural';  soloVoice(voices) -> the one voice to start with;  MIX (30/50/20), POOL (50/30/20)
//   markSyl(s, tone) -> the syllable's own letters carrying `tone` (0/5 = no mark);  baseSyl(s) -> toneless letters
//   toneWords(list) -> words usable in tone trials: tone_clips present, every syllable has a tone, no sandhi
//   playableWords(list, has) -> copies without the clips has(clipId) rejects (tone_clips and clips.v1); a word left
//        with none is then not usable in a tone trial
//   lapsePool(reviews, events, now) -> Set item ids: >= 2 Again in the last 5 real L1 reviews, or introduced <= 7 days
//        ago (seeds and probable checks are not introductions)
//   singleTrial(word) / disyllableTrial(word, words, rand) / pairTrial(pair, byId, rand) -> trial without voice
//        trial = {kind:'single'|'disyllable'|'pair', contrast, item_id, word, options:[{label, syl, id?, hanzi?}], answer}
//   createToneBlock({words, partnerWords?, pairs?, stats?, lapse?, rand, now, minutes=5, device, context='block', plan?,
//        duo?=null (meta `duo`), history?=[] (stored tone_trial events), focus?=null ({next() -> trial|null}: a drill of
//        drill.js that gets FOCUS_SHARE of the trials; its answers never count towards a level)})
//        -> {next(), answer(index, rtMs), done(), drain(), summary(), accuracy(), current(), levels()}
//   S21 (docs/S21_missed_pairs.md): `retry` = a missed contrast comes back RETRY_GAPS questions later as a two-way question,
//        either side (a word of the same two patterns for two-syllable words); a missed retry comes back once more, at most
//        RETRY_TRIES in all for one miss, never next to the same contrast. In a `plan` they are extra questions, at most RETRY_EXTRA; total() = the plan's length now.
//        Payload {retry: true}, context 'drill'. `missed` = missedPairs(events): half of the minimal pairs and HOT_WORDS
//        of the one- and two-syllable questions come from those (not every mix-up has a recorded pair).
//   S12 levels (only with `duo` and without `plan`; else the 30/50/20 block of before):
//        L1 single tones, L2 two-syllable pairs, L3 Duolingo words of 1-2 syllables (needs DUO_MIN = 12 of them), L4 tone
//        changes (kind 'sandhi': the answer is what is HEARD, item.spoken_syl; tags tone.sandhi.33|bu|yi only). L1, L2
//        and L4 draw from the Duolingo words alone once 12 of them fit the level. Minimal pairs: 1-syllable words in L1,
//        longer in L2; they never count towards a level. The newest open level gets 60% of trials, earlier ones 40%.
//   trialLevel(payload) -> 1..4|null   (pair trials null; an event without `level` counts by kind: single 1, disyllable 2)
//   createLevelState(events) -> {apply(payload), open(available[]) -> level[]}   the next level opens once any 20
//        trials in a row of the level before it are >= 85% right. Derived from events only, never stored.
//   sandhiWords(list), sandhiTags(word), sandhiTrial(word, rand)
//   alsoHeard(word, tones) -> a pattern that is never a WRONG option (disyllable and sandhi trials): NEVER_WRONG by
//        hanzi (哪里: 2-0), and for a written 3-3-3 both 2-2-3 and 3-2-3
//   levels() -> {open: level[], current: level|null} | null
//        next() -> trial with {n, voice, clip} or null (time is up, or `plan` is used up)
//        answer() -> {correct, wrong_syllables, playlist:[clip ids], event}   playlist is empty when correct
//        drain() -> the tone_trial events not yet handed out (the caller writes them: every 10 trials and at the end)
//        accuracy() -> [{tag, correct, n}] by tone pair (tone.single for single syllables) within this block
// Planner check: words with any sandhi (incl. written 3-3) are left out of tone trials: the heard tones differ from the
// written ones, so there is no unambiguous answer. So tone.pair.3-3 gets no evidence from single words.
// Planner check: `fail_tags` is added to the tone_trial payload (which of `tags` this trial failed).
import { trialTags, itemTags, normTone, toneTags, createTagState, applyTrial, statsList, weakSet, singleSet } from './tags.js';
import { lapsePattern } from './ladder.js';
import { pairKey, pickByNeed, owedSounds, soundOf } from './missed.js';
import { uuidv7, defaultRand } from './util.js';

export const VOICE_REAL = 'real-ChenWang';
export const VOICE_SINGLE = 'zh-CN-XiaoxiaoNeural';
export const soloVoice = (have) => [VOICE_REAL, VOICE_SINGLE].find((v) => have.includes(v)) || null;
export const MIX = { single: 0.3, disyllable: 0.5, pair: 0.2 };
export const POOL = { weak: 0.5, lapse: 0.3, random: 0.2 };
export const LEVEL_WINDOW = 20;
export const LEVEL_PASS = 0.85;
export const NEWEST_SHARE = 0.6;
export const DUO_MIN = 12;
export const FOCUS_SHARE = 0.4;
export const RETRY_GAPS = [3, 8];
export const RETRY_EXTRA = 12;
const RETRY_TRIES = 3;
const RETRY_MIN_GAP = 2; // never straight after the answer was shown
const HOT_PAIRS = 0.5;
const HOT_WORDS = 0.25;
const WEAK_TONE = 1.5; // a weak tone is asked this much more often than another: never so often that it gives itself away
const DAY = 86400000;

const MARK = { 1: '\u0304', 2: '\u0301', 3: '\u030c', 4: '\u0300' };
const MARKS_RE = /[\u0304\u0301\u030c\u0300]/g;

export function baseSyl(s) { return String(s).normalize('NFD').replace(MARKS_RE, '').normalize('NFC').toLowerCase(); }

export function markSyl(s, tone) {
  const plain = String(s).normalize('NFD').replace(MARKS_RE, '');
  const mark = MARK[tone];
  if (!mark) return plain.normalize('NFC');
  const low = plain.toLowerCase();
  let at = low.indexOf('a');
  if (at < 0) at = low.indexOf('e');
  if (at < 0) at = low.indexOf('ou');
  if (at < 0) { for (let i = low.length - 1; i >= 0; i--) if ('iou'.includes(low[i])) { at = i; break; } }
  if (at < 0) at = 0;
  const end = at + (plain[at + 1] === '\u0308' ? 2 : 1); // after the diaeresis of u-umlaut
  return (plain.slice(0, end) + mark + plain.slice(end)).normalize('NFC');
}

const sandhied = (w) => (w.sandhi || []).length > 0
  || (w.syl || []).some((x, i) => i + 1 < w.syl.length && x.t === 3 && w.syl[i + 1].t === 3);

export function toneWords(list) {
  return (list || []).filter((w) => w.tone_clips && Object.keys(w.tone_clips).length > 0 && (w.syl || []).length > 0
    && w.syl.every((x) => x.t != null) && !sandhied(w));
}

// a word whose heard tones differ from its written ones, with one unambiguous heard pattern (2 to 4 syllables)
export function sandhiWords(list) {
  return (list || []).filter((w) => {
    const syl = w.syl || [];
    const heard = w.spoken_syl || [];
    return w.tone_clips && Object.keys(w.tone_clips).length > 0 && sandhied(w)
      && syl.length >= 2 && syl.length <= 4 && heard.length === syl.length
      && syl.every((x) => x.t != null) && heard.every((x) => x.t != null)
      && normTone(heard[0].t) > 0 && pattern(heard) !== pattern(syl) && !twoThirds(heard.map((x) => normTone(x.t)));
  });
}

const RULE_TAG = { '3-3': '33', yi: 'yi', bu: 'bu' };
export function sandhiTags(word) {
  const rules = (word.sandhi || []).map((e) => RULE_TAG[e.rule]).filter(Boolean);
  return [...new Set(rules.length ? rules : ['33'])].map((r) => `tone.sandhi.${r}`);
}

// a 3-3 is never heard as such (it sounds like 2-3), so no option may hold one
const twoThirds = (tones) => tones.some((t, i) => t === 3 && tones[i + 1] === 3);

// heard patterns that are also right for a word, so they are never offered as a wrong answer
const NEVER_WRONG = { '哪里': ['2-0'] };

export function alsoHeard(word, tones) {
  if ((NEVER_WRONG[word.hanzi] || []).includes(tones.join('-'))) return true;
  const written = word.syl.map((x) => normTone(x.t));
  return written.some((t, i) => t === 3 && written[i + 1] === 3 && written[i + 2] === 3
    && (tones[i] === 2 || tones[i] === 3) && tones[i + 1] === 2 && tones[i + 2] === 3);
}

export function playableWords(list, has) {
  return (list || []).map((w) => {
    const out = { ...w };
    if (w.tone_clips) {
      const left = Object.entries(w.tone_clips).filter(([, id]) => has(id));
      out.tone_clips = left.length ? Object.fromEntries(left) : undefined;
      if (!left.length) out.tone_wait = true;
    }
    if (w.clips && w.clips.v1 && !has(w.clips.v1)) out.clips = { ...w.clips, v1: null };
    return out;
  });
}

export function lapsePool(reviews = [], events = [], now = 0) {
  const last = new Map();
  for (const r of reviews) {
    if (r.synthetic || r.type !== 'L1') continue;
    const a = last.get(r.item_id) || [];
    a.push(r.rating);
    if (a.length > 5) a.shift();
    last.set(r.item_id, a);
  }
  const out = new Set();
  for (const [id, a] of last) if (lapsePattern(a)) out.add(id); // design 8.1: no tag fail, only priority here
  for (const e of events) {
    const p = e.type === 'introduce' && e.payload;
    if (p && !p.seed && !p.probable && now - e.ts <= 7 * DAY) out.add(p.item_id);
  }
  return out;
}

function shuffle(a, rand) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; }
  return x;
}
const pickOne = (a, rand) => a[Math.floor(rand() * a.length)];

const option = (syl) => ({ label: syl.map((x) => x.s).join(' '), syl });

export function singleTrial(word) {
  const base = word.syl[0].s;
  const options = [1, 2, 3, 4].map((t) => option([{ s: markSyl(base, t), t }]));
  return { kind: 'single', contrast: null, item_id: word.id, word, options, answer: word.syl[0].t - 1 };
}

const bases = (w) => w.syl.map((x) => baseSyl(x.s)).join(' ');
const pattern = (syl) => syl.map((x) => normTone(x.t)).join('-');

export function disyllableTrial(word, words, rand = defaultRand) {
  const truth = pattern(word.syl);
  const b = bases(word);
  const real = new Set(words.filter((w) => w.syl.length === 2 && bases(w) === b).map((w) => pattern(w.syl)));
  const all = [];
  for (const x of [1, 2, 3, 4]) {
    for (const y of [1, 2, 3, 4, 0]) {
      const p = `${x}-${y}`;
      // a 3-3 option would sound exactly like a written 2-3
      if (p !== truth && !(p === '3-3' && truth === '2-3') && !alsoHeard(word, [x, y])) all.push({ p, tones: [x, y] });
    }
  }
  const mixed = shuffle(all, rand);
  const wrong = [...mixed.filter((c) => real.has(c.p)), ...mixed.filter((c) => !real.has(c.p))].slice(0, 3);
  const opts = shuffle([{ p: truth, tones: word.syl.map((x) => normTone(x.t)) }, ...wrong], rand);
  return {
    kind: 'disyllable', contrast: null, item_id: word.id, word,
    options: opts.map((c) => option(word.syl.map((x, i) => ({ s: markSyl(x.s, c.tones[i]), t: c.tones[i] })))),
    answer: opts.findIndex((c) => c.p === truth),
  };
}

export function sandhiTrial(word, rand = defaultRand) {
  const heard = word.spoken_syl.map((x) => normTone(x.t));
  const written = word.syl.map((x) => normTone(x.t)).join('-');
  const truth = heard.join('-');
  let all = [[]];
  heard.forEach((_, i) => { all = all.flatMap((head) => (i ? [1, 2, 3, 4, 0] : [1, 2, 3, 4]).map((t) => [...head, t])); });
  const off = (tones) => tones.filter((t, i) => t !== heard[i]).length;
  // the written tones are the tempting wrong answer; then the patterns closest to what was heard
  const rank = (tones) => (tones.join('-') === written ? 0 : off(tones));
  const wrong = shuffle(all.filter((c) => c.join('-') !== truth && !twoThirds(c) && !alsoHeard(word, c)), rand)
    .sort((a, b) => rank(a) - rank(b)).slice(0, 3);
  const opts = shuffle([heard, ...wrong], rand);
  return {
    kind: 'sandhi', contrast: null, item_id: word.id, word,
    options: opts.map((tones) => option(word.spoken_syl.map((x, i) => ({ s: markSyl(x.s, tones[i]), t: tones[i] })))),
    answer: opts.findIndex((tones) => tones.join('-') === truth),
  };
}

export function trialLevel(p) {
  if (p.drill) return null;
  if (p.kind === 'pair') return null;
  if (p.level >= 1 && p.level <= 4) return p.level;
  if (p.kind === 'sandhi') return 4;
  return p.kind === 'single' ? 1 : p.kind === 'disyllable' ? 2 : null;
}

export function createLevelState(events = []) {
  const last = new Map(); // level -> its last LEVEL_WINDOW results
  const passed = new Set();
  const played = new Set(); // levels a trial was served from: they stay open
  function apply(p) {
    const level = p.context === 'block' ? trialLevel(p) : null;
    if (!level) return;
    if (p.level === level) played.add(level);
    const a = last.get(level) || [];
    a.push(p.correct ? 1 : 0);
    if (a.length > LEVEL_WINDOW) a.shift();
    last.set(level, a);
    if (a.length >= LEVEL_WINDOW && a.reduce((x, y) => x + y, 0) >= LEVEL_PASS * LEVEL_WINDOW - 1e-9) passed.add(level);
  }
  events.filter((e) => e.type === 'tone_trial').sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
    .forEach((e) => apply(e.payload));
  // `available` = the levels that have words, ascending; a level without words is stepped over
  function open(available) {
    const out = [];
    let next = true;
    for (const level of available) {
      const is = next || played.has(level);
      if (is) out.push(level);
      next = is && passed.has(level);
    }
    return out;
  }
  return { apply, open };
}

export function pairTrial(pair, byId, rand = defaultRand) {
  const sides = rand() < 0.5 ? [pair.a, pair.b] : [pair.b, pair.a];
  const word = byId.get(sides[0]);
  const ids = shuffle(sides, rand);
  return {
    kind: 'pair', contrast: pair.kind, syl_index: pair.syl_index, item_id: word.id, word, other: byId.get(sides[1]),
    options: ids.map((id) => {
      const w = byId.get(id);
      return { id, hanzi: w.hanzi, label: `${w.hanzi} ${w.syl.map((x) => x.s).join(' ')}`, syl: w.syl };
    }),
    answer: ids.indexOf(sides[0]),
  };
}

export function createToneBlock({
  words = [], partnerWords = [], pairs = [], stats = [], lapse = new Set(), rand = defaultRand, now = Date.now,
  minutes = 5, device = 'phone', context = 'block', plan = null, duo = null, history = [], focus = null,
  retry = false, missed = new Map(),
}) {
  plan = plan && plan.slice(); // retries are put into it
  const pool = toneWords(words);
  // a pair side may be an item with only its word clip (Xiaoxiao)
  // (not one whose tone clips are still to be downloaded: it waits for them)
  const sided = words.map((w) => (!w.tone_clips && !w.tone_wait && w.clips && w.clips.v1 ? { ...w, tone_clips: { [VOICE_SINGLE]: w.clips.v1 } } : w));
  const byId = new Map(toneWords([...partnerWords, ...sided]).map((w) => [w.id, w]));
  const usablePairs = pairs.filter((p) => byId.has(p.a) && byId.has(p.b));
  const tagState = createTagState();
  for (const r of stats) {
    // `block` = the tone exit rule's own buffer (rows stored before it existed: rebuilt from `recent`)
    const block = (r.block || r.recent.filter((x) => x.block).slice(-20)).slice();
    tagState.set(r.tag, { ...r, recent: r.recent.slice(), block });
  }
  const start = now();
  const used = new Map(); // voice -> times
  const pending = [];
  const byPair = new Map();
  let cur = null; let n = 0; let right = 0; let planAt = 0; let lastItem = null;
  const hotSounds = owedSounds(missed);
  let lastKey = null; // the contrast just asked
  let owed = []; let extra = 0; // retries: [{due, t}] of a timed block; how many a plan got

  const eligible = {
    single: pool.filter((w) => w.syl.length === 1 && w.syl[0].t >= 1 && w.syl[0].t <= 4),
    disyllable: pool.filter((w) => w.syl.length === 2 && w.syl[0].t >= 1),
    pair: usablePairs,
  };

  // S12: the pools of each level (see the header); `levelled` is off without `duo`, and when no level has a word
  const pools = {};
  const levelState = createLevelState(history);
  if (duo && Array.isArray(duo.words) && !plan) {
    const mine = new Set(duo.words.map((w) => w.id));
    const prefer = (list) => { const own = list.filter((w) => mine.has(w.id)); return own.length >= DUO_MIN ? own : list; };
    const sylCount = (p) => byId.get(p.a).syl.length;
    const own = [...eligible.single, ...eligible.disyllable].filter((w) => mine.has(w.id));
    pools[1] = { single: prefer(eligible.single), pair: usablePairs.filter((p) => sylCount(p) === 1) };
    pools[2] = { disyllable: prefer(eligible.disyllable), pair: usablePairs.filter((p) => sylCount(p) > 1) };
    if (own.length >= DUO_MIN) {
      pools[3] = { single: own.filter((w) => w.syl.length === 1), disyllable: own.filter((w) => w.syl.length === 2) };
    }
    pools[4] = { sandhi: prefer(sandhiWords(words)) };
  }
  const available = [1, 2, 3, 4].filter((n) => pools[n] && Object.entries(pools[n]).some(([k, v]) => k !== 'pair' && v.length));
  const levelled = available.length > 0;
  // one-syllable recordings still downloading: level 1 is missing for now, so what is served opens no later level
  const waiting = !available.includes(1) && words.some((w) => (w.syl || []).length === 1 && w.tone_wait);

  function drawLevel() {
    const open = levelState.open(available);
    const newest = open[open.length - 1];
    return open.length === 1 || rand() < NEWEST_SHARE ? newest : pickOne(open.slice(0, -1), rand);
  }

  function buckets(kind, all = eligible[kind]) {
    const list = statsList(tagState);
    const weak = weakSet(list);
    if (kind === 'pair') {
      const isWeak = (p) => (/^(init|final)\./.test(p.kind) ? weak.has(p.kind)
        : toneTags(byId.get(p.a).syl).some((t) => weak.has(t)) || toneTags(byId.get(p.b).syl).some((t) => weak.has(t)));
      return { weak: all.filter(isWeak), lapse: all.filter((p) => lapse.has(p.a) || lapse.has(p.b)), random: all };
    }
    const tagsOf = (w) => (kind === 'sandhi' ? [...itemTags(w), ...sandhiTags(w)] : [...itemTags(w)]);
    return {
      weak: all.filter((w) => tagsOf(w).some((t) => weak.has(t))),
      lapse: all.filter((w) => lapse.has(w.id)),
      random: all,
    };
  }

  function drawKind(from) {
    const kinds = Object.keys(from).filter((k) => from[k].length);
    const share = (k) => MIX[k] ?? 1; // 'sandhi' is alone in its level
    let x = rand() * kinds.reduce((a, k) => a + share(k), 0);
    for (const k of kinds) { x -= share(k); if (x < 0) return k; }
    return kinds[kinds.length - 1] || null;
  }

  // one-syllable trials: the tone first, then a word, so every tone keeps coming whatever the pool holds
  function toneFirst(list, all) {
    const weak = weakSet(statsList(tagState));
    const have = [1, 2, 3, 4].filter((t) => all.some((w) => w.syl[0].t === t));
    const share = (t) => (weak.has(`tone.single.${t}`) ? WEAK_TONE : 1);
    let x = rand() * have.reduce((a, t) => a + share(t), 0);
    let tone = have[have.length - 1];
    for (const t of have) { x -= share(t); if (x < 0) { tone = t; break; } }
    const of = (l) => l.filter((w) => w.syl[0].t === tone);
    return of(list).length ? of(list) : of(all);
  }

  const contrastOf = (t) => (t && (t.kind === 'pair' ? pairKey(t.word, t.other)
    : t.kind === 'disyllable' && t.options.length === 2 ? t.options.map((o) => pattern(o.syl)).sort().join('|') : null));

  const pairOf = ([a, b], voices) => {
    const side = rand() < 0.5 ? 0 : 1;
    const only = (w) => (voices ? { ...w, tone_clips: Object.fromEntries(voices.map((v) => [v, w.tone_clips[v]])) } : w);
    const two = [only(a), only(b)];
    return {
      kind: 'pair', contrast: 'tone', syl_index: 0, item_id: two[side].id, word: two[side], other: two[1 - side],
      options: two.map((w) => ({ label: w.syl.map((x) => x.s).join(' '), syl: w.syl })), answer: side,
    };
  };

  // the two-way question a miss brings back; null when the mix-up was not between two sounds
  function retryOf(t, choice, wrong) {
    const tag = { retry: true, chain: t.chain || { n: 0 }, ...(t.drill ? { drill: t.drill, step: t.step } : {}) };
    if (t.kind === 'pair') {
      const sides = t.from ? t.from.sides : [t.word, t.other];
      const voices = t.from ? [pickOne(t.from.voices, rand)] : null;
      return { ...pairOf(sides, voices), contrast: t.contrast, syl_index: t.syl_index, ...(t.from ? { from: t.from } : {}), ...tag };
    }
    const picked = t.options[choice].syl;
    if (t.kind === 'single') {
      const want = [t.word.syl[0].t, picked[0].t];
      const two = usablePairs.filter((p) => p.kind === 'tone').map((p) => [byId.get(p.a), byId.get(p.b)])
        .filter((s) => s[0].syl.length === 1 && want.includes(s[0].syl[0].t) && want.includes(s[1].syl[0].t));
      const same = two.filter((s) => s.every((w) => baseSyl(w.syl[0].s) === baseSyl(t.word.syl[0].s)));
      const list = same.length ? same : two; // no such pair: the same two tones on another syllable
      return list.length ? { ...pairOf(pickOne(list, rand)), ...tag } : null;
    }
    if (t.kind !== 'disyllable' || wrong.length !== 1) return null;
    // the same word would have the same answer again: another word, of either pattern
    const pats = [t.word.syl, picked].map((syl) => syl.map((x) => normTone(x.t)));
    const fits = [0, 1].map((i) => eligible.disyllable.filter((w) => w.id !== t.word.id && pattern(w.syl) === pats[i].join('-') && !alsoHeard(w, pats[1 - i])));
    if (!fits[0].length || !fits[1].length || pats.some((p) => p.join('-') === '3-3')) return null;
    const side = rand() < 0.5 ? 0 : 1;
    const word = pickOne(fits[side], rand);
    const options = pats.map((p) => {
      const syl = word.syl.map((x, i) => ({ s: markSyl(baseSyl(x.s), p[i]), t: p[i] }));
      return { label: syl.map((x) => x.s).join(' '), syl };
    });
    const flip = rand() < 0.5; // the right pattern of the first question is not always on the left
    return { kind: 'disyllable', contrast: null, item_id: word.id, word, options: flip ? options.reverse() : options, answer: flip ? 1 - side : side, ...tag };
  }

  function owe(t, choice, wrong) {
    let least = 0;
    let chain = t.chain; // the retries of one miss share a count
    for (const gap of t.retry ? RETRY_GAPS.slice(0, 1) : RETRY_GAPS) {
      if (chain && chain.n >= RETRY_TRIES) return;
      const r = retryOf(t, choice, wrong);
      if (!r) return;
      chain = chain || r.chain;
      r.chain = chain;
      if (!plan) { if (owed.length < RETRY_EXTRA) { owed.push({ due: n + gap, t: r }); chain.n++; } continue; }
      const key = contrastOf(r);
      let at = Math.min(planAt + gap - 1, plan.length);
      while (at < plan.length && (contrastOf(plan[at]) === key || contrastOf(plan[at - 1]) === key)) at++;
      if (contrastOf(plan[at - 1]) === key) return;
      if (extra >= RETRY_EXTRA || at - planAt < least + RETRY_MIN_GAP) return; // no room left: it is asked more next time
      plan.splice(at, 0, r);
      extra++;
      chain.n++;
      least = at - planAt;
    }
  }

  function dueRetry() {
    const at = owed.findIndex((o) => o.due <= n + 1 && o.t.item_id !== lastItem && contrastOf(o.t) !== lastKey);
    return at < 0 ? null : owed.splice(at, 1)[0].t;
  }

  function draw() {
    const again = dueRetry();
    if (again) return { ...again, pool: 'retry' };
    if (focus && rand() < FOCUS_SHARE) {
      let t = focus.next();
      for (let i = 0; t && t.item_id === lastItem && i < 5; i++) t = focus.next(); // not the word just revealed
      if (t) return { ...t, pool: 'focus' };
    }
    const level = levelled ? drawLevel() : null;
    const from = level ? pools[level] : eligible;
    const kind = drawKind(from);
    if (!kind) return null;
    const x = rand();
    const name = x < POOL.weak ? 'weak' : x < POOL.weak + POOL.lapse ? 'lapse' : 'random';
    const b = buckets(kind, from[kind]);
    let list = b[name].length ? b[name] : b.random; // an empty pool's share goes to the random pool
    if (kind !== 'pair' && kind !== 'sandhi' && hotSounds.size && rand() < HOT_WORDS) {
      const owing = from[kind].filter((w) => hotSounds.has(soundOf(w)));
      if (owing.length) list = owing;
    }
    if (kind === 'single') {
      const other = (l) => l.filter((w) => w.id !== lastItem);
      list = toneFirst(other(list), other(b.random).length ? other(b.random) : b.random);
    }
    const isLast = (e) => (kind === 'pair' ? e.a === lastItem || e.b === lastItem : e.id === lastItem);
    if (list.some((e) => !isLast(e))) list = list.filter((e) => !isLast(e));
    const hot = kind === 'pair' ? from.pair.filter((e) => !isLast(e))
      .map((e) => ({ e, need: missed.get(pairKey(byId.get(e.a), byId.get(e.b))) || 0 })).filter((h) => h.need) : [];
    const e = hot.length && rand() < HOT_PAIRS ? pickByNeed(hot, rand).e : pickOne(list, rand);
    let t;
    if (kind === 'pair') t = pairTrial(e, byId, rand);
    else if (kind === 'single') t = singleTrial(e);
    else if (kind === 'sandhi') t = sandhiTrial(e, rand);
    else t = disyllableTrial(e, pool, rand);
    t.pool = name;
    if (level && !waiting) t.level = level;
    return t;
  }

  // a pair trial tests one syllable only; other kinds test them all
  const tested = (t) => (t.kind === 'pair' ? t.syl_index || 0 : null);

  function voiceFor(t) {
    let have = Object.keys(t.word.tone_clips);
    // both words of a pair in the same voice: a voice only one of them has would give the answer away
    const shared = t.kind === 'pair' ? have.filter((v) => t.other.tone_clips[v]) : [];
    if (shared.length) have = shared;
    const single = singleSet(statsList(tagState));
    const tags = t.kind === 'sandhi' ? sandhiTags(t.word) : trialTags(t.word.syl, t.contrast, [], tested(t)).tags;
    if (tags.some((x) => single.has(x)) && soloVoice(have)) return soloVoice(have);
    const min = Math.min(...have.map((v) => used.get(v) || 0));
    return pickOne(have.filter((v) => (used.get(v) || 0) === min), rand);
  }

  const timeUp = () => !plan && now() - start >= minutes * 60000;

  function next() {
    cur = null;
    if (timeUp()) return null;
    const t = plan ? (plan[planAt] ? { ...plan[planAt++] } : null) : draw();
    if (!t) return null;
    t.voice = voiceFor(t);
    used.set(t.voice, (used.get(t.voice) || 0) + 1);
    t.clip = t.word.tone_clips[t.voice];
    t.n = ++n;
    lastItem = t.item_id;
    lastKey = contrastOf(t);
    cur = t;
    return t;
  }

  const clipIn = (w, voice) => (w ? w.tone_clips[voice] || Object.values(w.tone_clips)[0] : null);

  function pickedClip(t, choice, wrong) {
    if (t.kind === 'pair') return clipIn(t.other, t.voice);
    const picked = t.options[choice].syl;
    const sound = (syl) => `${syl.map((x) => baseSyl(x.s)).join(' ')}|${pattern(syl)}`;
    const want = sound(picked);
    let w = pool.find((x) => sound(x.syl) === want);
    if (!w && t.kind === 'disyllable' && wrong.length) { // not a real word: the confused syllable in the picked tone
      const one = sound([picked[wrong[0]]]);
      w = pool.find((x) => sound(x.syl) === one);
    }
    return clipIn(w, t.voice);
  }

  function answer(choice, rtMs = 0) {
    if (!cur) throw new Error('tone_block.answer: no open trial');
    const t = cur;
    cur = null;
    const correct = choice === t.answer;
    let wrong = [];
    if (!correct) {
      if (t.kind === 'pair') wrong = [t.syl_index || 0];
      else {
        const truth = t.kind === 'sandhi' ? t.word.spoken_syl : t.word.syl;
        wrong = truth.map((x, i) => i).filter((i) => normTone(t.options[choice].syl[i].t) !== normTone(truth[i].t));
      }
    }
    // a sandhi trial is evidence for its rule only, never for a tone.single / tone.pair tag
    const { tags, fail_tags } = t.kind === 'sandhi'
      ? { tags: sandhiTags(t.word), fail_tags: correct ? [] : sandhiTags(t.word) }
      : trialTags(t.word.syl, t.contrast, wrong, tested(t));
    const ts = now();
    const payload = {
      context: t.drill || t.retry ? 'drill' : context, // two answers only: kept out of the four-way statistics
      item_id: t.item_id, kind: t.kind, contrast: t.contrast, voice: t.voice,
      options: t.options.map((o) => o.label), choice: t.options[choice] ? t.options[choice].label : null,
      correct, wrong_syllables: wrong, tags, fail_tags, rt_ms: Math.max(0, Math.round(rtMs)),
      ...(t.level ? { level: t.level } : {}),
      ...(t.drill ? { drill: t.drill, step: t.step } : {}),
      ...(t.retry ? { retry: true } : {}),
    };
    const event = { id: uuidv7(ts, rand), device, ts, type: 'tone_trial', payload };
    pending.push(event);
    applyTrial(tagState, payload, ts);
    levelState.apply(payload);
    if (retry && !correct && t.options[choice]) owe(t, choice, wrong);
    if (correct) right++;
    const prefix = { single: 'tone.single.', disyllable: 'tone.pair.', sandhi: 'tone.sandhi.' }[t.kind];
    const groups = prefix ? tags.filter((x) => x.startsWith(prefix)) : [];
    for (const g of groups) {
      const r = byPair.get(g) || { tag: g, correct: 0, n: 0 };
      r.n++; if (correct) r.correct++;
      byPair.set(g, r);
    }
    // a sandhi option has no word to play for comparison: the word is heard twice
    const picked = correct || t.kind === 'sandhi' ? null : pickedClip(t, choice, wrong);
    const playlist = correct ? [] : [t.clip, picked, t.clip].filter(Boolean);
    return { correct, wrong_syllables: wrong, playlist, event };
  }

  return {
    next, answer,
    current: () => cur,
    levels: () => (levelled ? { open: levelState.open(available), current: (cur && cur.level) || null } : null),
    total: () => (plan ? plan.length : null),
    done: () => timeUp() || (!!plan && planAt >= plan.length && !cur),
    drain: () => pending.splice(0),
    summary: () => ({ n: n - (cur ? 1 : 0), correct: right, msLeft: Math.max(0, start + minutes * 60000 - now()) }),
    accuracy: () => [...byPair.values()].sort((a, b) => (a.tag < b.tag ? -1 : 1)),
  };
}
