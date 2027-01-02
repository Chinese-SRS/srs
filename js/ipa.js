// ipa.js - broad IPA of one pinyin syllable (Standard Chinese). Display only; the pinyin itself comes from the laptop. API:
//   splitSyl(s) -> {ini, fin}   pinyin initial ('' for y- / w- / vowel syllables) and the SOUNDED final (ju -> ü, yan -> ian,
//        wo -> uo, liu -> iou, gui -> uei, dun -> uen)
//   ipa(s, tone?) -> 'ʂan˨˩˦' | null when the syllable is not known   tone letters: 1 ˥  2 ˧˥  3 ˨˩˦  4 ˥˩, none for 0/5
const MARKS_RE = /[\u0304\u0301\u030c\u0300]/g;
export const INITIAL = {
  b: 'p', p: 'pʰ', m: 'm', f: 'f', d: 't', t: 'tʰ', n: 'n', l: 'l', g: 'k', k: 'kʰ', h: 'x', j: 'tɕ', q: 'tɕʰ', x: 'ɕ',
  zh: 'ʈʂ', ch: 'ʈʂʰ', sh: 'ʂ', r: 'ɻ', z: 'ts', c: 'tsʰ', s: 's', '': '',
};
const FINAL = {
  a: 'a', o: 'wo', e: 'ɤ', ai: 'ai̯', ei: 'ei̯', ao: 'ɑu̯', ou: 'ou̯', an: 'an', en: 'ən', ang: 'ɑŋ', eng: 'əŋ', ong: 'ʊŋ', er: 'ɚ',
  i: 'i', ia: 'ja', ie: 'jɛ', iao: 'jɑu̯', iou: 'jou̯', ian: 'jɛn', in: 'in', iang: 'jɑŋ', ing: 'iŋ', iong: 'jʊŋ',
  u: 'u', ua: 'wa', uo: 'wo', uai: 'wai̯', uei: 'wei̯', uan: 'wan', uen: 'wən', uang: 'wɑŋ', ueng: 'wəŋ',
  ü: 'y', üe: 'ɥɛ', üan: 'ɥɛn', ün: 'yn',
};
export const TONE_LETTER = { 1: '˥', 2: '˧˥', 3: '˨˩˦', 4: '˥˩' };
const FULL = { iu: 'iou', ui: 'uei', un: 'uen' };

export function splitSyl(s) {
  const base = String(s).normalize('NFD').replace(MARKS_RE, '').normalize('NFC').toLowerCase();
  const m = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])(.+)$/.exec(base);
  if (!m) return { ini: '', fin: base };
  let [, ini, fin] = m;
  if (ini === 'y') {
    fin = fin.startsWith('u') ? `ü${fin.slice(1)}` : fin.startsWith('i') ? fin : `i${fin}`;
    return { ini: '', fin };
  }
  if (ini === 'w') return { ini: '', fin: fin === 'u' ? 'u' : `u${fin}` };
  if ('jqx'.includes(ini) && fin.startsWith('u')) fin = `ü${fin.slice(1)}`;
  return { ini, fin: FULL[fin] || fin };
}

export function ipa(s, tone = 0) {
  const { ini, fin } = splitSyl(s);
  const onset = INITIAL[ini];
  let rest = FINAL[fin];
  if (fin === 'i' && ini === 'r') return `ɻ̩${TONE_LETTER[tone] || ''}`;
  if (fin === 'i' && /^(zh|ch|sh)$/.test(ini)) rest = 'ɻ̩';
  else if (fin === 'i' && /^[zcs]$/.test(ini)) rest = 'ɹ̩';
  if (onset === undefined || rest === undefined) return null;
  return onset + rest + (TONE_LETTER[tone] || '');
}
