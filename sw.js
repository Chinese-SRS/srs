// sw.js - offline app shell (S11_spec item 1). Classic script, served next to index.html; scope is its folder.
// Cache-first for the files listed in SHELL only. Nothing else is intercepted or cached: no other origin (so never
// api.github.com), no request with an Authorization header, no dev page or tests. Audio packs live in IndexedDB.
// A shell change reaches the phone only when SHELL_VERSION changes: run `node tools/stamp_sw.mjs` before a deploy.
// The new worker fetches the whole shell fresh, then waits until the app asks it to take over.
'use strict';

const SHELL_VERSION = '0ce473b1a9d1';
const PREFIX = 'srs-shell-';
const CACHE = PREFIX + SHELL_VERSION;

const SHELL = [
  'index.html',
  'app.css',
  'manifest.webmanifest',
  'img/panda-happy.svg',
  'img/panda-thinking.svg',
  'img/panda-oops.svg',
  'img/panda-celebrate.svg',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'vendor/ts-fsrs-5.3.2.umd.js',
  'js/app.js',
  'js/audio.js',
  'js/budget.js',
  'js/crypt.js',
  'js/dashboard.js',
  'js/day.js',
  'js/fold.js',
  'js/github.js',
  'js/intake.js',
  'js/keystore.js',
  'js/ladder.js',
  'js/outbox.js',
  'js/pastes.js',
  'js/pinyin_view.js',
  'js/placement.js',
  'js/probe.js',
  'js/queue.js',
  'js/recall.js',
  'js/tone_shape.js',
  'js/hooks.js',
  'js/icons.js',
  'js/streak.js',
  'js/duo_pace.js',
  'js/ipa.js',
  'js/drill.js',
  'js/missed.js',
  'js/tuner.js',
  'js/rungs.js',
  'js/sched.js',
  'js/sentences.js',
  'js/session.js',
  'js/store.js',
  'js/store_idb.js',
  'js/sync.js',
  'js/tags.js',
  'js/tone_block.js',
  'js/util.js',
];

const urlOf = (path) => new URL(path, self.location.href).href;
const INDEX = urlOf('index.html');
const ROOT = urlOf('./');
const CACHED = new Set(SHELL.map(urlOf));

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the HTTP cache (Pages keeps files for about 10 minutes); addAll is all or nothing
  event.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((p) => new Request(urlOf(p), { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// sent by the "Update ready" button, never on its own: no reload in the middle of a session
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'skip-waiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || req.headers.has('Authorization')) return;
  const url = new URL(req.url);
  url.hash = '';
  url.search = '';
  const key = req.mode === 'navigate' && url.href === ROOT ? INDEX : url.href;
  if (!CACHED.has(key)) return;
  event.respondWith(caches.open(CACHE).then((c) => c.match(key)).then((hit) => hit || fetch(req)));
});
