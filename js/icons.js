// icons.js - the app's line icons and small drawings, as SVG nodes (no fonts, no inline styles). API:
//   icon(name, cls?) -> <svg>      withIcon(el, name) -> el with the icon in front of its text
//   flame() / waves() / confetti() -> <svg>      panda(mood, cls) -> <img> (happy | thinking | oops | celebrate)
const NS = 'http://www.w3.org/2000/svg';
const PATHS = { // '!' = filled
  play: ['!M3 9h4l6-5v16l-6-5H3z', 'M16.5 8.5a5 5 0 0 1 0 7M19 5.5a9 9 0 0 1 0 13'],
  word: ['M6 4h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z', 'M8 10h8M8 14h5'],
  slow: ['!M3 16c0-5 3.5-8.5 8-8.5s8 3.5 8 8.5z', '!M20.5 10a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5z', 'M6 18v1.5M16 18v1.5'],
  voice: ['M9 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8z', 'M2.5 21a6.5 6.5 0 0 1 13 0M17 7a5 5 0 0 1 0 7M20 4.5a9 9 0 0 1 0 12'],
  replay: ['M4 5v6h6M5 11a8 8 0 1 1 1 6'],
  flag: ['M5 21V4h12l-2 4 2 4H5'],
  plus: ['M12 5v14M5 12h14'],
  close: ['M6 6l12 12M18 6L6 18'],
  check: ['M5 13l4 4 10-10'],
  next: ['M9 5l7 7-7 7'],
  home: ['M3 11l9-8 9 8M5.5 10v10h13V10M10 20v-5h4v5'],
  stats: ['M5 20v-7M12 20V4M19 20V10'],
  paste: ['M9 3h6v4H9zM9 5H5v16h14V5h-4M9 12h6M9 16h4'],
  settings: ['M4 7h9M17 7h3M4 17h3M11 17h9', 'M15 4.8a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4zM9 14.8a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4z'],
  tone: ['M3 14c3 0 3-8 6-8s3 12 6 12 3-6 6-6'],
  book: ['M4 5c3-1 6-1 8 1 2-2 5-2 8-1v13c-3-1-6-1-8 1-2-2-5-2-8-1zM12 6v13'],
  clock: ['M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z', 'M12 7v5l3 2'],
  star: ['!M12 2l2.6 7.4L22 12l-7.4 2.6L12 22l-2.6-7.400L2 12l7.400-2.600z'],
  cycle: ['M20 11a8 8 0 0 0-15-3M4 4v5h5M4 13a8 8 0 0 0 15 3M20 20v-5h-5'],
};

function node(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (parent) parent.appendChild(e);
  return e;
}

export function icon(name, cls = '') {
  const svg = node('svg', { viewBox: '0 0 24 24', class: `ico ${cls}`.trim(), 'aria-hidden': 'true' });
  for (const p of PATHS[name]) node('path', p[0] === '!' ? { d: p.slice(1), class: 'fill' } : { d: p }, svg);
  return svg;
}

export function withIcon(el, name) {
  el.prepend(icon(name));
  return el;
}

export function flame() {
  const svg = node('svg', { viewBox: '0 0 24 24', class: 'flame', 'aria-hidden': 'true' });
  node('path', { d: 'M13 1c1 5 7 7 7 13a8 8 0 0 1-16 0c0-3 1.5-5 3-6 0 2 1 3 2 3 2-3 1-7 4-10z' }, svg);
  node('path', { class: 'core', d: 'M12 12c1 3 4 3.5 4 6.500a4 4 0 0 1-8 0c0-2.500 3-3.500 4-6.500z' }, svg);
  return svg;
}

export function waves() {
  const svg = node('svg', { viewBox: '0 0 208 48', class: 'waves', 'aria-hidden': 'true' });
  [10, 18, 30, 22, 40, 48, 34, 20, 28, 44, 36, 24, 32, 16, 10].forEach((h, i) => {
    node('rect', { x: 2 + i * 14, y: 24 - h / 2, width: 8, height: h, rx: 4 }, svg);
  });
  return svg;
}

const BITS = [[28, 40], [92, 22], [150, 60], [250, 28], [318, 66], [366, 26], [22, 150], [362, 140], [48, 240], [344, 250], [16, 340], [372, 350]];
export function confetti() {
  const svg = node('svg', { viewBox: '0 0 390 520', preserveAspectRatio: 'xMidYMin slice', class: 'confetti', 'aria-hidden': 'true' });
  BITS.forEach(([x, y], i) => {
    const cls = `k${(i % 4) + 1}`;
    if (i % 3) node('rect', { x, y, width: 10, height: 19, rx: 4, transform: `rotate(${(i * 47) % 90 - 40} ${x} ${y})`, class: cls }, svg);
    else node('circle', { cx: x, cy: y, r: 6, class: cls }, svg);
  });
  return svg;
}

export function panda(mood, cls = '') {
  const img = document.createElement('img');
  img.className = `panda ${cls}`.trim();
  img.src = `img/panda-${mood}.svg`;
  img.alt = '';
  return img;
}
