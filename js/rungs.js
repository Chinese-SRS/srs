// rungs.js - what the L2 / L3 / L4 screens ask (design 7.5). Pure: no DOM, store or clock.
// API:
//   BLANK                                     what hides the target span on screen
//   toneOptions(item, rand) -> {options:[{syl:[{s,t}]}], answer}   L2: the word and up to 3 tone variants of it; a
//                                             syllable whose tone sandhi changes is never varied
//   spanSyl(sentence, item) -> [{s,t,alt?}]   citation syllables of the target span (the item's own when the target is its
//                                             hanzi); `alt` = the spoken (sandhi) tones, only where they differ
//   l3Sentences(sentences, {flagged?, playable?}) -> the rows an L3 cloze can use
//   cloze(sentence, item, {typed?, rand}) -> {target, syl, hidden, typed, options:[{py, zh, correct}]|null}
//        a distractor that reads like the target (citation or spoken) or like an earlier distractor is dropped (a
//        sound cloze cannot tell them apart); typed when asked for, or when fewer than 3 distractors are left
//   typedMatches(input, syl) -> boolean       pinyin with tone numbers ('da3suan4'; neutral 5, 0 or nothing) or tone
//        marks, citation or spoken tone per syllable; NFKC, case, spaces and punctuation ignored; u-umlaut = v
//   productionOf(item, sentences) -> {prompt, models:[{zh, clip|null}]} | null
//        item.production = {prompt_en, model_zh: [string | {zh, clip}]}; a string takes the clip of the item's sentence
//        with the same text
import { markSyl, baseSyl } from './tone_block.js';
import { normTone } from './tags.js';
import { clipIds } from './sentences.js';

export const BLANK = '____';
export const CHOICES = 4;

function shuffle(a, rand) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; }
  return x;
}

export function toneOptions(item, rand) {
  const cite = item.syl;
  const spoken = item.spoken_syl && item.spoken_syl.length === cite.length ? item.spoken_syl : cite;
  const variants = [];
  cite.forEach((x, i) => {
    if (normTone(spoken[i].t) !== normTone(x.t)) return;
    for (const t of [1, 2, 3, 4]) {
      if (t !== normTone(x.t)) variants.push(cite.map((y, k) => (k === i ? { s: markSyl(y.s, t), t } : { s: y.s, t: y.t })));
    }
  });
  const right = cite.map((y) => ({ s: y.s, t: y.t }));
  const options = shuffle([right, ...shuffle(variants, rand).slice(0, CHOICES - 1)], rand);
  return { options: options.map((syl) => ({ syl })), answer: options.indexOf(right) };
}

// a citation syllable plus the other tones it is heard with
function withAlt(x, tones) {
  const alt = [...new Set(tones.filter((t) => t != null).map(normTone))].filter((t) => t !== normTone(x.t));
  return alt.length ? { s: x.s, t: x.t, alt } : { s: x.s, t: x.t };
}

function tokenSyl(sentence, a, b) {
  const out = [];
  let at = 0;
  for (const tok of sentence.tokens || []) {
    const chars = [...tok.t];
    const from = at;
    at += chars.length;
    if (at <= a || from >= b || !tok.py) continue;
    const syl = String(tok.py).split(/\s+/).filter(Boolean).map((s, i) => withAlt({ s, t: (tok.tones || [])[i] || 0 },
      (tok.sandhi || []).filter((d) => d && d.i === i).map((d) => d.to)));
    // a token cut by the span: one syllable per character, else (erhua) the whole token
    out.push(...(syl.length === chars.length ? syl.slice(Math.max(0, a - from), b - from) : syl));
  }
  return out;
}

export function spanSyl(sentence, item) {
  const [a, b] = sentence.target_span;
  const target = [...sentence.zh].slice(a, b).join('');
  const inSentence = tokenSyl(sentence, a, b);
  if (!(item && item.hanzi === target && (item.syl || []).length)) return inSentence;
  const spoken = item.spoken_syl && item.spoken_syl.length === item.syl.length ? item.spoken_syl : null;
  const same = inSentence.length === item.syl.length;
  return item.syl.map((x, i) => withAlt(x, [spoken && spoken[i].t, ...((same && inSentence[i].alt) || [])]));
}

export function l3Sentences(sentences, { flagged = new Set(), playable = () => true } = {}) {
  return sentences.filter((s) => !s.holdout && !s.tombstoned && !s.deleted && !flagged.has(s.id) && s.l3 !== false
    && Array.isArray(s.target_span) && (s.tokens || []).length && clipIds(s).normal && playable(clipIds(s).normal));
}

export function cloze(sentence, item, { typed = false, rand }) {
  const [a, b] = sentence.target_span;
  const chars = [...sentence.zh];
  const target = chars.slice(a, b).join('');
  const syl = spanSyl(sentence, item);
  // how the target reads: citation, and as spoken
  const seen = new Set([syl.map((x) => x.s).join(''),
    syl.map((x) => (x.alt ? markSyl(x.s, x.alt[0]) : x.s)).join('')].map(plain));
  const wrong = (sentence.distractors || []).filter((d) => {
    if (!d.py || d.zh === target || seen.has(plain(d.py))) return false;
    seen.add(plain(d.py));
    return true;
  }).slice(0, CHOICES - 1);
  const asTyped = typed || wrong.length < CHOICES - 1;
  const right = { zh: target, py: syl.map((x) => x.s).join(' '), correct: true };
  return {
    target, syl, typed: asTyped,
    hidden: chars.slice(0, a).join('') + BLANK + chars.slice(b).join(''),
    options: asTyped ? null : shuffle([right, ...wrong.map((d) => ({ zh: d.zh, py: d.py, correct: false }))], rand),
  };
}

// letters, tone marks and tone digits 1-4 only (decomposed; u-umlaut and 'u:' -> v)
function plain(s) {
  return String(s).normalize('NFKC').toLowerCase().normalize('NFD').replace(/u:|u\u0308/g, 'v').replace(/[^\p{L}\p{M}1-4]/gu, '');
}

export function typedMatches(input, syl) {
  if (!syl.length) return false;
  const pattern = syl.map((x) => {
    const base = baseSyl(x.s);
    const forms = [x.t, ...(x.alt || [])].map(normTone).flatMap((t) => (t >= 1 && t <= 4
      ? [plain(base) + t, plain(markSyl(base, t))] : [plain(base)]));
    return `(?:${forms.join('|')})`;
  }).join('');
  return new RegExp(`^${pattern}$`, 'u').test(plain(input));
}

export function productionOf(item, sentences = []) {
  const p = item && item.production;
  if (!p || !p.prompt_en) return null;
  const models = (p.model_zh || []).map((m) => (typeof m === 'string' ? { zh: m, clip: null } : { zh: m.zh, clip: m.clip || null }));
  for (const m of models) {
    if (m.clip) continue;
    const s = sentences.find((x) => x.zh === m.zh && !x.tombstoned && !x.deleted);
    if (s) m.clip = s.clip || null;
  }
  return { prompt: p.prompt_en, models };
}
