// intake.js - pasted tutor summaries (S8, design 12). Pure: no DOM, no store. API:
//   TAGS                                    data/taxonomy.json (a test keeps the two equal)
//   parse(text) -> {words:[{hanzi,pinyin,gloss,line}], mistakes:[{tag,wrong,right,note,top,line}], block, errors[]}
//   privacyHits(text, lexicon?: Set of hanzi) -> [{kind:'name'|'digits'|'date'|'keyword'|'email'|'phone', start, end, text}]   by start;
//                                           offsets into text (a Chinese name and a keyword may overlap). 小X is a
//                                           name only when it is not a word of the lexicon (小时, 小心)
//   hasHan(s) -> boolean                    normalizeRaw(text) -> the form two pastes are compared in
//   lexiconOf(items) -> Set of the word items' hanzi
//   hitKinds(hits) -> string[]              unique, sorted (the event's `warned`)
//   quickWords(text, items) -> [{id, hanzi, pinyin, gloss}]     display only: longest match against the word items
//   isCorrection(item) -> boolean           item.kind 'correction' or 'fix'
//   namedHanzi(intakeEvents) -> Set         hanzi of every WORD line
//   mentions(intakeEvents, tagEvents?) -> [{tag, ts, sev, top}]   evidence for tags.js; 'other' is left out
//
// Parser rules (srs_core/intake.py must do the same; golden file web/tests/fixtures/intake_golden.json):
//   lines = text split on \r\n | \r | \n; `line` is the 1-based line number.
//   WS = space \t \v \f U+00A0 U+3000 U+200B U+FEFF (nothing else). MD = * `
//   start marker: a line that, stripped of WS+MD, is ###<WS*>SRS (ASCII case-insensitive). The LAST one counts.
//   end marker: ###<WS*>END the same way; without one the block runs to the end of the text.
//   inside the block: a line that is empty after stripping WS+MD, starts with ``` , or is only - = _ is skipped.
//   entry: optional bullets/quote/emphasis and "1." / "1)", then WORD or MISTAKE (any case), : or ：, then fields
//     split on | or ｜, each stripped of WS+MD; empty trailing fields are dropped.
//   WORD: hanzi | pinyin | gloss. hanzi is the leading run of Han characters of the first field (the rest of that field
//     is dropped; no run -> word_no_hanzi; traditional stays as written); pinyin and gloss may be missing; extra fields
//     join the gloss with " | ".
//   MISTAKE: tag | wrong | right | note. At least 3 fields, right not empty, wrong may be empty; extra fields join the
//     note with " | ". tag: lower-cased, stripped of WS+MD+[]<> and trailing dots; not in TAGS -> 'other'.
//   TOP: a note ending in TOP (upper case; optionally bracketed, then . 。 ! ！) sets top; that TOP and the separators
//     before it are removed from the note.
//   At most 8 WORD and 5 MISTAKE lines are kept (valid lines only are counted).
//   errors: "line N: <code>", code = unrecognized | word_no_hanzi | word_over_limit | mistake_fields |
//     mistake_no_right | mistake_over_limit, in line order.

export const MAX_WORDS = 8;
export const MAX_MISTAKES = 5;

const tonePairs = [1, 2, 3, 4, 0].flatMap((a) => [1, 2, 3, 4, 0].map((b) => `tone.pair.${a}-${b}`));
const list = (prefix, names) => names.split(' ').map((n) => prefix + n);
export const TAGS = [
  ...tonePairs,
  ...list('tone.sandhi.', '3-3 yi bu'),
  ...list('tone.single.', '1 2 3 4 0'),
  ...list('init.', 'zh-z ch-c sh-s zh-ch j-q-x j-zh q-ch x-sh b-p d-t g-k r-l'),
  ...list('final.', 'n-ng in-ing an-ang en-eng \u00fc-u ian-iang uo-ou ie-ei er'),
  ...list('grammar.', 'measure_word.general measure_word.specific aspect.le aspect.guo aspect.zhe aspect.zai'),
  ...list('grammar.complement.', 'result direction potential degree'),
  ...list('grammar.', 'ba bei shi-de de.possessive de.adverbial de.complement'),
  ...list('grammar.', 'word_order.time-place word_order.adverb word_order.question comparison neg.bu neg.mei'),
  ...list('lex.', 'false_friend homophone measure_word_noun'),
  'other',
];
const TAG_SET = new Set(TAGS);

const WS = ' \t\v\f\u00a0\u3000\u200b\ufeff';
const MD = '*`';

function strip(s, chars) {
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
}
function stripEnd(s, chars) {
  let b = s.length;
  while (b > 0 && chars.includes(s[b - 1])) b--;
  return s.slice(0, b);
}

const W = `[${WS.replace('\t', '\\t').replace('\v', '\\v').replace('\f', '\\f')}]`;
const START_RE = new RegExp(`^###${W}*SRS$`, 'i');
const END_RE = new RegExp(`^###${W}*END$`, 'i');
const ENTRY_RE = new RegExp(
  `^(?:${W}|[>\u2022*\`_-])*(?:[0-9]{1,2}[.)]${W}+)?(?:${W}|[*_\`])*(WORD|MISTAKE)(?:${W}|[*_\`])*[:\uff1a](.*)$`, 'i');
const TOP_RE = /(^|[^A-Za-z0-9])[([\uff08\u3010]?TOP[)\]\uff09\u3011]?[.\u3002!\uff01]?$/;
const HAN = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u{20000}-\\u{3ffff}';
const HAN_RE = new RegExp(`[${HAN}]`, 'u');
const HAN_RUN_RE = new RegExp(`^[${HAN}]+`, 'u');
export const hasHan = (s) => HAN_RE.test(String(s ?? ''));

// Duplicate pastes (same text apart from line endings, Unicode form and trailing spaces) count once.
export const normalizeRaw = (text) => String(text ?? '').normalize('NFC')
  .split(/\r\n|\r|\n/).map((l) => l.trimEnd()).join('\n').trim();

export function parse(text) {
  const lines = String(text ?? '').split(/\r\n|\r|\n/);
  const out = { words: [], mistakes: [], block: false, errors: [] };
  let from = -1;
  lines.forEach((l, i) => { if (START_RE.test(strip(l, WS + MD))) from = i; });
  if (from < 0) return out;
  out.block = true;
  for (let i = from + 1; i < lines.length; i++) {
    const bare = strip(lines[i], WS + MD);
    if (END_RE.test(bare)) break;
    if (!bare || strip(lines[i], WS).startsWith('```') || /^[-=_]+$/.test(bare)) continue;
    const line = i + 1;
    const err = (code) => out.errors.push(`line ${line}: ${code}`);
    const m = ENTRY_RE.exec(strip(lines[i], WS));
    if (!m) { err('unrecognized'); continue; }
    const f = m[2].split(/[|\uff5c]/).map((x) => strip(x, WS + MD));
    while (f.length && !f[f.length - 1]) f.pop();
    if (m[1].toUpperCase() === 'WORD') {
      const hanzi = (HAN_RUN_RE.exec(f[0] || '') || [''])[0];
      if (!hanzi) { err('word_no_hanzi'); continue; }
      if (out.words.length >= MAX_WORDS) { err('word_over_limit'); continue; }
      out.words.push({ hanzi, pinyin: f[1] || '', gloss: f.slice(2).join(' | '), line });
      continue;
    }
    if (f.length < 3) { err('mistake_fields'); continue; }
    if (!f[2]) { err('mistake_no_right'); continue; }
    if (out.mistakes.length >= MAX_MISTAKES) { err('mistake_over_limit'); continue; }
    const tag = stripEnd(strip(f[0].toLowerCase(), `${WS}${MD}[]<>`), '.');
    let note = f.slice(3).join(' | ');
    const t = TOP_RE.exec(note);
    if (t) note = stripEnd(note.slice(0, t.index + t[1].length), `${WS}${MD},;:|([-\u2013\u2014\uff0c\uff1b\uff1a\uff08\u3010`);
    out.mistakes.push({ tag: TAG_SET.has(tag) ? tag : 'other', wrong: f[1], right: f[2], note, top: !!t, line });
  }
  return out;
}

// ---- privacy heuristic (design 12.2.1) ----
const ALLOWED = new Set(('gemini claude anki mandarin chinese japanese english china japan taiwan beijing hsk ok tv '
  + 'top word words mistake mistakes srs end i\'m i\'ll i\'ve i\'d '
  + 'monday tuesday wednesday thursday friday saturday sunday '
  + 'january february march april may june july august september october november december').split(' '));
// Letter lookarounds, not \b: "sEEG" must hit and "病人EEG" too.
const KEYWORD_RE = new RegExp('(?<![A-Za-z])(?:(?:patients?|hospitals?|clinics?|doctors?|epilepsy|seizures?|s?eeg|mrn|irb|bcm'
  + '|diagnos[ie]s|medications?)(?![A-Za-z])|dr\\.)'
  + '|病人|患者|医院|医生|医学院|看病|癫痫|发作|神经|抑郁|药|诊断|住院', 'gi');
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// 7 or more digits, with optional spaces, dashes, parentheses and a leading +
const PHONE_RE = /\+?\(?\d(?:[ \t\u00a0()-]{0,3}\d){6,}/g;
const INITIALS_RE = /\b[A-Z]\.(?:\s?[A-Z]\.)*/g;
const CN_TITLE_RE = /[\u4e00-\u9fff]{1,2}(?:医生|老师|大夫|护士)/g;
const CN_NICK_RE = /小[\u4e00-\u9fff]/g;
const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|January|February|March|April|June|July|August|September|October|November|December)';
const DATE_RES = [
  /\d{4}[-/.\u5e74]\d{1,2}[-/.\u6708]\d{1,2}\u65e5?/g,
  /\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/g,
  /\d{1,2}-\d{1,2}-\d{2,4}/g,
  /\d{1,2}\u6708\d{1,2}[\u65e5\u53f7]/g,
  new RegExp(`\\b${MONTH}\\.?[ \\t]+\\d{1,2}(?:st|nd|rd|th)?\\b`, 'g'),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?[ \\t]+${MONTH}\\b`, 'g'),
];
const LATIN_RE = /[A-Za-z\u00c0-\u024f\u1e00-\u1eff]+(?:['\u2019][A-Za-z]+)*/g;
const SKIP_BACK = ' \t\u00a0\u3000*_`"\'\u201c\u201d\u2018\u2019()[]>#\u2022-';
const BOUNDARY = '\n\r.!?\u3002\uff01\uff1f:\uff1a|\uff5c';

// Planner check: a line start and the text after ':' or '|' count as a sentence start (block fields, headings).
function atStart(text, i) {
  let k = i - 1;
  while (k >= 0 && SKIP_BACK.includes(text[k])) k--;
  return k < 0 || BOUNDARY.includes(text[k]);
}

export function privacyHits(text, lexicon = new Set()) {
  const s = String(text ?? '');
  const hits = [];
  const add = (kind, m) => hits.push({ kind, start: m.index, end: m.index + m[0].length, text: m[0] });
  const covered = (a, b) => hits.some((h) => a < h.end && b > h.start);
  for (const m of s.matchAll(EMAIL_RE)) add('email', m);
  for (const m of s.matchAll(KEYWORD_RE)) if (!covered(m.index, m.index + m[0].length)) add('keyword', m);
  // a Chinese name may overlap a keyword (王医生): both are shown
  for (const m of s.matchAll(CN_TITLE_RE)) add('name', m);
  for (const m of s.matchAll(CN_NICK_RE)) if (!lexicon.has(m[0])) add('name', m);
  for (const re of DATE_RES) for (const m of s.matchAll(re)) if (!covered(m.index, m.index + m[0].length)) add('date', m);
  for (const m of s.matchAll(PHONE_RE)) {
    const a = m.index;
    const b = a + m[0].length;
    if (hits.some((h) => h.start <= a && h.end >= b)) continue; // the whole run is a date
    // a date found inside a longer number (123-45-6789) is part of that number
    for (let k = hits.length - 1; k >= 0; k--) if (hits[k].kind === 'date' && hits[k].start < b && hits[k].end > a) hits.splice(k, 1);
    add(/^\d+$/.test(m[0]) ? 'digits' : 'phone', m);
  }
  for (const m of s.matchAll(/[0-9\uff10-\uff19]{4,}/g)) if (!covered(m.index, m.index + m[0].length)) add('digits', m);
  for (const m of s.matchAll(INITIALS_RE)) if (!covered(m.index, m.index + m[0].length)) add('name', m);
  for (const m of s.matchAll(LATIN_RE)) {
    const w = m[0];
    if (w.length < 2 || w[0] === w[0].toLowerCase() || ALLOWED.has(w.toLowerCase().replace('\u2019', '\''))) continue;
    if (!covered(m.index, m.index + w.length) && !atStart(s, m.index)) add('name', m);
  }
  return hits.sort((a, b) => a.start - b.start);
}

export const lexiconOf = (items) => new Set(items.filter((i) => i.kind === 'word').map((i) => i.hanzi));

export const hitKinds = (hits) => [...new Set(hits.map((h) => h.kind))].sort();

export const isCorrection = (item) => !!item && (item.kind === 'correction' || item.kind === 'fix');

export function quickWords(text, items) {
  const words = new Map();
  let longest = 1;
  for (const i of items) {
    if (i.kind !== 'word' || !i.hanzi || words.has(i.hanzi)) continue;
    words.set(i.hanzi, i);
    longest = Math.max(longest, [...i.hanzi].length);
  }
  const chars = [...String(text ?? '')];
  const seen = new Map();
  for (let k = 0; k < chars.length; k++) {
    for (let n = Math.min(longest, chars.length - k); n > 0; n--) {
      const hit = words.get(chars.slice(k, k + n).join(''));
      if (!hit) continue;
      if (!seen.has(hit.id)) seen.set(hit.id, { id: hit.id, hanzi: hit.hanzi, pinyin: hit.pinyin_marks || '', gloss: hit.duo_en || (hit.gloss || [])[0] || '' });
      k += n - 1;
      break;
    }
  }
  return [...seen.values()];
}

export function namedHanzi(events) {
  const out = new Set();
  for (const e of events) for (const w of (e.payload && e.payload.parsed && e.payload.parsed.words) || []) out.add(w.hanzi);
  return out;
}

// Planner check: a phone MISTAKE line has severity 2 (design 8.3 m = 1, TOP 2). `tagEvents` are the laptop's rows
// {tag, severity, t, raw_ref, top} (bundle.py header); one whose raw_ref starts with the id of a local paste that had a block is that paste's
// own MISTAKE line again and is skipped.
export function mentions(intakeEvents, tagEvents = []) {
  const out = [];
  const counted = [];
  const texts = new Set(); // I9: a pasted-again summary adds no mentions (events are in ts order)
  for (const e of intakeEvents) {
    const raw = normalizeRaw(e.payload && e.payload.raw_text);
    const again = !!raw && texts.has(raw);
    texts.add(raw);
    const p = e.payload && e.payload.parsed;
    if (!p || !p.block) continue;
    counted.push(e.id);
    if (again) continue;
    for (const m of p.mistakes || []) if (m.tag !== 'other') out.push({ tag: m.tag, ts: e.ts, sev: 2, top: !!m.top });
  }
  for (const r of tagEvents) {
    if (!r.tag || r.tag === 'other' || counted.some((id) => String(r.raw_ref || '').startsWith(id))) continue;
    out.push({ tag: r.tag, ts: r.t, sev: r.severity || 2, top: !!r.top });
  }
  return out;
}
