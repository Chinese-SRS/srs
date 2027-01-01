// recall.js - word recall cards (type W, docs/S13_spec.md): English on screen, he says the word. Pure: no DOM, store, clock.
// API:
//   RECALL_LOAD = 40                          W cards a day (done + due) above which no new one is started
//   senses(item) -> [string]                  the English meanings fit to show: never hanzi or bracketed pinyin
//   recallPrompt(item) -> {text, syllables} | null    null = no recall card (a grammar word, or nothing left to show)
//   sameMeaning(item, others) -> [item]       other words that answer the same prompt
//   recallReady({item, l1, reviews}) -> boolean       the word has settled on L1 (reviews: the item's rows, oldest first)
//   recallOrder(a, b)                         {s, at, id}: lowest L1 stability, then newest, then id
export const RECALL_LOAD = 40;
const SENSES = 2; // the main meanings; CC-CEDICT's later ones are rare or slang
const PARTS = 2; // 'to speak; to talk; to say' -> the first two
const LONG_NOTE = 26;
const HAN = /[\u2e80-\u2fdf\u3005\u3007\u3400-\u9fff\uf900-\ufaff]|[\ud840-\ud888][\udc00-\udfff]/;
const PAREN = /\([^()]*\)/g;
const GRAMMAR = /\b(particle|classifier|measure word|prefix|suffix|interjection|coverb)\b/i;
const RARE = /^\((?:[^()]*\b)?(slang|dialect|historical|archaic|literary|bound form|Tw|math)\b[^()]*\)/i;
const LABEL = /^\((coll\.|loanword|pronoun|polite|old|formal)\)\s*/i;

const bare = (s) => s.replace(PAREN, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// one CC-CEDICT sense without anything that shows the Chinese; '' when nothing usable is left
function clean(sense) {
  let s = String(sense).replace(LABEL, '').replace(RARE, '')
    .replace(PAREN, (p) => (HAN.test(p) || /[[\]]/.test(p) || p.length > LONG_NOTE ? '' : p))
    .replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').replace(/\s+([,;])/g, '$1').trim();
  s = s.split(';').map((x) => x.trim()).filter((x) => bare(x)).slice(0, PARTS).join('; ');
  return HAN.test(s) ? '' : s;
}

export function senses(item) {
  const all = ((item && item.gloss) || []).filter((g) => !GRAMMAR.test(g));
  // a word whose very first sense is a bound form (上 'up; upper') is taught by that sense
  const main = all.filter((g, i) => !RARE.test(g) || (i === 0 && /^\(bound form\)/i.test(g))).map(clean).filter(Boolean);
  return main.length ? main : all.map(clean).filter(Boolean); // only rare senses: better than none
}

export function recallPrompt(item) {
  if (!item || item.kind !== 'word' || !(item.syl || []).length) return null;
  if (item.duo_ask) return { text: item.duo_ask, syllables: item.syl.length }; // S14: Duolingo's meaning, made on the laptop
  const first = (item.gloss || [])[0];
  if (!first || GRAMMAR.test(first)) return null; // the main meaning is a grammar note: nothing to recall it by
  const list = senses(item).slice(0, SENSES);
  return list.length ? { text: [...new Set(list.join('; ').split('; '))].join('; '), syllables: item.syl.length } : null;
}

// 'to eat; to consume' -> eat, consume. Notes stay: 'hot (spicy)' is not 'hot (of weather)'. Case stays: US is not us.
const meanings = (list) => new Set(list.flatMap((s) => s.split(';')).map((s) => s.trim().replace(/^(to|a|an|the) /i, '')).filter(Boolean));

// `others` that share a MAIN meaning: a shared side meaning is not enough (碗 'bowl; cup' is not 杯子)
export function sameMeaning(item, others) {
  const asked = meanings(senses(item).slice(0, 1));
  return others.filter((o) => o.id !== item.id && o.kind === 'word' && o.hanzi !== item.hanzi
    && [...meanings(senses(o).slice(0, 1))].some((m) => asked.has(m)));
}

export function recallReady({ item, l1, reviews }) {
  if (!item || item.kind !== 'word' || (item.status != null && item.status !== 'active') || item.needs_l0) return false;
  if (!l1 || l1.state.st !== 2) return false;
  const last = reviews.filter((r) => !r.synthetic && r.type === 'L1').at(-1);
  return !!last && last.rating > 1;
}

export const recallOrder = (a, b) => a.s - b.s || b.at - a.at || (a.id < b.id ? -1 : 1);
