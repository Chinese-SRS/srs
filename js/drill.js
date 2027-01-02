// drill.js - two-way sound drills: one contrast, two answers, each side asked equally often (docs/S19_drills.md). No DOM. API:
//   DRILLS -> [{id, group:'tone'|'cons', a, b, note?:[a, b]}]   id 'tone.2-3' | 'init.x-sh'; a, b = tones or pinyin initials
//   drillById(id)
//   drillState(id, events) -> {step, steps, passed, n, rate}   steps: 1 one voice, 2 every voice, 3 (tones) inside two-syllable
//        words. A step is passed when 20 answers in a row of it are >= 85% right (chance is 50%). rate = the last 20
//        answers of this drill at any step, null before the first. Derived from tone_trial events only.
//   drillSource(id, {words, pairs, partnerWords?, step, rand, missed?}) -> {next() -> trial | null}   endless; null = no audio
//        for it. `missed` = missedPairs(events): those pairs come up more, each about HOT_EACH of the trials, together <= HOT_MAX
//        trial: as pairTrial / disyllableTrial of tone_block.js, with {drill, step}, no hanzi on the options, and one voice
//        that both sides have
//   drillMissed(id, {words, pairs, partnerWords?, missed}) -> [{a, b, need}]   the pairs still owed, most first; as drillSample
//   drillSample(id, {words, pairs, partnerWords?}) -> {a, b} | null   one pair in one voice: {word, syl, clip}
//   focusDrill(events) -> tone drill id | null: 2-3 until it is passed, then the tone pair he mixes up most
import { toneWords, markSyl, baseSyl, alsoHeard, soloVoice, VOICE_SINGLE } from './tone_block.js';
import { splitSyl } from './ipa.js';
import { pairKey, patternKey, pickByNeed } from './missed.js';
import { normTone } from './tags.js';
import { defaultRand } from './util.js';

export const DRILL_WINDOW = 20;
export const DRILL_PASS = 0.85;
export const DRILL_LENGTH = 20;
const FOCUS_ERRORS = 3; // mix-ups among the last FOCUS_LAST block trials that make another tone pair the focus
const FOCUS_LAST = 200;
export const HOT_EACH = 0.12; // a missed pair is about 2 of the 20 questions: more would teach the recording, not the sound
export const HOT_MAX = 0.5;
const MIN_VARIED = 3; // step 2 uses only pairs with several voices when there are this many of them

const P = { ap: 'alveolo-palatal', re: 'retroflex', al: 'alveolar' };
const cons = (a, b, x, y) => ({ id: `init.${a}-${b}`, group: 'cons', a, b, note: [x, y] });
export const DRILLS = [
  ...[[2, 3], [1, 2], [1, 3], [1, 4], [2, 4], [3, 4]].map(([a, b]) => ({ id: `tone.${a}-${b}`, group: 'tone', a, b })),
  cons('x', 'sh', P.ap, P.re), cons('j', 'zh', P.ap, P.re), cons('q', 'ch', P.ap, P.re),
  cons('j', 'q', 'unaspirated', 'aspirated'), cons('zh', 'ch', 'unaspirated', 'aspirated'),
  cons('j', 'x', 'affricate', 'fricative'), cons('q', 'x', 'affricate', 'fricative'),
  cons('zh', 'z', P.re, P.al), cons('ch', 'c', P.re, P.al), cons('sh', 's', P.re, P.al),
  cons('b', 'p', 'unaspirated', 'aspirated'), cons('d', 't', 'unaspirated', 'aspirated'), cons('g', 'k', 'unaspirated', 'aspirated'),
  cons('r', 'l', 'approximant', 'lateral'),
];
export const drillById = (id) => DRILLS.find((d) => d.id === id) || null;

const byTime = (a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1);

export function drillState(id, events = []) {
  const d = drillById(id);
  const steps = d && d.group === 'tone' ? 3 : 2;
  // S20: one-syllable tone answers given to a computer voice do not count, its tones were too blurred
  // S21: a retry comes minutes after its answer was shown, so it does not count either
  const mine = events.filter((e) => e.type === 'tone_trial' && e.payload && e.payload.drill === id && !e.payload.retry
    && !(steps === 3 && e.payload.step < 3 && /^zh-/.test(e.payload.voice || ''))).sort(byTime);
  let step = 1; let passed = false; let buf = [];
  for (const { payload: p } of mine) {
    if (passed || p.step !== step) continue;
    buf.push(p.correct ? 1 : 0);
    if (buf.length > DRILL_WINDOW) buf.shift();
    if (buf.length < DRILL_WINDOW || buf.reduce((x, y) => x + y, 0) < DRILL_PASS * DRILL_WINDOW - 1e-9) continue;
    buf = [];
    if (step === steps) passed = true; else step++;
  }
  const last = mine.slice(-DRILL_WINDOW);
  return { step, steps, passed, n: mine.length, rate: last.length ? last.filter((e) => e.payload.correct).length / last.length : null };
}

function shuffle(a, rand) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; }
  return x;
}
const pickOne = (a, rand) => a[Math.floor(rand() * a.length)];

// a side may be an item with only its word clip (the one voice)
const clipsOf = (w) => w.tone_clips || (!w.tone_wait && w.clips && w.clips.v1 ? { [VOICE_SINGLE]: w.clips.v1 } : {});
const sideOf = (d, w) => { const x = d.group === 'tone' ? w.syl[0].t : splitSyl(w.syl[0].s).ini; return x === d.a ? 0 : x === d.b ? 1 : -1; };

// [{sides: [word of a, word of b], voices}] - one-syllable pairs of this contrast with a voice both sides have
function pairsOf(d, { words, pairs, partnerWords = [] }) {
  const sided = [...partnerWords, ...words].map((w) => ({ ...w, tone_clips: clipsOf(w) }));
  const byId = new Map(toneWords(sided).filter((w) => w.syl.length === 1).map((w) => [w.id, w]));
  const out = [];
  for (const p of pairs || []) {
    if (d.group === 'tone' ? p.kind !== 'tone' : !p.kind.startsWith('init.')) continue;
    const two = [byId.get(p.a), byId.get(p.b)];
    if (!two[0] || !two[1]) continue;
    const at = two.map((w) => sideOf(d, w));
    if (at[0] < 0 || at[1] < 0 || at[0] === at[1]) continue;
    const sides = at[0] === 0 ? two : [two[1], two[0]];
    const voices = Object.keys(sides[0].tone_clips).filter((v) => sides[1].tone_clips[v]);
    if (voices.length) out.push({ sides, voices });
  }
  return out;
}

const oneVoice = (w, voice) => ({ ...w, tone_clips: { [voice]: w.tone_clips[voice] } });
const option = (syl) => ({ label: syl.map((x) => x.s).join(' '), syl });

// step 3: the word as it is against the same word with one tone of the contrast swapped; never a 3-3 (heard as 2-3) or a
// pattern that is also right for the word
function wordTrials(d, words) {
  const out = [];
  for (const w of toneWords(words)) {
    if (w.syl.length !== 2 || !(w.syl[0].t >= 1)) continue;
    const tones = w.syl.map((x) => normTone(x.t));
    for (const i of [0, 1]) {
      const side = tones[i] === d.a ? 0 : tones[i] === d.b ? 1 : -1;
      if (side < 0) continue;
      const other = tones.slice();
      other[i] = side ? d.a : d.b;
      if ((other[0] === 3 && other[1] === 3) || alsoHeard(w, other)) continue;
      out.push({ word: w, side, tones: side ? [other, tones] : [tones, other] });
    }
  }
  return out;
}

export function drillSource(id, { words = [], pairs = [], partnerWords = [], step = 1, rand = defaultRand, missed = new Map() }) {
  const d = drillById(id);
  if (!d) return { next: () => null };
  const inWords = step >= 3 && d.group === 'tone' ? wordTrials(d, words) : [];
  const useWords = inWords.some((x) => x.side === 0) && inWords.some((x) => x.side === 1);
  let list = useWords ? [] : pairsOf(d, { words, pairs, partnerWords });
  const solo = soloVoice(list.flatMap((p) => p.voices));
  if (step === 1 && solo) {
    list = list.filter((p) => p.voices.includes(solo)).map((p) => ({ ...p, voices: [solo] }));
  } else if (step > 1) {
    const varied = list.filter((p) => p.voices.length > 1);
    if (varied.length >= MIN_VARIED) list = varied;
  }
  const owed = (key) => missed.get(key) || 0;
  // the contrast first, then the words: homophones (市 事 是...) must not make one contrast most of a drill
  const groups = new Map();
  for (const p of list) { const k = pairKey(...p.sides); groups.set(k, [...(groups.get(k) || []), p]); }
  const keys = [...groups.keys()];
  const hotKeys = keys.map((k) => ({ e: k, need: owed(k) })).filter((h) => h.need);
  const hotWords = inWords.map((x) => ({ e: x, need: owed(patternKey(...x.tones)) })).filter((h) => h.need);
  const hotShare = Math.min(HOT_MAX, HOT_EACH * (useWords ? 2 * new Set(hotWords.map((h) => patternKey(...h.e.tones))).size : hotKeys.length));
  let bag = []; let last = null;
  const nextSide = () => { if (!bag.length) bag = shuffle([0, 0, 0, 1, 1, 1], rand); return bag.pop(); };
  const fresh = (all, key) => { const x = all.filter((e) => key(e) !== last); return x.length ? x : all; };

  function next() {
    const tag = { drill: id, step };
    if (useWords) {
      const side = nextSide();
      const hot = hotWords.filter((h) => h.e.side === side && h.e.word.id !== last);
      const x = hot.length && rand() < hotShare ? pickByNeed(hot, rand).e
        : pickOne(fresh(inWords.filter((e) => e.side === side), (e) => e.word.id), rand);
      last = x.word.id;
      const options = x.tones.map((tones) => option(x.word.syl.map((s, i) => ({ s: markSyl(baseSyl(s.s), tones[i]), t: tones[i] }))));
      return { kind: 'disyllable', contrast: null, item_id: x.word.id, word: x.word, options, answer: side, ...tag };
    }
    if (!list.length) return null;
    const side = nextSide();
    const hot = hotKeys.filter((h) => h.e !== last);
    last = hot.length && rand() < hotShare ? pickByNeed(hot, rand).e : pickOne(fresh(keys, (k) => k), rand);
    const p = pickOne(groups.get(last), rand);
    const voice = pickOne(p.voices, rand);
    const sides = p.sides.map((w) => oneVoice(w, voice));
    return {
      kind: 'pair', contrast: d.group === 'tone' ? 'tone' : kindOf(d), syl_index: 0, item_id: sides[side].id,
      word: sides[side], other: sides[1 - side], options: sides.map((w) => option(w.syl)), answer: side, from: p, ...tag,
    };
  }
  return { next };
}

// the tag the laptop's minimal pairs carry (j, q and x are one group there)
const kindOf = (d) => ('jqx'.includes(d.a) && 'jqx'.includes(d.b) ? 'init.j-q-x' : d.id);

function sample(p, voice) {
  const side = (w) => ({ word: w, syl: w.syl, clip: w.tone_clips[voice] });
  return { a: side(p.sides[0]), b: side(p.sides[1]) };
}

export function drillMissed(id, { missed = new Map(), ...data }) {
  const d = drillById(id);
  const seen = new Set();
  const out = [];
  for (const p of d ? pairsOf(d, data) : []) {
    const key = pairKey(...p.sides);
    if (!missed.get(key) || seen.has(key)) continue; // homophones: one row
    seen.add(key);
    out.push({ ...sample(p, soloVoice(p.voices) || p.voices[0]), need: missed.get(key) });
  }
  return out.sort((x, y) => y.need - x.need);
}

export function drillSample(id, data) {
  const d = drillById(id);
  const list = d ? pairsOf(d, data) : [];
  const solo = soloVoice(list.flatMap((x) => x.voices));
  const p = list.find((x) => x.voices.includes(solo)) || list[0];
  if (!p) return null;
  return sample(p, solo || p.voices[0]);
}

const MARK = { '\u0304': 1, '\u0301': 2, '\u030c': 3, '\u0300': 4 };
const toneOf = (s) => { for (const c of String(s || '').normalize('NFD')) if (MARK[c]) return MARK[c]; return 0; };

export function focusDrill(events = []) {
  if (!drillState('tone.2-3', events).passed) return 'tone.2-3';
  const mixed = new Map();
  const block = events.filter((e) => e.type === 'tone_trial' && e.payload && e.payload.context === 'block').sort(byTime).slice(-FOCUS_LAST);
  for (const { payload: p } of block) {
    if (p.correct || p.kind !== 'single') continue;
    const truth = Number(((p.tags || []).find((t) => t.startsWith('tone.single.')) || '').slice(-1));
    const picked = toneOf(p.choice);
    if (!truth || !picked || truth === picked) continue;
    const id = `tone.${Math.min(truth, picked)}-${Math.max(truth, picked)}`;
    mixed.set(id, (mixed.get(id) || 0) + 1);
  }
  const open = [...mixed].filter(([id, n]) => n >= FOCUS_ERRORS && drillById(id) && !drillState(id, events).passed);
  return open.length ? open.sort((x, y) => y[1] - x[1])[0][0] : null;
}
