// tone_shape.js - the pitch line of each syllable (S15), on the 1-5 scale. Display only: tones come from laptop fields. API:
//   spokenSyl(item) -> item.spoken_syl when it matches item.syl, else item.syl
//   contours(tones) -> [[height, ...], ...]   1 = low, 5 = high; one list per syllable
//        3 is 2-1-4 only at the end (or alone); before another syllable it just stays low (2-1)
//        and before another 3 it rises like a 2
//        neutral (0 / 5 / null): flat, at a height set by the tone before it
//   shapeSvg(heights, tone, i) -> <svg> (i = its place in the word: the lines are drawn one after the other)
//   shapeRow(syl) -> the shapes of a word with its pinyin under them
//   redraw(root) -> draws every shape under root again
import { toneClass } from './pinyin_view.js';

const AFTER = { 1: 2, 2: 3, 3: 4, 4: 1 };
const NAME = { 1: 'high and flat', 2: 'rising', 3: 'low', 4: 'falling', 0: 'light' };
const NS = 'http://www.w3.org/2000/svg';
const W = 44;
const H = 34;
const STEP_S = 0.6; // one syllable's drawing time

const norm = (t) => (t >= 1 && t <= 4 ? t : 0);

export function spokenSyl(item) {
  const cite = item.syl || [];
  return item.spoken_syl && item.spoken_syl.length === cite.length ? item.spoken_syl : cite;
}

export function contours(tones) {
  const list = (tones || []).map(norm);
  let light = 3;
  return list.map((t, i) => {
    if (t) light = AFTER[t];
    if (t === 1) return [5, 5];
    if (t === 2) return [3, 5];
    if (t === 4) return [5, 1];
    if (t === 3 && list[i + 1] === 3) return [3, 5]; // said as a 2, also where only the written tones are known
    if (t === 3) return i === list.length - 1 ? [2, 1, 4] : [2, 1];
    return [light, light];
  });
}

const y = (h) => 4 + ((5 - h) / 4) * (H - 8);

function node(tag, attrs) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

export function shapeSvg(heights, tone, i = 0) {
  const t = norm(tone);
  const svg = node('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': NAME[t], class: 'shape ' + toneClass(t) });
  for (const h of [5, 1]) svg.appendChild(node('line', { x1: 2, x2: W - 2, y1: y(h), y2: y(h), class: 'guide' }));
  const [from, to] = t ? [5, W - 5] : [W / 2 - 6, W / 2 + 6];
  const d = heights.map((h, k) => `${k ? 'L' : 'M'}${from + ((to - from) * k) / (heights.length - 1)} ${y(h)}`).join(' ');
  const path = node('path', { d, pathLength: 1, class: 'line' });
  path.style.animationDelay = `${i * STEP_S}s`; // set from script: the CSP allows it, a style attribute it would not
  svg.appendChild(path);
  return svg;
}

export function shapeRow(syl) {
  const row = document.createElement('span');
  row.className = 'shapes';
  const lines = contours(syl.map((x) => x.t));
  syl.forEach((x, i) => {
    const cell = document.createElement('span');
    cell.className = 'syl';
    cell.appendChild(shapeSvg(lines[i], x.t, i));
    const py = document.createElement('span');
    py.className = 'py ' + toneClass(x.t);
    py.textContent = x.s;
    cell.appendChild(py);
    row.appendChild(cell);
  });
  return row;
}

export function redraw(root) {
  for (const p of root.querySelectorAll('.shape .line')) p.replaceWith(p.cloneNode(true)); // a new node starts its animation again
}
