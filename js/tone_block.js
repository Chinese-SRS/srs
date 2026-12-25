// tone_block.js - daily tone block (design 8.4) and the trial makers placement Part B reuses. No DOM, no clock of its own. API:
//   VOICE_SINGLE = 'zh-CN-XiaoxiaoNeural';  MIX (30/50/20), POOL (50/30/20)
//   markSyl(s, tone) -> the syllable's own letters carrying `tone` (0/5 = no mark);  baseSyl(s) -> toneless letters
//   toneWords(list) -> words usable in tone trials: tone_clips present, every syllable has a tone, no sandhi
//   playableWords(list, has) -> copies without the clips has(clipId) rejects (tone_clips and clips.v1); a word left
//        with none is then not usable in a tone trial
//   lapsePool(reviews, events, now) -> Set item ids: >= 2 Again in the last 5 real L1 reviews, or introduced <= 7 days
//        ago (seeds and probable checks are not introductions)
//   singleTrial(word) / disyllableTrial(word, words, rand) / pairTrial(pair, byId, rand) -> trial without voice
//        trial = {kind:'single'|'disyllable'|'pair', contrast, item_id, word, options:[{label, syl, id?, hanzi?}], answer}
//   createToneBlock({words, partnerWords?, pairs?, stats?, lapse?, rand, now, minutes=5, device, context='block', plan?})
//        -> {next(), answer(index, rtMs), done(), drain(), summary(), accuracy(), current()}
//        next() -> trial with {n, voice, clip} or null (time is up, or `plan` is used up)
//        answer() -> {correct, wrong_syllables, playlist:[clip ids], event}   playlist is empty when correct
//        drain() -> the tone_trial events not yet handed out (the caller writes them: every 10 trials and at the end)
//        accuracy() -> [{tag, correct, n}] by tone pair (tone.single for single syllables) within this block
// Planner check: words with any sandhi (incl. written 3-3) are left out of tone trials: the heard tones differ from the
// written ones, so there is no unambiguous answer. So tone.pair.3-3 gets no evidence from single words.
// Planner check: `fail_tags` is added to the tone_trial payload (which of `tags` this trial failed).
import { trialTags, itemTags, normTone, toneTags, createTagState, applyTrial, statsList, weakSet, singleSet } from './tags.js';
import { lapsePattern } from './ladder.js';
import { uuidv7, defaultRand } from './util.js';

export const VOICE_SINGLE = 'zh-CN-XiaoxiaoNeural';
export const MIX = { single: 0.3, disyllable: 0.5, pair: 0.2 };
export const POOL = { weak: 0.5, lapse: 0.3, random: 0.2 };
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

export function playableWords(list, has) {
  return (list || []).map((w) => {
    const out = { ...w };
    if (w.tone_clips) {
      const left = Object.entries(w.tone_clips).filter(([, id]) => has(id));
      out.tone_clips = left.length ? Object.fromEntries(left) : undefined;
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
      if (p !== truth && !(p === '3-3' && truth === '2-3')) all.push({ p, tones: [x, y] });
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
  minutes = 5, device = 'phone', context = 'block', plan = null,
}) {
  const pool = toneWords(words);
  // a pair side may be an item with only its word clip (Xiaoxiao)
  const sided = words.map((w) => (!w.tone_clips && w.clips && w.clips.v1 ? { ...w, tone_clips: { [VOICE_SINGLE]: w.clips.v1 } } : w));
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

  const eligible = {
    single: pool.filter((w) => w.syl.length === 1 && w.syl[0].t >= 1 && w.syl[0].t <= 4),
    disyllable: pool.filter((w) => w.syl.length === 2 && w.syl[0].t >= 1),
    pair: usablePairs,
  };

  function buckets(kind) {
    const list = statsList(tagState);
    const weak = weakSet(list);
    const all = eligible[kind];
    if (kind === 'pair') {
      const isWeak = (p) => (/^(init|final)\./.test(p.kind) ? weak.has(p.kind)
        : toneTags(byId.get(p.a).syl).some((t) => weak.has(t)) || toneTags(byId.get(p.b).syl).some((t) => weak.has(t)));
      return { weak: all.filter(isWeak), lapse: all.filter((p) => lapse.has(p.a) || lapse.has(p.b)), random: all };
    }
    return {
      weak: all.filter((w) => [...itemTags(w)].some((t) => weak.has(t))),
      lapse: all.filter((w) => lapse.has(w.id)),
      random: all,
    };
  }

  function drawKind() {
    const kinds = Object.keys(MIX).filter((k) => eligible[k].length);
    let x = rand() * kinds.reduce((a, k) => a + MIX[k], 0);
    for (const k of kinds) { x -= MIX[k]; if (x < 0) return k; }
    return kinds[kinds.length - 1] || null;
  }

  function draw() {
    const kind = drawKind();
    if (!kind) return null;
    const x = rand();
    const name = x < POOL.weak ? 'weak' : x < POOL.weak + POOL.lapse ? 'lapse' : 'random';
    const b = buckets(kind);
    let list = b[name].length ? b[name] : b.random; // an empty pool's share goes to the random pool
    const key = (e) => (kind === 'pair' ? e.a : e.id);
    if (list.length > 1) list = list.filter((e) => key(e) !== lastItem);
    const e = pickOne(list, rand);
    let t;
    if (kind === 'pair') t = pairTrial(e, byId, rand);
    else if (kind === 'single') t = singleTrial(e);
    else t = disyllableTrial(e, pool, rand);
    t.pool = name;
    return t;
  }

  // a pair trial tests one syllable only; other kinds test them all
  const tested = (t) => (t.kind === 'pair' ? t.syl_index || 0 : null);

  function voiceFor(t) {
    const have = Object.keys(t.word.tone_clips);
    const single = singleSet(statsList(tagState));
    const tags = trialTags(t.word.syl, t.contrast, [], tested(t)).tags;
    if (tags.some((x) => single.has(x)) && have.includes(VOICE_SINGLE)) return VOICE_SINGLE;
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
      else wrong = t.word.syl.map((x, i) => i).filter((i) => normTone(t.options[choice].syl[i].t) !== normTone(t.word.syl[i].t));
    }
    const { tags, fail_tags } = trialTags(t.word.syl, t.contrast, wrong, tested(t));
    const ts = now();
    const payload = {
      context, item_id: t.item_id, kind: t.kind, contrast: t.contrast, voice: t.voice,
      options: t.options.map((o) => o.label), choice: t.options[choice] ? t.options[choice].label : null,
      correct, wrong_syllables: wrong, tags, fail_tags, rt_ms: Math.max(0, Math.round(rtMs)),
    };
    const event = { id: uuidv7(ts, rand), device, ts, type: 'tone_trial', payload };
    pending.push(event);
    applyTrial(tagState, payload, ts);
    if (correct) right++;
    const groups = t.kind === 'pair' ? [] : tags.filter((x) => x.startsWith(t.kind === 'single' ? 'tone.single.' : 'tone.pair.'));
    for (const g of groups) {
      const r = byPair.get(g) || { tag: g, correct: 0, n: 0 };
      r.n++; if (correct) r.correct++;
      byPair.set(g, r);
    }
    const playlist = correct ? [] : [t.clip, pickedClip(t, choice, wrong), t.clip].filter(Boolean);
    return { correct, wrong_syllables: wrong, playlist, event };
  }

  return {
    next, answer,
    current: () => cur,
    done: () => timeUp() || (!!plan && planAt >= plan.length && !cur),
    drain: () => pending.splice(0),
    summary: () => ({ n: n - (cur ? 1 : 0), correct: right, msLeft: Math.max(0, start + minutes * 60000 - now()) }),
    accuracy: () => [...byPair.values()].sort((a, b) => (a.tag < b.tag ? -1 : 1)),
  };
}
