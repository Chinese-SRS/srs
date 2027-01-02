// DOM builders for tone-coloured pinyin with sandhi marks. Display only: pinyin, tones and sandhi come from
// fields computed on the laptop (item.syl, item.sandhi, sentence.tokens); nothing is derived here. textContent only.
//   toneClass(t) / pinyinView(item, above?) / sentenceView(sentence)  (hanzi in tone colours, pinyin with sandhi, English)
//   above(i) -> a node put over syllable i (S15: its pitch line), or nothing

export function toneClass(t) {
  return t >= 1 && t <= 4 ? 't' + t : 't5';
}

function span(cls, text) {
  const e = document.createElement('span');
  e.className = cls;
  e.textContent = text;
  return e;
}

// item.syl = [{s, t}], item.sandhi = [{i, rule, from, to}]. Written pinyin stays as in `syl`;
// a small "→2" / "→4" sits under the syllable `i` that changes its spoken tone.
export function pinyinView(item, above = null) {
  const root = document.createElement('div');
  root.className = 'pinyin';
  const marks = new Map();
  for (const sd of item.sandhi || []) marks.set(sd.i, sd);
  (item.syl || []).forEach((syl, i) => {
    const cell = span('syl', '');
    if (above) cell.appendChild(above(i));
    cell.appendChild(span('py ' + toneClass(syl.t), syl.s));
    const sd = marks.get(i);
    if (sd) {
      const m = span('sandhi', '\u2192' + sd.to);
      m.title = sd.rule || '';
      cell.appendChild(m);
    }
    root.appendChild(cell);
  });
  if (!(item.syl || []).length) root.appendChild(span('py t5', item.pinyin_marks || ''));
  return root;
}

// S7 sentence: tokens = [{t, py, tones:[], sandhi:[]}] from the laptop (punctuation has no py). Display only.
const HAN = /\p{Script=Han}/u;

// Planner check: `py` is split into syllables only at spaces, apostrophes or middle dots; otherwise the whole token is
// one unit, coloured when all its tones agree. A sandhi entry is {i, to} with i = the syllable index in its token.
export function sentenceView(sentence) {
  const root = document.createElement('div');
  root.className = 'sentence';
  const zh = span('zh', '');
  const py = document.createElement('div');
  py.className = 'pinyin sent-py';
  for (const tok of sentence.tokens || [{ t: sentence.zh }]) {
    const tones = tok.tones || [];
    const one = tones.length && tones.every((t) => t === tones[0]) ? toneClass(tones[0]) : null;
    const chars = [...(tok.t || '')];
    const perChar = chars.filter((c) => HAN.test(c)).length === tones.length;
    let k = 0;
    for (const c of chars) {
      const cls = !HAN.test(c) ? null : perChar ? toneClass(tones[k++]) : one;
      zh.appendChild(cls ? span('py ' + cls, c) : span('', c));
    }
    if (!tok.py) continue;
    const marks = new Map((tok.sandhi || []).filter((s) => s && s.to !== undefined).map((s) => [s.i, s]));
    const parts = String(tok.py).split(/[\s'\u00b7]+/).filter(Boolean);
    const split = parts.length === tones.length;
    const word = span('word-py', '');
    (split ? parts : [tok.py]).forEach((syl, i) => {
      const cell = span('syl', '');
      const cls = split ? toneClass(tones[i]) : one;
      cell.appendChild(span(cls ? 'py ' + cls : '', syl));
      const here = split ? [marks.get(i)] : [...marks.values()];
      for (const sd of here) {
        if (!sd) continue;
        const m = span('sandhi', '\u2192' + sd.to);
        m.title = sd.rule || '';
        cell.appendChild(m);
      }
      word.appendChild(cell);
    });
    py.appendChild(word);
  }
  root.appendChild(zh);
  root.appendChild(py);
  root.appendChild(span('gloss', sentence.en || ''));
  return root;
}
