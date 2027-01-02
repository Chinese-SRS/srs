// missed.js - which sound contrasts he still owes (docs/S21_missed_pairs.md). No DOM, no clock. API:
//   soundKey(a, b) -> key of a two-way contrast: two one-syllable words by pinyin ('m\u00e9i|m\u011bi'), or the two tone patterns
//        of a two-syllable word ('2-1|3-1')
//   pairKey(wordA, wordB) / patternKey(tonesA, tonesB)
//   missedPairs(events) -> Map key -> need (1..NEED_MAX), from tone_trial events only. A miss adds 2; a right two-way answer
//        takes 1 off, and so does a right four-way answer to either of its sounds. A retry in the same session takes nothing off (he has just heard the answer) and a missed retry adds 1.
import { normTone } from './tags.js';

export const NEED_MAX = 4;
const MARK = { '\u0304': 1, '\u0301': 2, '\u030c': 3, '\u0300': 4 };
const toneOf = (s) => { for (const c of String(s).normalize('NFD')) if (MARK[c]) return MARK[c]; return 0; };
const HANZI = /^[\u3400-\u9fff]+ /; // the daily minimal pairs are labelled '\u6c49\u5b57 pinyin'
const plain = (label) => String(label || '').replace(HANZI, '').toLowerCase();
const tonesOf = (label) => plain(label).split(' ').map(toneOf);

export const soundKey = (a, b) => [a, b].sort().join('|');
export const soundOf = (w) => (w.syl.length === 1 ? w.syl[0].s.toLowerCase() : w.syl.map((x) => normTone(x.t)).join('-'));
export const pairKey = (a, b) => soundKey(...[a, b].map((w) => w.syl.map((x) => x.s).join(' ').toLowerCase()));
export const patternKey = (a, b) => soundKey(...[a, b].map((t) => t.map(normTone).join('-')));

// the contrast a stored answer was about; null when it is not between exactly two sounds
function keyOf(p) {
  const opts = p.options || [];
  const two = opts.length === 2;
  if (p.kind === 'pair') return two ? soundKey(...opts.map(plain)) : null;
  if (p.kind === 'disyllable' && two) return patternKey(...opts.map(tonesOf));
  if (p.correct || !p.choice) return null; // a right four-way answer: see missedPairs
  const tag = (pre) => ((p.tags || []).find((t) => t.startsWith(pre)) || '').slice(pre.length);
  if (p.kind === 'single') {
    const truth = opts.find((o) => toneOf(o) === Number(tag('tone.single.')));
    return truth ? soundKey(plain(truth), plain(p.choice)) : null;
  }
  if (p.kind === 'disyllable' && (p.wrong_syllables || []).length === 1) {
    const truth = tag('tone.pair.');
    return truth ? patternKey(truth.split('-').map(Number), tonesOf(p.choice)) : null;
  }
  return null;
}

// S20: the lone syllables of the computer voices blur tones, so those answers say nothing about him
const blurred = (p) => /^zh-/.test(p.voice || '') && (p.kind === 'single' || (p.kind === 'pair'
  && (p.contrast === 'tone' || /^tone\./.test(p.drill || '')) && !/ /.test(plain((p.options || [])[0]))));

export function missedPairs(events = []) {
  const need = new Map();
  const mine = events.filter((e) => e.type === 'tone_trial' && e.payload && !blurred(e.payload))
    .sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  for (const { payload: p } of mine) {
    if (p.correct && !p.retry && (p.options || []).length > 2 && p.choice && (p.kind === 'single' || p.kind === 'disyllable')) {
      const heard = p.kind === 'single' ? plain(p.choice) : tonesOf(p.choice).map(normTone).join('-');
      for (const [key, was] of [...need]) {
        if (!key.split('|').includes(heard)) continue;
        if (was > 1) need.set(key, was - 1); else need.delete(key);
      }
      continue;
    }
    const key = keyOf(p);
    if (!key) continue;
    const was = need.get(key) || 0;
    const is = p.correct ? was - (p.retry ? 0 : 1) : Math.min(NEED_MAX, was + (p.retry ? 1 : 2));
    if (is > 0) need.set(key, is); else need.delete(key);
  }
  return need;
}

// Map sound (soundOf) -> need, over both sides of every owed contrast
export function owedSounds(missed) {
  const out = new Map();
  for (const [key, need] of missed) for (const s of key.split('|')) out.set(s, Math.max(need, out.get(s) || 0));
  return out;
}

// one of `hot` ([{need}]), a bigger need more often
export function pickByNeed(hot, rand) {
  let x = rand() * hot.reduce((a, h) => a + h.need, 0);
  for (const h of hot) { x -= h.need; if (x < 0) return h; }
  return hot[hot.length - 1];
}
