// Mandarin SRS phone app (S4 + S5 sync + S6): Home, L0 intro, L1 listen, Reveal, Done, Settings (with Sync and Export),
// Placement and the daily tone block; S7 sentence playback, Flag and coach banners. S6 data is loaded with the session, so the first clip of a placement part or a
// tone block also plays synchronously inside the tap.
// S8: Home -> Paste (privacy warning, then pastes.savePaste) and Settings -> Pasted texts (purge); correction cards.
// S10: the ladder's screens (L2 recall sound, L3 audio cloze, L4 produce, R read) and "For Gemini today" on Home.
// S9: kanji display by class, false-friend banner, "didn't recognize a character", Home -> Stats (weak tags); tag stats are
// refreshed and snapshotted for the laptop at session load, after a tone block and after placement.
// S11: Home offers the Sunday listening probe and the 14-day transfer check (probe.js: one event each, no FSRS
// writes); Stats is the dashboard (dashboard.js); Settings -> Log HSK mock.
// S12: Home shows the Duolingo counts and, at most weekly, a ranking mismatch note; Settings -> "What feels weakest?"
// (event `weak_rank`, sets the tone minutes); tone levels and the L4 "Which tones do you HEAR?" screen; the tone-pair
// grid on the tone end screen and Stats. Settings are read (and checked) at boot and again after a restore; Save writes
// only what he changed on that screen.
// S15: pitch lines on new words, sound cards and missed tone trials (tone_shape.js); his own memory hook on the answer
// side of word cards (hooks.js, event `hook`).
// No innerHTML, textContent only. Sync runs after the tap that triggers it, never before player.play().
// iOS audio rule: the first clip of a session plays synchronously inside the Start tap (the session is already loaded
// when Home shows), and the next card's clip starts inside the grade tap before the write promise is awaited.
import { createSession, ffButton } from './session.js';
import * as sched from './sched.js';
import { IdbStore } from './store_idb.js';
import { DevAudio, PackAudio, Player } from './audio.js';
import { dayKey } from './day.js';
import { icon, withIcon, flame, waves, confetti, panda } from './icons.js';
import { streak } from './streak.js';
import { duoPace } from './duo_pace.js';
import { ipa, INITIAL, TONE_LETTER } from './ipa.js';
import { DRILLS, DRILL_LENGTH, drillById, drillState, drillSource, drillSample, drillMissed, focusDrill } from './drill.js';
import { missedPairs } from './missed.js';
import { uuidv7, clampInt, parseClock } from './util.js';
import { pinyinView, sentenceView } from './pinyin_view.js';
import { unlock, BadPassphrase } from './crypt.js';
import { createGitHub } from './github.js';
import { drainErrorText } from './outbox.js';
import { loadKeystore, forget, isConfigured } from './keystore.js';
import {
  createSyncer, saveTarget, syncStatus, exportAll, requestPersist, storageEstimate, coachBanners, validSetting, staleToneMin,
} from './sync.js';
import { createToneBlock, toneWords, playableWords, lapsePool } from './tone_block.js';
import { refreshTagStats, snapshotTagStats } from './tags.js';
import { privacyHits, lexiconOf, isCorrection } from './intake.js';
import { savePaste, listPastes, purgePaste, topMistakes, findDuplicate, correctionLists, geminiText, PURGE_NOTE } from './pastes.js';
import { mature } from './ladder.js';
import { createPartA, buildPartB, buildPartC, seedFromPlacement, studiedIds } from './placement.js';
import { foldStatus, applyStatus } from './fold.js';
import {
  computeDashboard, planLines, toneGrid, weakMismatch, noteDue, duoCounts, weakRank, toneMinFor, WEAK_KEYS,
  TONE_MINUTES,
} from './dashboard.js';
import { spokenSyl, contours, shapeSvg, shapeRow, redraw } from './tone_shape.js';
import { foldHooks, countMisses, asksHook, cleanHook, HOOK_MAX } from './hooks.js';
import { probeOffer, transferOffer, levelOffer, checkEvent, mockPayload } from './probe.js';
import { weekKey, tuneWeek, tuneEvents, undone, goal } from './tuner.js';

const APP_VER = 'S7-dev';
const DB_NAME = 'mandarin_srs';
const DEFAULTS = { new_per_day: 20, recall_per_day: 10, /* S13 */ budget_min: 90, /* James 01-01: 90 min, as many words as fit */ zero_new_weekday: null, probable_per_day: 15, tone_colors: true, fuzz: true, tone_min: TONE_MINUTES[0], cloze_input: 'pick', weak_rank: WEAK_KEYS };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const root = document.getElementById('app');

// ---- dev clock: ?clock=+36h | +3d | -2h | +30m (C4: only honoured on 127.0.0.1 / localhost, never on Pages) ----
const clock = parseClock(new URLSearchParams(location.search).get('clock'), location.hostname);
const now = () => Date.now() + clock.offset;

// ---- state ----
const ui = { view: 'home', typed: '', revealed: false, pre: null, err: null, msg: null, home: null, summary: null, seed: null, loading: true, fatal: null, sync: null, syncMsg: '', saved: null, storage: null, s6: null, tone: null, place: null, paste: null, pastes: null, stats: null, dash: null, weekly: null, offers: {}, offersDay: null, check: null, saving: false, hooks: new Map(), misses: new Map(), hook: null };
let store, session, audio, player, settings, device, syncer;
let audioPacks = ''; // names of the packs the current PackAudio was built from
let schedParams = ''; // the sched.params the scheduler was last initialised with
let sessionChain = Promise.resolve();
const pending = new Set();
let failedBase = 0; // failed writes of earlier sessions of this page load (C2: sticky until reload)
const failedCount = () => failedBase + (session ? session.summary().failed : 0);

// C3: every action handler goes through tap(): taps within 350 ms of a screen change are ignored (double taps).
const LOCK_MS = 350;
let lockUntil = 0;
let lastScreenKey = null;
const tap = (fn) => (ev) => { if (performance.now() < lockUntil) return undefined; return fn(ev); };

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function btn(label, cls, onclick) {
  const b = el('button', cls, label);
  b.type = 'button';
  if (onclick) b.addEventListener('click', tap(onclick));
  return b;
}
function playClip(id) {
  const url = id ? audio.url(id) : null; // C8: a missing clip (or a pack without it) is silently skipped
  if (url) player.play(url);
}
// the card's arrival audio; synchronous, so the tap that advanced still counts for iOS
function playArrival(cur) {
  if (!cur.arrival.length) { player.stop(); return; } // L2, L4, R: nothing to hear before he answers
  player.playSequence(cur.arrival.map((id) => (id ? audio.url(id) : null)));
}

// C1/C2: every store write promise (grade AND introduce) is tracked; a rejection shows the red banner
function watch(w) {
  if (!w) return;
  pending.add(w);
  w.then(() => pending.delete(w), (e) => {
    pending.delete(w);
    ui.err = 'SAVE FAILED, this review may be lost: ' + String((e && e.message) || e);
    render();
  });
}
function failBanner() {
  const n = failedCount();
  return n > 0 ? el('div', 'banner', `${n} review${n === 1 ? '' : 's'} NOT saved`) : null;
}
function fail(e) {
  ui.err = String((e && e.message) || e);
  render();
}

// ---- boot ----
// PackAudio when packs exist, else DevAudio (dev server). Rebuilt only when the pack list changes.
async function pickAudio() {
  const names = (await store.packNames()).slice().sort().join();
  if (audio && names === audioPacks) return;
  let next = new DevAudio();
  if (names) { next = new PackAudio(store); await next.init(); }
  else next.drop((await store.getMeta('purged_clips')) || []);
  if (audio && audio.revokeAll) audio.revokeAll();
  audio = next;
  audioPacks = names;
}

async function initScheduler(force) {
  const params = await store.getMeta('sched.params'); // a pull may have brought new ones
  const tag = JSON.stringify(params || null);
  if (!force && tag === schedParams) return;
  await sched.initSched({ params: params || undefined, fuzz: !!settings.fuzz });
  schedParams = tag;
}

// serialized: a background sync and a button may both ask for a fresh session
function makeSession() {
  const p = sessionChain.then(async () => {
    await initScheduler(false);
    await pickAudio();
    await tuneUp(); // before the session: it reads the settings
    const stats = await updateTagStats(); // before start(): it reads the focus tags
    const next = createSession({ store, sched, audio, now, settings, device, appVer: APP_VER });
    const home = await next.start();
    if (session) failedBase += session.summary().failed;
    session = next;
    ui.home = home;
    await loadS6(stats);
    ui.sync = await syncStatus(store, now());
  });
  sessionChain = p.catch(() => {});
  return p;
}

// S18: once a week his results change at most two settings; Home says what and why, with Undo
async function tuneUp() {
  ui.tune = null;
  if (await store.getMeta('restore_pending')) return; // his own settings are not back yet
  const tunes = await store.eventsByType('tune');
  let last = tunes[tunes.length - 1] || null;
  const types = ['settings', 'introduce', 'tone_trial', 'probe'];
  if (!last || last.payload.week !== weekKey(now())) {
    const [reviews, ...lists] = await Promise.all([store.allReviews(), ...types.map((t) => store.eventsByType(t))]);
    const tune = tuneWeek({ now: now(), settings, reviews, events: [...tunes, ...lists.flat()] });
    if (tune) {
      const events = tuneEvents(tune, { id: () => uuidv7(now(), Math.random), device, ts: now() });
      await store.commitBatch({ events });
      last = events[0];
    }
  }
  if (!last) return;
  const log = await store.eventsByType('settings');
  // the event is the truth: a tune-up or an Undo whose settings were not saved (the app was closed in between) is finished now
  const latest = new Map(log.map((e) => [e.payload.key, e.payload]));
  const next = {};
  for (const [key, p] of latest) {
    if (p.ref === last.id && validSetting(key, p.value) && settings[key] !== p.value) next[key] = p.value;
  }
  if (Object.keys(next).length) {
    await store.setMeta('settings_user', Object.assign({}, await store.getMeta('settings_user'), next));
    settings = Object.assign({}, settings, next);
  }
  ui.tune = { ev: last, undone: undone(last, log), seen: (await store.getMeta('tune_seen')) === last.id };
}

// recompute the weak-spot model (design 8.3) and queue its snapshot for the laptop
async function updateTagStats() {
  const list = await refreshTagStats(store, now());
  await snapshotTagStats(store, list, { now: now(), device });
  return list;
}

// everything the placement and tone screens need, read ahead so their Start taps stay synchronous
async function loadS6(stats) {
  const [items, cards, reviews, intro, probable, status, hints, rejects, results, pairs, partnerWords, decoys] = await Promise.all([
    store.allItems(), store.allCards(), store.allReviews(), store.eventsByType('introduce'), store.eventsByType('probable'),
    store.eventsByType('status'), store.eventsByType('seed_hint'), store.eventsByType('ff_reject'),
    store.eventsByType('placement_result'), store.getMeta('tone_pairs'), store.getMeta('partner_words'), store.getMeta('decoys'),
  ]);
  const [intake, focus, leeches] = await Promise.all([store.eventsByType('intake'), store.getMeta('focus_tags'), store.eventsByType('leech')]);
  ui.hooks = foldHooks(await store.eventsByType('hook'));
  ui.misses = countMisses(reviews, ui.hooks);
  const folded = foldStatus([...intro, ...probable, ...status, ...hints, ...rejects, ...leeches]);
  ui.s6 = {
    items: items.map((i) => applyStatus(i, folded.get(i.id))),
    have: studiedIds(cards),
    realReview: reviews.some((r) => !r.synthetic),
    placed: results.length > 0,
    stats,
    lapse: lapsePool(reviews, intro, now()),
    pairs: pairs || [],
    partnerWords: partnerWords || [],
    decoys: decoys || [],
    // read ahead: the Copy tap must write the clipboard synchronously
    gemini: geminiText({ intakeEvents: intake, focus: focus || [], reviews, items, now: now() }),
  };
  // trials only ask what can be heard: a pack without a clip would otherwise play silence
  const has = (id) => (audio.has ? audio.has(id) : !!audio.url(id)); // has(): no blob URL per clip
  ui.s6.playable = has;
  ui.s6.audible = playableWords(ui.s6.items, has);
  ui.s6.audiblePartners = playableWords(ui.s6.partnerWords, has);
  ui.s6.toneReady = toneWords(ui.s6.audible).length > 0;
  await loadDuo(cards, reviews);
  ui.s6.stamps = [...reviews.filter((r) => !r.synthetic), ...ui.s6.trials].map((x) => x.ts);
  await loadOffers(cards, reviews, intro, has);
}

// S12: the tone levels' inputs, the Duolingo line and the weekly ranking note
async function loadDuo(cards, reviews) {
  const [duo, trials, shown] = await Promise.all([
    store.getMeta('duo'), store.eventsByType('tone_trial'), store.getMeta('weak_note'),
  ]);
  ui.s6.duo = duo;
  ui.s6.trials = trials;
  ui.s6.duoCounts = duoCounts(duo, cards, now());
  const today = dayKey(now());
  const note = weakMismatch({ now: now(), rank: settings.weak_rank, reviews, events: trials });
  ui.s6.weakNote = note && noteDue(shown && shown.day, today) ? note : null;
  if (ui.s6.weakNote && !(shown && shown.day === today)) await store.setMeta('weak_note', { day: today });
}

// read ahead like the tone block, so the check's Start tap stays synchronous
async function loadOffers(cards, reviews, intro, playable) {
  const [levels, levelSkipped, probes, transfers, flags, sentences, probeSkipped, transferSkipped] = await Promise.all([
    store.eventsByType('level'), store.getMeta('level_skipped'),
    store.eventsByType('probe'), store.eventsByType('transfer'), store.eventsByType('flag'), store.allSentences(),
    store.getMeta('probe_skipped'), store.getMeta('transfer_skipped'),
  ]);
  const items = ui.s6.items;
  ui.offersDay = dayKey(now());
  ui.offers = {
    level: levelOffer({ now: now(), items, playable, events: levels, skipped: levelSkipped }),
    probe: probeOffer({ now: now(), items, studied: ui.s6.have, playable, events: probes, skipped: probeSkipped }),
    transfer: transferOffer({
      now: now(), items, cards, sentences, reviews, playable, skipped: transferSkipped,
      events: [...intro, ...transfers, ...flags],
    }),
  };
}

// the end-of-session tone block must see this session's misses and new words; its Start tap stays synchronous
async function refreshLapse() {
  try {
    await Promise.allSettled([...pending]);
    const [reviews, intro] = await Promise.all([store.allReviews(), store.eventsByType('introduce')]);
    if (ui.s6) ui.s6.lapse = lapsePool(reviews, intro, now());
  } catch (e) {
    fail(e);
  }
}

// dev server stand-in for the S6 data of a full bundle (same pattern as the item seed). Fetched once per app load and
// stored when its `version` changed (a server without one: stored every time).
async function seedS6() {
  if (ui.seed !== 'dev') return;
  try {
    const res = await fetch(new URL('../api/app/s6', location.href));
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (data.version && data.version === (await store.getMeta('s6_version'))) return;
    for (const k of ['decoys', 'tone_pairs', 'partner_words']) await store.setMeta(k, data[k] || []);
    await store.setMeta('s6_version', data.version || null);
  } catch (_) { /* no dev server or an older one: placement runs without decoys, tone block without pairs */ }
}

async function seedIfEmpty() {
  ui.seed = await store.getMeta('seed');
  if ((await store.countItems()) > 0 || isConfigured(await loadKeystore(store))) return; // words come from sync
  try {
    const res = await fetch(new URL('../api/app/items', location.href));
    if (!res.ok) throw new Error(String(res.status));
    await store.putItems(await res.json());
    await store.setMeta('seed', 'dev');
    ui.seed = 'dev';
  } catch (_) { // no dev server (the published app): Settings must still open
    ui.msg = 'No words yet. Set up Sync in Settings.';
  }
}

async function loadSettings() {
  const saved = (await store.getMeta('settings_user')) || {};
  if (staleToneMin(saved.tone_min, await store.eventsByType('settings'))) delete saved.tone_min;
  for (const key of Object.keys(DEFAULTS)) if (key in saved && !validSetting(key, saved[key])) delete saved[key];
  settings = Object.assign({}, DEFAULTS, saved);
  settings.weak_rank = weakRank(settings.weak_rank);
  if (saved.tone_min === undefined) settings.tone_min = TONE_MINUTES[settings.weak_rank.indexOf('tones')];
}

async function boot() {
  try {
    store = new IdbStore({ name: DB_NAME });
    await store.init();
    device = await store.getMeta('device');
    if (!device) {
      device = 'dev-' + crypto.randomUUID().slice(0, 8);
      await store.setMeta('device', device);
    }
    await loadSettings();
    await initScheduler(true);
    player = new Player(document.getElementById('player'));
    await seedIfEmpty();
    await seedS6();
    syncer = createSyncer({ store, device, appVer: APP_VER, now });
    await makeSession();
  } catch (e) {
    ui.err = String((e && e.message) || e);
  }
  ui.loading = false;
  render();
  if (syncer && session) {
    listenForSync();
    requestPersist(); // not awaited (A7)
    syncNow(); // app open
  }
}

// ---- sync triggers ----
async function refreshSession() {
  if (ui.view === 'home' && !ui.loading) {
    ui.loading = true; // Start must not run on a session that is being replaced
    render();
    try { await makeSession(); } catch (e) { ui.err = String((e && e.message) || e); }
    ui.loading = false;
  } else if (ui.view === 'settings') {
    try { await makeSession(); } catch (e) { ui.err = String((e && e.message) || e); }
  }
  // mid-session or on Done: nothing to do, going Home builds a fresh session anyway
}

async function syncNow({ pull = true } = {}) {
  let res = null;
  try {
    await Promise.allSettled([...pending]);
    res = await syncer.run({ pull });
    const got = res.pull;
    if (got && got.restored) { // before the next session is built
      const fuzz = settings.fuzz;
      await loadSettings();
      if (settings.fuzz !== fuzz) await initScheduler(true);
    }
    if (got && (got.bundles || got.packs || got.reviews || got.restored)) {
      if (got.bundles && (await store.getMeta('bundle_items'))) { await store.setMeta('seed', null); ui.seed = null; }
      await refreshSession();
    }
    ui.sync = await syncStatus(store, now());
  } catch (e) {
    res = { status: 'error', error: String((e && e.message) || e) };
  }
  if (ui.view === 'home') render(); // never re-render Settings behind his typing
  return res;
}

// runs after the current tap handler has returned, so it never delays the next clip
const syncSoon = (opts) => setTimeout(() => syncNow(opts), 0);

// Probe and transfer offers belong to one study day: after the 04:00 rollover they are withdrawn at once, and Home
// gets a fresh session (and fresh offers). Away from Home, the next Home render or goHome rebuilds them.
function checkDay() {
  if (!ui.offersDay || ui.offersDay === dayKey(now())) return;
  ui.offers = {};
  if (ui.view !== 'home' || ui.loading) return;
  ui.offersDay = null; // one rebuild
  setTimeout(async () => { await refreshSession(); render(); }, 0);
}

let lastFocusSync = 0;
function onVisible() {
  const day = ui.offersDay;
  checkDay();
  if (day !== ui.offersDay && ui.view === 'home') render(); // the old buttons go now, not after the sync
  if (performance.now() - lastFocusSync < 5000) return; // focus and visibilitychange arrive together
  lastFocusSync = performance.now();
  syncNow();
}

function listenForSync() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushTrials(); // a tone block writes every 10 trials; do not lose the rest
      syncer.onHide().catch(() => {}); // the outbox is the guarantee (A6)
    }
    else onVisible();
  });
  window.addEventListener('focus', onVisible);
}

// ---- actions ----
function onStart() {
  // Session data is loaded already: everything up to playClip is synchronous, so the tap still counts for iOS.
  // recheck(): a 'wait' or 'done' state seen on Home may be stale (cards came due while Home was open).
  const cur = session.recheck();
  ui.err = null;
  ui.revealed = false;
  ui.pre = null;
  ui.typed = '';
  ui.hook = null;
  if (cur.mode === 'wait') {
    ui.summary = session.summary();
    ui.view = 'done';
    render();
    refreshLapse();
    return;
  }
  if (cur.mode === 'done') {
    ui.msg = 'Nothing to do right now.';
    render();
    return;
  }
  ui.msg = null;
  ui.view = 'card';
  render();
  playArrival(cur);
}

function afterAdvance() {
  const cur = session.current();
  if (cur.mode === 'done' || cur.mode === 'wait') {
    ui.summary = session.summary();
    ui.view = 'done';
    render();
    refreshLapse();
    syncSoon({ pull: false }); // session end
    return;
  }
  render();
  playArrival(cur);
}

function onIntroduce() {
  ui.revealed = false;
  ui.pre = null;
  let r;
  try {
    r = session.introduce(); // synchronous up to the (un-awaited) write
  } catch (e) {
    fail(e);
    return;
  }
  watch(r && r.write); // C1: a rejected introduce write shows the same banner as a rejected grade
  afterAdvance();
}

// Done screen's Continue (A4): re-check now; a learning card within 60 s of due is served, else stay.
function onContinue() {
  const cur = session.recheck();
  ui.revealed = false;
  ui.pre = null;
  if (cur.card) {
    ui.typed = '';
    ui.hook = null;
    ui.view = 'card';
    render();
    playArrival(cur); // inside the tap handler, synchronous
  } else {
    ui.summary = session.summary();
    render();
  }
}

function onCommit(kind) {
  try {
    const r = session.commit(kind);
    const set = (v) => {
      ui.pre = (v && typeof v === 'object') ? (v.prehighlight ?? null) : (v ?? null);
      ui.revealed = true;
      render();
    };
    if (r && typeof r.then === 'function') r.then(set, fail);
    else set(r);
  } catch (e) {
    fail(e);
  }
}

function onAid(kind, clipId) {
  session.aid(kind);
  playClip(clipId);
}

function onFlag() {
  let res;
  try {
    res = session.flag();
  } catch (e) {
    fail(e);
    return;
  }
  player.stop();
  watch(res.write);
  render();
}

function onGrade(rating) {
  let res;
  const cur = session.current();
  const itemId = cur.item && cur.item.id;
  try {
    res = session.grade(rating); // synchronous up to the (un-awaited) write
  } catch (e) {
    fail(e);
    return;
  }
  ui.revealed = false;
  ui.pre = null;
  ui.typed = '';
  watch(res && res.write);
  const noted = settleHook(itemId);
  if (rating === 1 && itemId && !noted) ui.misses.set(itemId, (ui.misses.get(itemId) || 0) + 1);
  afterAdvance(); // renders, then starts the next clip before the write settles
  const n = session.summary().reviews;
  if (n && n % 20 === 0 && ui.view === 'card') syncSoon({ pull: false });
}

async function goHome() {
  ui.view = 'home';
  ui.err = null;
  ui.msg = null;
  ui.tone = null;
  ui.drill = null;
  ui.place = null;
  if (!pasteUnsaved()) ui.paste = null;
  ui.pastes = null;
  ui.check = null;
  ui.loading = true; // render now: the Done screen's buttons must not stay live while the new session loads
  render();
  try {
    await Promise.allSettled([...pending]);
    await makeSession(); // C5: a fresh session (new id, fresh shown/deferred/tally), not start() on the old one
  } catch (e) {
    ui.err = String((e && e.message) || e);
  }
  ui.loading = false;
  render();
}

// ---- tone trials (daily block and placement Part B share the screen, the logging and the ding) ----
let audioCtx = null;
let clipEndedAt = null; // for rt_ms, measured from the end of the clip
function armClip() {
  clipEndedAt = null;
  const el2 = document.getElementById('player');
  el2.addEventListener('ended', () => { clipEndedAt = performance.now(); }, { once: true });
}
const sinceClip = () => (clipEndedAt === null ? 0 : performance.now() - clipEndedAt);
function playTimed(id) { armClip(); playClip(id); }

function ding() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  audioCtx ||= new AC();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.frequency.value = 880; // set .value: the constructor default stays 440 Hz otherwise
  gain.gain.value = 0.15;
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.start();
  osc.stop(audioCtx.currentTime + 0.08);
}

const activeBlock = () => (ui.tone && ui.tone.block) || (ui.place && ui.place.block) || null;

function flushTrials() {
  const block = activeBlock();
  const events = block ? block.drain() : [];
  if (!events.length) return Promise.resolve();
  const w = store.commitBatch({ events });
  watch(w);
  return w.catch(() => {});
}

let unsaved = 0;
function countTrial() { if (++unsaved >= 10) { unsaved = 0; flushTrials(); } }

// the inputs of a sound drill at the step he has reached; null without a drill
const drillData = () => ({ words: ui.s6.audible, pairs: ui.s6.pairs, partnerWords: ui.s6.audiblePartners, missed: missedPairs(ui.s6.trials) });
const source = (id) => (id ? drillSource(id, { ...drillData(), step: drillState(id, ui.s6.trials).step }) : null);

const toneLabel = () => `Tone \u00b7 ${settings.tone_min} min`;

// called straight from a tap: everything up to the first play() is synchronous
function startTone() {
  const d = ui.s6;
  const block = createToneBlock({
    words: d.audible, partnerWords: d.audiblePartners, pairs: d.pairs, stats: d.stats, lapse: d.lapse,
    now, minutes: settings.tone_min, device, duo: d.duo, history: d.trials, focus: source(focusDrill(d.trials)),
    retry: true, missed: missedPairs(d.trials),
  });
  const trial = block.next();
  if (!trial) { ui.msg = 'No tone audio yet.'; ui.view = 'home'; render(); return; }
  unsaved = 0;
  ui.tone = { block, trial, res: null, picked: null, done: null };
  ui.err = null;
  ui.view = 'tone';
  render();
  playTimed(trial.clip);
}

// a sound drill: DRILL_LENGTH trials of one contrast on the tone screen. Called straight from a tap, like startTone.
function startDrill(id) {
  const from = source(id);
  const plan = [];
  for (let i = 0; i < DRILL_LENGTH; i++) { const t = from.next(); if (t) plan.push(t); }
  const block = createToneBlock({ words: ui.s6.audible, stats: ui.s6.stats, pairs: ui.s6.pairs, plan, now, device, context: 'drill', retry: true });
  const trial = block.next();
  if (!trial) return;
  unsaved = 0;
  ui.tone = { block, trial, res: null, picked: null, done: null, drill: id };
  ui.err = null;
  ui.view = 'tone';
  render();
  playTimed(trial.clip);
}

function openDrills() {
  player.stop();
  ui.tone = null;
  ui.drill = null;
  ui.view = 'drills';
  render();
}

function toneAdvance() {
  if (ui.view !== 'tone' || !ui.tone || ui.tone.done) return;
  const trial = ui.tone.block.next();
  if (!trial) { finishTone(); return; }
  ui.tone.trial = trial;
  ui.tone.res = null;
  ui.tone.picked = null;
  render();
  playTimed(trial.clip);
}

function onToneAnswer(i) {
  const t = ui.tone;
  if (t.res) return;
  t.res = t.block.answer(i, sinceClip());
  t.picked = i;
  countTrial();
  render();
  if (t.res.correct && t.trial.kind === 'sandhi') {
    ding(); // no auto-advance: the written / spoken reveal stays until Next
  } else if (t.res.correct) {
    ding();
    const n = t.trial.n;
    setTimeout(() => { if (ui.tone === t && t.trial.n === n) toneAdvance(); }, 350);
  } else {
    player.playSequence(t.res.playlist.map((id) => audio.url(id)));
  }
}

async function finishTone() {
  const t = ui.tone;
  t.done = { ...t.block.summary(), accuracy: t.block.accuracy() };
  player.stop();
  render();
  unsaved = 0;
  await flushTrials();
  try {
    await updateTagStats();
    const trials = await store.eventsByType('tone_trial');
    t.grid = toneGrid(trials, now());
    if (ui.s6) ui.s6.trials = trials; // the next block sees the levels this one opened
    if (ui.tone === t && ui.view === 'tone') render();
  } catch (e) {
    fail(e);
  }
  syncSoon({ pull: false });
}

function pinyinSpans(syl) {
  const box = el('span', 'opt-py');
  for (const x of syl) box.appendChild(el('span', 'py t' + (x.t >= 1 && x.t <= 4 ? x.t : 5), x.s));
  return box;
}

function ipaSpan(syl) {
  const s = el('span', 'ipa', `[${syl.map((x) => ipa(x.s, x.t) || x.s).join(' ')}]`);
  s.lang = 'zh-Latn-fonipa';
  return s;
}

function trialOptions(trial, picked, onPick) {
  const box = el('div', 'options two');
  if (trial.options.every((o) => o.syl.length === 1)) box.className += ' one';
  trial.options.forEach((o, i) => {
    let cls = 'big opt';
    if (picked !== null && i === trial.answer) cls += ' right';
    else if (picked === i) cls += ' wrong';
    const b = el('button', cls);
    b.type = 'button';
    if (o.hanzi) b.appendChild(el('span', 'opt-hz', o.hanzi));
    if (trial.drill && trial.drill.startsWith('tone.')) b.appendChild(shapeRow(o.syl));
    else b.appendChild(pinyinSpans(o.syl));
    if (/^(init|final)\./.test(trial.contrast || '')) b.appendChild(ipaSpan(o.syl));
    b.addEventListener('click', tap(() => onPick(i)));
    box.appendChild(b);
  });
  return box;
}

const tagName = (tag) => tag.replace('tone.pair.', '').replace('tone.single.', 'tone ').replace('tone.sandhi.', 'change ');

const pairName = (c) => `${c.pair} ${Math.round(c.rate * 100)}% (${c.n})`;

// first tone down, second tone across; accuracy and n
function toneGridBox(grid) {
  const box = el('div');
  const table = el('table', 'grid');
  const seconds = [1, 2, 3, 4, 0];
  const head = el('tr');
  head.appendChild(el('th', null, '1st \\ 2nd'));
  for (const y of seconds) head.appendChild(el('th', null, String(y)));
  table.appendChild(head);
  for (const x of [1, 2, 3, 4]) {
    const row = el('tr');
    row.appendChild(el('th', null, String(x)));
    for (const y of seconds) {
      const c = grid.cells[`${x}-${y}`];
      const td = el('td', null, c ? `${Math.round(c.rate * 100)}%` : '\u2013');
      if (c) td.appendChild(el('span', 'muted', `n ${c.n}`));
      row.appendChild(td);
    }
    table.appendChild(row);
  }
  box.appendChild(table);
  box.appendChild(el('p', 'muted', grid.weakest.length ? `Weakest: ${grid.weakest.map(pairName).join(', ')}` : 'No weak pair yet.'));
  return box;
}

// L4 after the answer: what is written against what was heard
function sandhiReveal(word) {
  const box = el('div', 'word');
  box.appendChild(el('p', 'hanzi', word.hanzi));
  for (const [label, syl] of [['Written', word.syl], ['Spoken', word.spoken_syl]]) {
    const line = el('div', 'field');
    line.appendChild(el('span', null, label));
    line.appendChild(pinyinSpans(syl));
    box.appendChild(line);
  }
  return box;
}

// S15: after a wrong answer, the pitch lines of what was heard over those of what he picked; null when the two have the
// same lines (a pair that differs in a consonant or vowel). A minimal pair's options are written, so its words are used.
function missedShapes(t) {
  const { kind, options, answer, word, other } = t.trial;
  const heard = kind === 'pair' ? spokenSyl(word) : options[answer].syl;
  const picked = kind === 'pair' ? spokenSyl(other) : options[t.picked].syl;
  const lines = (syl) => JSON.stringify(contours(syl.map((x) => x.t)));
  if (lines(heard) === lines(picked)) return null;
  const box = el('div', 'lines');
  for (const [label, syl] of [['Heard', heard], ['You picked', picked]]) {
    const line = el('div', 'pitch');
    line.appendChild(el('span', 'muted', label));
    line.appendChild(shapeRow(syl));
    box.appendChild(line);
  }
  return box;
}

function accuracyTable(rows) {
  const box = el('div', 'acc muted');
  for (const r of rows) box.appendChild(el('span', 'chip', `${tagName(r.tag)}: ${r.correct}/${r.n}`));
  return box;
}

function viewTone() {
  const f = document.createDocumentFragment();
  const t = ui.tone;
  if (t.done) {
    const pct = t.done.n ? Math.round((t.done.correct / t.done.n) * 100) : 0;
    f.appendChild(party(t.drill ? drillName(drillById(t.drill)) : 'Tone block done', t.done.n > 0, [['tone', t.done.n, 'Trials', 'c'], ['check', `${pct}%`, 'Right', 'b']]));
    if (t.drill) {
      f.appendChild(el('p', 'muted mid', drillLine(t.drill)));
      const again = btn('Again', 'coral big', () => startDrill(t.drill));
      if (!t.grid) again.disabled = true; // until this drill's answers are stored: they decide the next step
      f.appendChild(again);
      f.appendChild(btn('Sound drills', 'big', openDrills));
      const failed = failBanner();
      if (failed) f.appendChild(failed);
      return f;
    }
    f.appendChild(accuracyTable(t.done.accuracy));
    if (t.grid) f.appendChild(panel('Tone pairs (28 d)', toneGridBox(t.grid)));
    const sticky = failBanner();
    if (sticky) f.appendChild(sticky);
    f.appendChild(btn('Home', 'primary big', goHome));
    return f;
  }
  const sum = t.block.summary();
  const left = Math.ceil(sum.msLeft / 1000);
  const bar = el('div', 'topbar');
  bar.appendChild(btn('Stop', 'ghost', finishTone));
  bar.appendChild(t.drill ? progressBar(sum.n, t.block.total()) : progressBar(settings.tone_min * 60 - left, settings.tone_min * 60));
  f.appendChild(bar);
  const clock = t.drill ? `${t.trial.n} of ${t.block.total()}` : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`;
  f.appendChild(el('div', 'muted small mid', `${clock} \u00b7 ${sum.correct}/${sum.n} right`
    + (t.trial.drill ? ` \u00b7 ${drillName(drillById(t.trial.drill))}` : t.trial.level ? ` \u00b7 Level ${t.trial.level}` : '')));
  const sandhi = t.trial.kind === 'sandhi';
  f.appendChild(ask(sandhi ? 'Which tones do you HEAR?' : 'Which one did you hear?'));
  f.appendChild(playButton(() => { playClip(t.trial.clip); redraw(root); }, true, 'mini'));
  f.appendChild(trialOptions(t.trial, t.picked, onToneAnswer));
  if (sandhi && t.res) f.appendChild(sandhiReveal(t.trial.word));
  if (t.res && (sandhi || !t.res.correct)) {
    const box = resultSheet(t.res.correct);
    const shapes = !t.res.correct && missedShapes(t);
    if (shapes) {
      box.appendChild(shapes);
      box.appendChild(el('div', 'muted small mid', TRACE));
    }
    if (t.trial.kind === 'pair' && !t.res.correct) box.appendChild(compareRow(t.trial));
    box.appendChild(btn('Next', t.res.correct ? 'primary big' : 'sun big', toneAdvance));
    f.appendChild(box);
  }
  return f;
}

// both sides of a minimal pair, each on its own button
function compareRow(trial) {
  const row = el('div', 'row');
  for (const w of [trial.word, trial.other]) {
    const id = w.tone_clips[trial.voice] || Object.values(w.tone_clips)[0];
    row.appendChild(withIcon(btn(w.syl.map((x) => x.s).join(' '), 'big', () => playClip(id)), 'play'));
  }
  return row;
}

// ---- sound drills (docs/S19_drills.md) ----
const sideName = (d, x) => (d.group === 'tone' ? `tone ${x}` : x);
const drillName = (d) => (d.group === 'tone' ? `Tone ${d.a} / ${d.b}` : `${d.a} / ${d.b}`);
const drillIpa = (d) => [d.a, d.b].map((x) => `[${d.group === 'tone' ? TONE_LETTER[x] : INITIAL[x]}]`).join(' ');
const MISSED_SHOWN = 6;
const STEP_NAME = { 1: 'one voice', 2: 'both voices', 3: 'in words' };
function drillLine(id) {
  const s = drillState(id, ui.s6.trials);
  const step = s.passed ? 'passed' : `step ${s.step} of ${s.steps}: ${STEP_NAME[s.step]}`;
  return s.rate === null ? step : `${step} \u00b7 last ${Math.min(s.n, 20)}: ${Math.round(s.rate * 100)}%`;
}

function viewDrills() {
  const f = document.createDocumentFragment();
  const bar = el('div', 'topbar');
  bar.appendChild(btn('Home', 'ghost', goHome));
  bar.appendChild(el('h2', null, 'Sound drills'));
  f.appendChild(bar);
  const data = drillData();
  for (const [group, title] of [['tone', 'Tones'], ['cons', 'Consonants']]) {
    f.appendChild(el('h2', null, title));
    for (const d of DRILLS.filter((x) => x.group === group)) {
      if (!drillSample(d.id, data)) continue;
      const b = btn('', 'rowcard', () => { ui.drill = d.id; ui.view = 'drill'; render(); });
      const txt = el('span', 'txt');
      const top = el('span', 'drilltop', drillName(d));
      const sym = el('span', 'ipa', drillIpa(d));
      top.appendChild(sym);
      txt.appendChild(top);
      txt.appendChild(el('span', 'muted small', drillLine(d.id)));
      b.appendChild(txt);
      b.appendChild(icon('next'));
      f.appendChild(b);
    }
  }
  return f;
}

// the two sounds side by side, then Start
function viewDrill() {
  const f = document.createDocumentFragment();
  const d = drillById(ui.drill);
  const bar = el('div', 'topbar');
  bar.appendChild(btn('Back', 'ghost', openDrills));
  bar.appendChild(el('h2', null, drillName(d)));
  f.appendChild(bar);
  const pair = drillSample(d.id, drillData());
  const row = el('div', 'options two');
  [['a', d.a], ['b', d.b]].forEach(([k, x], i) => {
    const s = pair[k];
    const b = el('button', 'big opt');
    b.type = 'button';
    b.appendChild(el('span', 'small', sideName(d, x)));
    b.appendChild(d.group === 'tone' ? shapeRow(s.syl) : pinyinSpans(s.syl));
    b.appendChild(ipaSpan(s.syl));
    if (d.note) b.appendChild(el('span', 'muted small', d.note[i]));
    b.appendChild(icon('play'));
    b.addEventListener('click', tap(() => { playClip(s.clip); redraw(b); }));
    row.appendChild(b);
  });
  f.appendChild(row);
  f.appendChild(el('p', 'muted mid', drillLine(d.id)));
  const missed = drillMissed(d.id, drillData()).slice(0, MISSED_SHOWN);
  if (missed.length) {
    f.appendChild(el('h2', null, 'Missed'));
    const list = el('div', 'options two');
    for (const m of missed) {
      const b = btn('', 'missedpair', () => { player.playSequence([m.a.clip, m.b.clip].map((c) => audio.url(c))); });
      for (const x of [pinyinSpans(m.a.syl), el('span', 'muted', '/'), pinyinSpans(m.b.syl)]) b.appendChild(x);
      list.appendChild(b);
    }
    f.appendChild(list);
  }
  f.appendChild(btn(`Start \u00b7 ${DRILL_LENGTH}`, 'coral huge', () => startDrill(d.id)));
  return f;
}

// ---- placement ----
function openPlacement() {
  if (!ui.s6 || ui.s6.realReview) return;
  ui.place = { stage: 'intro' };
  ui.err = null;
  ui.view = 'placement';
  render();
}

function logPlacement(payload) {
  const ts = now();
  watch(store.appendEvent({ id: uuidv7(ts), device, ts, type: 'placement_answer', payload }));
}

function startPartA() {
  const p = ui.place;
  p.a = createPartA({ items: ui.s6.items, decoys: ui.s6.decoys, playable: ui.s6.playable });
  p.trial = p.a.next();
  if (!p.trial) { p.stage = 'intro'; ui.err = 'No word audio yet: placement needs HSK 1-4 clips.'; render(); return; }
  p.stage = 'A';
  render();
  playTimed(p.trial.clip);
}

function onPartA(i) {
  const p = ui.place;
  logPlacement(p.a.answer(i, sinceClip()));
  p.trial = p.a.next();
  if (p.trial) {
    render();
    playTimed(p.trial.clip);
  } else {
    p.result = p.a.result();
    p.stage = 'Bintro';
    render();
  }
}

function startPartB() {
  const p = ui.place;
  p.block = createToneBlock({ words: ui.s6.audible, plan: buildPartB(ui.s6.audible), now, device, context: 'placement' });
  p.trial = p.block.next();
  unsaved = 0;
  p.stage = p.trial ? 'B' : 'Cintro';
  render();
  if (p.trial) playTimed(p.trial.clip);
}

// the baseline is a measurement: no feedback, straight to the next clip
function onPartB(i) {
  const p = ui.place;
  p.block.answer(i, sinceClip());
  countTrial();
  p.trial = p.block.next();
  if (p.trial) {
    render();
    playTimed(p.trial.clip);
  } else {
    flushTrials();
    p.stage = 'Cintro';
    render();
  }
}

function startPartC() {
  const p = ui.place;
  p.c = buildPartC(ui.s6.items);
  p.ci = 0;
  p.cRight = [];
  p.cAt = performance.now();
  if (!p.c.length) { finishPlacement(null); return; }
  p.stage = 'C';
  render();
}

function onPartC(i) {
  const p = ui.place;
  const t = p.c[p.ci];
  const correct = i === t.answer;
  logPlacement({ part: 'C', item_id: t.id, band: t.band, choice: i === null ? null : t.options[i], correct, rt_ms: Math.round(performance.now() - p.cAt) });
  p.cRight.push({ band: t.band, correct });
  p.ci++;
  p.cAt = performance.now();
  if (p.ci < p.c.length) { render(); return; }
  const byBand = [1, 2, 3, 4].map((b) => p.cRight.filter((x) => x.band === b && x.correct).length);
  finishPlacement({ n: p.cRight.length, correct: p.cRight.filter((x) => x.correct).length, by_band: byBand });
}

async function finishPlacement(reading) {
  const p = ui.place;
  p.stage = 'saving';
  render();
  try {
    await Promise.allSettled([...pending]);
    if ((await store.allReviews()).some((r) => !r.synthetic)) throw new Error('Reviews exist already: placement was not saved.');
    p.result.reading = reading;
    const out = seedFromPlacement(p.result, ui.s6.items, now(), { device, appVer: APP_VER, have: ui.s6.have });
    await store.commitBatch(out);
    await updateTagStats();
    p.out = out;
    p.stage = 'result';
    syncSoon({ pull: false });
  } catch (e) {
    ui.err = 'Placement was NOT saved: ' + String((e && e.message) || e);
    p.stage = 'failed';
  }
  render();
}

function meaningOptions(options, onPick) {
  const box = el('div', 'options');
  options.forEach((g, i) => box.appendChild(btn(g, 'big opt', () => onPick(i))));
  box.appendChild(btn('Don\u2019t know', 'big opt muted', () => onPick(null)));
  return box;
}

function viewPlacement() {
  const f = document.createDocumentFragment();
  const p = ui.place;
  const stage = (title, text, ...buttons) => {
    f.appendChild(el('h1', null, title));
    if (text) f.appendChild(el('p', null, text));
    const s = el('div', 'stack');
    for (const b of buttons) s.appendChild(b);
    f.appendChild(s);
  };
  if (p.stage === 'intro') {
    stage('Placement', 'About 10 minutes, with sound. Part A: hear a word and pick its meaning. Part B: hear tones. Part C (optional): read characters.',
      btn('Start', 'primary big', startPartA), btn('Back', 'big', goHome));
  } else if (p.stage === 'A') {
    f.appendChild(el('div', 'muted', `Part A \u00b7 word ${p.trial.n}`));
    f.appendChild(ask('What does this word mean?'));
    f.appendChild(playButton(() => playClip(p.trial.clip)));
    f.appendChild(meaningOptions(p.trial.options, onPartA));
  } else if (p.stage === 'Bintro') {
    stage('Part B: tones', '40 short sounds. Pick what you heard.', btn('Start tones', 'primary big', startPartB));
  } else if (p.stage === 'B') {
    f.appendChild(el('div', 'muted', `Part B \u00b7 ${p.trial.n}`));
    f.appendChild(ask('Which one did you hear?'));
    f.appendChild(playButton(() => playClip(p.trial.clip)));
    f.appendChild(trialOptions(p.trial, null, onPartB));
  } else if (p.stage === 'Cintro') {
    stage('Part C: reading (optional)', '20 words in characters. Pick the meaning.',
      btn('Start reading', 'primary big', startPartC), btn('Skip', 'big', () => finishPlacement(null)));
  } else if (p.stage === 'C') {
    const t = p.c[p.ci];
    f.appendChild(el('div', 'muted', `Part C \u00b7 ${p.ci + 1} of ${p.c.length}`));
    f.appendChild(ask('What does this mean?'));
    f.appendChild(el('p', 'hanzi listen', t.hanzi));
    f.appendChild(meaningOptions(t.options, onPartC));
  } else if (p.stage === 'saving') {
    f.appendChild(el('p', 'muted', 'Saving...'));
  } else if (p.stage === 'result') {
    const [lo, hi] = p.result.range;
    stage('Placement done', `You know about ${lo}-${hi} of the top HSK words by ear.`, btn('Home', 'primary big', goHome));
    f.appendChild(el('div', 'muted', `${p.out.seeded} words start as known \u00b7 ${p.out.probable} to check quickly`));
  } else {
    stage('Placement', null, btn('Home', 'primary big', goHome));
  }
  return f;
}

// ---- listening probe and transfer check (S11): rating only, one event at the end, never a card ----
const CHECK_TITLE = { level: 'Level check', probe: 'Listening probe', transfer: 'Transfer check' };

function startCheck(offer) {
  if (offer.day !== dayKey(now())) { // a button left over from yesterday
    checkDay();
    render();
    return;
  }
  ui.check = { offer, answers: [], revealed: false, done: false };
  ui.err = null;
  ui.msg = null;
  ui.view = 'check';
  render();
  playClip(offer.list[0].clip); // inside the tap
}

async function skipCheck(kind) {
  const offer = ui.offers[kind];
  ui.offers[kind] = null;
  render();
  try { await store.setMeta(`${kind}_skipped`, offer.day); } catch (e) { fail(e); }
}

function finishCheck() {
  const c = ui.check;
  if (c.done) return;
  c.done = true;
  player.stop();
  if (c.answers.length) {
    const ts = now();
    const ev = checkEvent(c.offer, c.answers, { id: uuidv7(ts), device, ts });
    c.est = ev.payload.est;
    watch(store.appendEvent(ev));
    ui.offers[c.offer.kind] = null;
    syncSoon({ pull: false });
  }
  render();
}

function onCheckRate(knew) {
  const c = ui.check;
  c.answers.push(knew);
  c.revealed = false;
  const next = c.offer.list[c.answers.length];
  if (!next) { finishCheck(); return; }
  render();
  playClip(next.clip);
}

function viewCheck() {
  const f = document.createDocumentFragment();
  const c = ui.check;
  const title = CHECK_TITLE[c.offer.kind];
  if (c.done) {
    const tiles = [['check', `${c.answers.filter(Boolean).length}/${c.answers.length}`, 'Known', 'b']];
    if (c.est) tiles.push(['book', c.est, 'Words by ear, about', 'c']);
    f.appendChild(party(`${title} done`, c.answers.length > 0, tiles, false));
    const sticky = failBanner();
    if (sticky) f.appendChild(sticky);
    f.appendChild(btn('Home', 'primary big', goHome));
    return f;
  }
  const x = c.offer.list[c.answers.length];
  f.appendChild(el('div', 'muted', `${title} \u00b7 ${c.answers.length + 1} of ${c.offer.list.length}`));
  f.appendChild(ask(x.sentence ? 'What does this sentence mean?' : 'What does this word mean?'));
  f.appendChild(playButton(() => playClip(x.clip)));
  if (!c.revealed) {
    f.appendChild(btn('Show answer', 'primary big', () => { c.revealed = true; render(); }));
  } else {
    if (x.sentence) f.appendChild(sentenceView(x.sentence));
    f.appendChild(wordDetails(x.item));
    const row = el('div', 'row');
    row.appendChild(btn('Knew it', 'primary big', () => onCheckRate(true)));
    row.appendChild(btn('Didn\u2019t know', 'big', () => onCheckRate(false)));
    f.appendChild(row);
  }
  f.appendChild(btn('Stop', 'ghost', finishCheck));
  return f;
}

// ---- pasted summaries (S8) ----
const pasteUnsaved = () => !!(ui.paste && ui.paste.text.trim());

async function openPaste() {
  try {
    if (!pasteUnsaved()) // a tab switch keeps a paste that is not saved yet
    ui.paste = { stage: 'edit', text: '', hits: [], saved: null, top: topMistakes(await store.eventsByType('intake'), now()) };
  } catch (e) {
    fail(e);
    return;
  }
  ui.view = 'paste';
  ui.err = null;
  render();
}

function onPasteSave() {
  const p = ui.paste;
  if (!p.text.trim()) return;
  p.hits = privacyHits(p.text, lexiconOf(ui.s6 ? ui.s6.items : [])); // design 12.2.1: the warning comes before anything is stored
  if (p.hits.length) {
    p.stage = 'warn';
    render();
  } else storePaste(false);
}

async function storePaste(savedAnyway, again = false) {
  const p = ui.paste;
  if (p.stage === 'saving') return;
  p.stage = 'saving';
  render();
  try {
    p.dup = again ? null : await findDuplicate(store, p.text);
    if (p.dup) {
      p.anyway = savedAnyway;
      p.stage = 'dup';
    } else {
      p.saved = await savePaste(store, { text: p.text, device, savedAnyway, now });
      p.text = '';
      p.top = topMistakes(await store.eventsByType('intake'), now());
      p.stage = 'saved';
      syncSoon({ pull: false });
    }
  } catch (e) {
    ui.err = 'Paste was NOT saved: ' + String((e && e.message) || e);
    p.stage = 'edit';
  }
  render();
}

function textList(title, lines) {
  const box = el('div', 'word');
  box.appendChild(el('h2', null, title));
  for (const t of lines) box.appendChild(el('p', null, t));
  return box;
}

const mistakeText = (m) => `${m.wrong ? m.wrong + ' \u2192 ' : ''}${m.right}`;

function viewPaste() {
  const f = document.createDocumentFragment();
  const p = ui.paste;
  f.appendChild(el('h1', null, 'Paste'));
  if (p.stage === 'edit') {
    const area = el('textarea');
    area.rows = 12;
    area.value = p.text;
    area.placeholder = 'Paste the tutor summary';
    area.addEventListener('input', () => { p.text = area.value; });
    f.appendChild(area);
    f.appendChild(btn('Save', 'primary big', onPasteSave));
  } else if (p.stage === 'warn') {
    f.appendChild(el('div', 'note', 'This text may hold names, numbers or work or health words.'));
    f.appendChild(textList('Found', p.hits.map((h) => `${h.kind}: ${h.text}`)));
    const row = el('div', 'row');
    row.appendChild(btn('Edit', 'primary big', () => { p.stage = 'edit'; render(); }));
    row.appendChild(btn('Save anyway', 'big', () => storePaste(true)));
    f.appendChild(row);
  } else if (p.stage === 'saving') {
    f.appendChild(el('p', 'muted', 'Saving...'));
  } else if (p.stage === 'dup') {
    f.appendChild(el('div', 'note', `Already pasted on ${p.dup.day}`));
    const row = el('div', 'row');
    row.appendChild(btn('Edit', 'primary big', () => { p.stage = 'edit'; render(); }));
    row.appendChild(btn('Save anyway', 'big', () => storePaste(p.anyway, true)));
    f.appendChild(row);
  } else {
    const s = p.saved;
    const parsed = s.event.payload.parsed;
    f.appendChild(el('div', 'note', 'Saved.'));
    if (s.ready.length) f.appendChild(textList('First in your next session', s.ready.map((w) => w.hanzi)));
    if (s.studying.length) f.appendChild(textList('Already studying', s.studying));
    if (s.waiting.length) f.appendChild(textList('Waiting for audio', s.waiting));
    const lists = correctionLists(parsed.mistakes);
    if (lists.cards.length) f.appendChild(textList('Correction cards after the next laptop pass', lists.cards));
    if (lists.none.length) f.appendChild(textList('Other mistakes noted', lists.none));
    if (!parsed.block) {
      f.appendChild(el('p', 'muted', 'No ###SRS block: mistakes are read on the laptop.'));
      if (s.quick.length) f.appendChild(textList('Words found', s.quick.map((w) => `${w.hanzi} ${w.pinyin} ${w.gloss}`)));
    }
    if (parsed.errors.length) f.appendChild(textList('Lines not read', parsed.errors));
  }
  if (p.top.length) f.appendChild(textList('For Gemini today', p.top.map(mistakeText)));
  return f;
}

async function openPastes() {
  try {
    ui.pastes = { list: await listPastes(store), open: null, confirm: false, tombstone: false, busy: false };
  } catch (e) {
    fail(e);
    return;
  }
  ui.view = 'pastes';
  ui.err = null;
  render();
}

async function onPurge() {
  const s = ui.pastes;
  if (s.busy) return;
  s.busy = true;
  try {
    const { clips } = await purgePaste(store, s.open.id, { tombstone: s.tombstone, device, now });
    if (audio) audio.drop(clips);
    syncSoon({ pull: false });
    await openPastes();
  } catch (e) {
    s.busy = false;
    fail(e);
  }
}

function viewPastes() {
  const f = document.createDocumentFragment();
  const s = ui.pastes;
  const stack = el('div', 'stack');
  const show = (open, confirming) => () => { s.open = open; s.confirm = confirming; s.tombstone = false; render(); };
  f.appendChild(el('h1', null, 'Pasted texts'));
  if (!s.open) {
    if (!s.list.length) f.appendChild(el('p', 'muted', 'Nothing pasted.'));
    for (const x of s.list) stack.appendChild(btn(`${x.day} \u00b7 ${x.first}`, 'big', show(x, false)));
    stack.appendChild(btn('Back', 'big', openSettings));
  } else if (!s.confirm) {
    f.appendChild(el('div', 'muted', s.open.day));
    f.appendChild(el('div', 'word pasted', s.open.text));
    stack.appendChild(btn('Purge', 'danger', show(s.open, true)));
    stack.appendChild(btn('Back', 'big', show(null, false)));
  } else {
    f.appendChild(el('div', 'word pasted', s.open.first));
    f.appendChild(el('p', null, 'Purge removes this text from the phone now, and from the laptop and its backups at the '
      + 'next laptop pass. GitHub history keeps the encrypted file until you run purge_now.cmd on the laptop. '
      + 'This cannot be undone. ' + PURGE_NOTE));
    const box = el('input');
    box.type = 'checkbox';
    box.checked = s.tombstone;
    box.addEventListener('change', () => { s.tombstone = box.checked; });
    f.appendChild(field('Also remove cards made from it', box));
    stack.appendChild(btn('Purge this text', 'danger', onPurge));
    stack.appendChild(btn('Cancel', 'big', show(s.open, false)));
  }
  f.appendChild(stack);
  return f;
}

// ---- stats (S9: weak tags) ----
async function openStats() {
  try {
    ui.stats = await store.allTagStats();
    const byItem = new Map();
    for (const c of await store.allCards()) {
      if (!byItem.has(c.item_id)) byItem.set(c.item_id, []);
      byItem.get(c.item_id).push(c);
    }
    ui.mature = [...byItem.values()].filter(mature).length;
    const [items, cards, reviews, events, head, health, weekly] = await Promise.all([
      store.allItems(), store.allCards(), store.allReviews(), store.allEvents(), store.getMeta('coach'),
      store.getMeta('coach_health'), store.getMeta('weekly'),
    ]);
    const coach = head || health ? { ...head, ...health } : null;
    ui.dash = computeDashboard({ now: now(), settings, items, cards, reviews, events, coach });
    ui.grid = toneGrid(events, now());
    ui.goal = goal({ now: now(), items, cards, events });
    ui.weekly = weekly;
  } catch (e) {
    fail(e);
    return;
  }
  ui.view = 'stats';
  ui.err = null;
  render();
}

const pct = (x) => (x.rate === null ? '\u2013' : `${Math.round(x.rate * 100)}% (${x.n})`);

function panel(title, ...children) {
  const box = el('div', 'word');
  box.appendChild(el('h2', null, title));
  for (const c of children) box.appendChild(c);
  return box;
}

// label, a bar (a <progress>: CSP allows no inline style) and the number
function barLine(label, value, max, text) {
  const line = el('div', 'barline');
  line.appendChild(el('span', null, label));
  const bar = el('progress');
  bar.max = max > 0 ? max : 1;
  bar.value = value || 0;
  line.appendChild(bar);
  line.appendChild(el('span', 'muted', text));
  return line;
}

function textLine(label, text) {
  const line = el('div', 'field');
  line.appendChild(el('span', null, label));
  line.appendChild(el('span', 'muted', text));
  return line;
}

const shortDay = (d) => d.slice(5);

function goalPanel(g) {
  const bar = progressBar(g.words, g.target);
  bar.setAttribute('aria-label', 'Words in practice');
  return panel(`B1 by ${shortDay(g.date)}`, bar,
    textLine('Words in practice', `${g.words} of ${g.target}`),
    textLine('Days left', String(g.daysLeft)),
    ...(g.pace === null ? [] : [textLine('New words a day', g.pace.toFixed(1)), textLine(`By ${shortDay(g.date)} at this pace`, String(g.projected))]),
    textLine('Level check', g.level ? `about ${g.level.est} words by ear (${shortDay(g.level.day)})` : 'not done yet'));
}

function tunePanel(p, gone) {
  return panel(`Tune-up (week of ${shortDay(p.week)})`, ...(p.changes.length
    ? p.changes.map((c) => el('p', 'pasted', tuneText(c) + (gone.has(c.id) ? ' (undone)' : ''))) : [el('p', 'muted', 'No change needed.')]),
  ...p.advice.map((t) => el('p', 'pasted', t)));
}

function dashboardPanels(d) {
  const out = [];
  const plan = planLines(ui.weekly);
  out.push(panel('Weekly plan', ...(plan.length ? plan : ['no plan yet']).map((t) => el('p', 'pasted', t))));
  out.push(panel('Remembered (7 d / 28 d)', ...Object.entries(d.retention)
    .map(([type, w]) => textLine(CARD_NAME[type] || type, `${pct(w.d7)} / ${pct(w.d28)}`))));
  const top = Math.max(d.budget_min, ...d.minutes.map((m) => m.minutes));
  out.push(panel(`Minutes a day (budget ${d.budget_min})`,
    ...d.minutes.map((m) => barLine(shortDay(m.day), m.minutes, top,
      `${Math.round(m.minutes)}${m.minutes > d.budget_min ? ' over' : ''}${m.carried ? ` \u00b7 ${m.carried} late` : ''}`)),
    textLine('Days with late reviews', String(d.backlog_days)),
    textLine('Overdue now', String(d.overdue_now))));
  out.push(panel('Words', textLine(`Listening stability 21 d or more`, String(d.words_s21))));
  out.push(panel(`Leeches (${d.leeches.length})`, ...d.leeches
    .map((x) => textLine(`${x.hanzi || x.item_id} ${x.card_id.split('#')[1]}`, x.v2 === 'none' ? 'waiting for rebuild' : `@v2 ${x.v2}`))));
  const worst = Math.max(5, ...d.weak_trend.map((x) => x.weak || 0));
  out.push(panel('Weak tags per day', ...d.weak_trend.filter((x) => x.weak !== null)
    .map((x) => barLine(shortDay(x.day), x.weak, worst, String(x.weak)))));
  out.push(panel('Tone pairs by voice (28 d)', ...(d.tone_pairs.length
    ? d.tone_pairs.map((r) => barLine(`${r.pair} ${r.voice.replace(/^zh-CN-|^real-|Neural$/g, '').replace('nW', 'n W').replace('eT', 'e T')}`, r.pass, r.n, pct(r)))
    : [el('p', 'muted', 'No tone trials yet.')])));
  out.push(panel('L4 pass rate (28 d)', textLine('L4', pct(d.l4))));
  const c = d.coach;
  const or = (v) => (v === null || v === undefined ? 'no data' : String(v));
  out.push(panel('Coach', ...(c ? [
    textLine('Last run', c.last_run ? agoText(c.last_run) : 'no data'),
    textLine('State', c.paused ? `paused: ${c.paused}` : c.ok === false ? 'failed' : c.ok ? 'ok' : 'no data'),
    textLine('Runway days', or(c.runway_days)),
    textLine('Rejecting a lot', c.rejecting ? 'yes' : 'no'),
    textLine('Rejection rate (7 d)', c.rejection_rate === null ? 'no data' : `${Math.round(c.rejection_rate * 100)}%`),
    textLine('Calls (7 d)', or(c.calls)),
    textLine('Cost (USD, 7 d)', or(c.cost_usd)),
    textLine('Flags seen by laptop (7 d)', or(c.flags)),
    textLine('Route', or(c.route)),
  ] : [el('p', 'muted', 'no data')]), textLine('Sentences flagged (28 d)', String(d.flags_28d))));
  const results = (title, rows, label) => panel(title, ...(rows.length
    ? rows.slice(-8).reverse().map((r) => textLine(label(r), `${r.known} of ${r.n}`))
    : [el('p', 'muted', 'No results yet.')]));
  out.push(results('Sunday probe', d.probes, (r) => `${r.day} \u00b7 HSK ${r.band}`));
  out.push(results('Transfer check', d.transfers, (r) => r.day));
  out.push(panel('HSK mocks', ...(d.hsk_mocks.length
    ? d.hsk_mocks.slice().reverse().map((m) => textLine(`${m.date} \u00b7 HSK ${m.level}`,
      `L ${m.listening} \u00b7 R ${m.reading} \u00b7 total ${m.total}`))
    : [el('p', 'muted', 'None logged (Settings).')])));
  return out;
}

function viewStats() {
  const f = document.createDocumentFragment();
  f.appendChild(el('h1', null, 'Stats'));
  if (ui.goal) f.appendChild(goalPanel(ui.goal));
  if (ui.tune) f.appendChild(tunePanel(ui.tune.ev.payload, ui.tune.undone));
  if (ui.grid) f.appendChild(panel('Tone pairs (28 d)', toneGridBox(ui.grid)));
  if (ui.dash) for (const p of dashboardPanels(ui.dash)) f.appendChild(p);
  const list = ui.stats || [];
  f.appendChild(el('div', 'muted', `mature: ${ui.mature || 0}`));
  if (!list.length) f.appendChild(el('p', 'muted', 'No tag evidence yet.'));
  for (const [title, status] of [['Weak', 'weak'], ['Emerging', 'emerging'], ['OK', null]]) {
    const rows = list.filter((r) => r.status === status).sort((a, b) => b.score - a.score);
    if (!rows.length) continue;
    const box = el('div', 'word');
    box.appendChild(el('h2', null, title));
    for (const r of rows) {
      const line = el('div', 'field');
      line.appendChild(el('span', null, r.tag));
      line.appendChild(el('span', 'muted', `${r.score.toFixed(2)} (n ${r.n_raw})`));
      box.appendChild(line);
    }
    f.appendChild(box);
  }
  return f;
}

// ---- views ----
function header() {
  const f = el('div', 'badges');
  if (ui.seed === 'dev') f.appendChild(el('span', 'badge', 'DEV DATA'));
  if (clock.label) f.appendChild(el('span', 'badge', 'CLOCK ' + clock.label + ' \u00b7 ' + dayKey(now())));
  return f;
}

function medal(name, cls) {
  const m = el('span', 'medal' + cls);
  m.appendChild(icon(name));
  return m;
}

// the bar at the bottom of every screen that is not a card
const TAB_OF = { home: 'home', stats: 'stats', paste: 'paste', settings: 'settings', pastes: 'settings' };
function tabBar() {
  const nav = el('nav', 'tabs');
  for (const [key, label, open] of [['home', 'Home', goHome], ['stats', 'Stats', openStats], ['paste', 'Paste', openPaste], ['settings', 'Settings', openSettings]]) {
    const on = TAB_OF[ui.view] === key;
    const b = withIcon(btn(label, on ? 'on' : '', on && ui.view === key ? null : open), key);
    if (on) b.setAttribute('aria-current', 'page');
    nav.appendChild(b);
  }
  return nav;
}

function paceCard(p) {
  const units = (n) => `${n} unit${n === 1 ? '' : 's'}`;
  const date = (d) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const box = el('div', 'rowcard');
  box.appendChild(medal('book', ' s'));
  const txt = el('div', 'txt');
  txt.appendChild(el('div', null, p.finished ? 'Duolingo: B1 score reached'
    : p.doneToday ? 'Duolingo: done for today' : `Duolingo: ${units(p.today)} today`));
  const bar = progressBar(p.score, p.goal);
  bar.setAttribute('aria-label', 'Duolingo score');
  txt.appendChild(bar);
  txt.appendChild(el('div', 'muted small', `Score ${p.score} of ${p.goal}`
    + (p.finished ? '' : ` \u00b7 ${units(p.left)} ${p.late ? 'left' : `by ${date(p.by)}`}`)));
  if (!p.finished) {
    txt.appendChild(el('div', 'muted small', `${p.behind > 0 ? `${units(p.behind)} behind` : p.behind < 0 ? `${units(-p.behind)} ahead` : 'On pace'}`
      + ` \u00b7 checked ${date(p.day)}`));
  }
  box.appendChild(txt);
  return box;
}

function viewHome() {
  const f = document.createDocumentFragment();
  const hero = el('div', 'hero');
  const run = ui.s6 ? streak(ui.s6.stamps, now()) : { n: 0 };
  const top = el('div', 'herotop');
  if (run.n) {
    const chip = el('div', run.today ? 'streak' : 'streak off');
    chip.appendChild(flame());
    chip.appendChild(el('span', null, `${run.n} day${run.n === 1 ? '' : 's'}`));
    top.appendChild(chip);
  }
  top.appendChild(header());
  hero.appendChild(top);
  const hi = el('div', 'bubble greet', '\u4f60\u597d!');
  hi.lang = 'zh';
  hero.appendChild(hi);
  hero.appendChild(panda('happy', 'hop'));
  f.appendChild(hero);
  const h = ui.home;
  if (h) {
    const { probable: checks, recall } = session.plan().lanes; // probable checks on offer today
    const tiles = el('div', 'stats');
    for (const [ico, n, label, cls] of [['clock', h.due, `Due \u00b7 ${Math.round(h.dueMinutes)} min`, 'c'], ['star', h.newToday, 'New', 's'],
      ['cycle', recall, 'Recall', 'b'], ['check', checks, 'Check', 'b']]) {
      if (!n && (label === 'Recall' || label === 'Check')) continue;
      tiles.appendChild(statTile(ico, n, label, cls));
    }
    f.appendChild(tiles);
  }
  const start = btn('Start', 'coral huge', onStart);
  if (!h) start.disabled = true;
  f.appendChild(start);
  const tone = btn('', 'rowcard', startTone);
  tone.appendChild(medal('tone', ''));
  tone.appendChild(el('span', 'txt', toneLabel()));
  tone.appendChild(icon('next'));
  if (!ui.s6 || !ui.s6.toneReady) tone.disabled = true;
  f.appendChild(tone);
  const drills = btn('', 'rowcard', openDrills);
  drills.appendChild(medal('tone', ''));
  drills.appendChild(el('span', 'txt', 'Sound drills'));
  drills.appendChild(icon('next'));
  if (tone.disabled) drills.disabled = true;
  f.appendChild(drills);
  const pace = ui.s6 && duoPace(ui.s6.duo, now());
  if (pace) f.appendChild(paceCard(pace));
  const duo = ui.s6 && ui.s6.duoCounts;
  if (duo) {
    const box = el('div', 'rowcard');
    box.appendChild(medal('book', ' s'));
    const txt = el('div', 'txt');
    txt.appendChild(el('div', null, 'Duolingo words'));
    const bar = progressBar(duo.practice, duo.words);
    bar.setAttribute('aria-label', 'In practice');
    txt.appendChild(bar);
    txt.appendChild(el('div', 'muted small', `${duo.words} words \u00b7 ${duo.practice} in practice \u00b7 ${duo.solid} solid`));
    if (duo.fresh) txt.appendChild(el('div', 'muted small', `${duo.fresh} new today`));
    box.appendChild(txt);
    f.appendChild(box);
  }
  if (ui.tune) tuneNote(f, ui.tune);
  if (h && h.backlog) f.appendChild(el('div', 'note', 'Backlog mode: only due cards today, no new items.'));
  const weak = ui.s6 && ui.s6.weakNote;
  if (weak) {
    f.appendChild(el('div', 'note', `You ranked ${weak.first} weakest, but the last 14 days point to ${weak.worst}: `
      + `${Math.round(weak.rate * 100)}% missed against ${Math.round(weak.firstRate * 100)}%. Change it in Settings.`));
  }
  if (ui.sync) f.appendChild(syncBlock(ui.sync, h ? h.unsynced : 0));
  for (const text of coachBanners(ui.sync && ui.sync.coach)) f.appendChild(el('div', 'note', text));
  const sticky = failBanner();
  if (sticky) f.appendChild(sticky);
  const w = session && session.current();
  if (w && w.mode === 'wait') f.appendChild(el('div', 'note', waitText(w)));
  if (ui.msg) f.appendChild(el('div', 'note', ui.msg));
  const row = el('div', 'stack');
  if (ui.s6 && !ui.s6.placed && !ui.s6.realReview) row.appendChild(btn('Placement \u00b7 10 min', 'big', openPlacement));
  for (const [kind, label] of [['level', 'Level check'], ['probe', 'Listening probe'], ['transfer', 'Transfer check']]) {
    const offer = ui.offers[kind];
    if (!offer) continue;
    const line = el('div', 'row');
    line.appendChild(btn(`${label} (${offer.list.length})`, 'big', () => startCheck(offer)));
    line.appendChild(btn('Skip', 'big skip', () => skipCheck(kind)));
    row.appendChild(line);
  }
  f.appendChild(row);
  const gemini = ui.s6 && ui.s6.gemini;
  if (gemini) {
    const box = el('div', 'word');
    box.appendChild(el('p', 'pasted', gemini));
    box.appendChild(btn('Copy', 'big', () => onCopy(gemini)));
    f.appendChild(box);
  }
  return f;
}

// ---- weekly tune-up (S18) ----
const TUNE_NAME = { new_per_day: 'New words a day', recall_per_day: 'Say-it words a day', tone_min: 'Tone minutes', budget_min: 'Card minutes' };
const tuneText = (c) => `${c.sets.map((s) => `${TUNE_NAME[s.key]} ${s.from} \u2192 ${s.to}`).join(', ')}: ${c.why}`;

function tuneNote(f, t) {
  const { changes, advice } = t.ev.payload;
  if (t.seen || t.ev.ts < now() - 7 * 86400000 || !(changes.length || advice.length)) return;
  const box = el('div', 'word');
  box.appendChild(el('h2', null, 'Weekly tune-up'));
  for (const c of changes) {
    const line = el('div', 'row tuneline');
    line.appendChild(el('span', 'txt', tuneText(c)));
    if (t.undone.has(c.id)) line.appendChild(el('span', 'muted small', 'Undone'));
    else if (c.sets.every((s) => settings[s.key] === s.to)) line.appendChild(btn('Undo', null, () => undoTune(t.ev, c)));
    box.appendChild(line);
  }
  for (const text of advice) box.appendChild(el('p', null, text));
  box.appendChild(btn('OK', 'big', () => {
    t.seen = true;
    watch(store.setMeta('tune_seen', t.ev.id));
    render();
  }));
  f.appendChild(box);
}

async function undoTune(ev, c) {
  if (ui.saving || ui.loading) return;
  ui.saving = true;
  ui.loading = true; // Start must not run on a session that is being replaced
  render();
  try {
    await saveSettings(Object.fromEntries(c.sets.map((s) => [s.key, s.from])), { by: 'undo', ref: ev.id, change: c.id });
    syncSoon({ pull: false });
  } catch (e) {
    fail(e);
  }
  ui.saving = false;
  ui.loading = false;
  render();
}

// clipboard: plain text only, inside the user's tap
function onCopy(text) {
  const done = (msg) => { ui.msg = msg; render(); };
  if (!navigator.clipboard) { done('Copy is not available here.'); return; }
  navigator.clipboard.writeText(text).then(() => done('Copied.'), () => done('Copy failed.'));
}

function agoText(ts) {
  const min = Math.max(0, Math.floor((now() - ts) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ago`;
  return `${Math.floor(min / 1440)} d ago`;
}

// messages that already start with "Sync" are shown as they are
const problemText = (e) => (e.startsWith('Sync ') ? e : 'Sync problem: ' + e);

function syncBlock(s, waiting) {
  const box = el('div');
  if (s.configured) box.appendChild(el('div', 'muted small', (s.lastSync ? 'Synced ' + agoText(s.lastSync) : 'Not synced yet') + (waiting ? ` \u00b7 ${waiting} to upload` : '')));
  if (s.paused === 'auth') box.appendChild(el('div', 'note', 'Sync paused: token expired or revoked. Reviews are safe. Paste a new token in Settings.'));
  if (s.error) box.appendChild(el('div', 'note', problemText(s.error)));
  if (s.unsyncedOld) {
    const n = el('div', 'note', `${s.unsynced} review${s.unsynced === 1 ? '' : 's'} not uploaded, some for over 24 h. `);
    n.appendChild(btn('Export all', null, onExport));
    box.appendChild(n);
  }
  if (s.laptopStale) box.appendChild(el('div', 'note', 'Laptop last seen more than 36 h ago.'));
  return box;
}

// ---- HSK mock log (S11) ----
function mockSection() {
  const box = el('div');
  box.appendChild(el('h2', null, 'Log HSK mock'));
  const input = (type, value = '') => {
    const i = el('input');
    i.type = type;
    i.value = value;
    if (type === 'number') i.min = '0';
    return i;
  };
  const level = el('select');
  for (let n = 1; n <= 6; n++) {
    const o = el('option', null, String(n));
    o.value = String(n);
    level.appendChild(o);
  }
  const f = { level, listening: input('number'), reading: input('number'), total: input('number'), date: input('date', dayKey(now())) };
  for (const [label, node] of [['Level', f.level], ['Listening', f.listening], ['Reading', f.reading],
    ['Total (blank: sum)', f.total], ['Date', f.date]]) box.appendChild(field(label, node));
  const msg = el('div', 'muted');
  box.appendChild(btn('Log mock', 'big', async () => {
    const payload = mockPayload(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value])));
    if (!payload) { msg.textContent = 'Enter level, listening, reading and date.'; return; }
    const ts = now();
    try {
      await store.appendEvent({ id: uuidv7(ts), device, ts, type: 'hsk_mock', payload });
    } catch (e) {
      fail(e);
      return;
    }
    for (const k of ['listening', 'reading', 'total']) f[k].value = '';
    msg.textContent = 'Logged.';
    syncSoon({ pull: false });
  }));
  box.appendChild(msg);
  return box;
}

// ---- sync actions ----
function setSyncMsg(text) {
  ui.syncMsg = text;
  const e = document.getElementById('syncmsg');
  if (e) e.textContent = text;
}

async function openSettings() {
  try {
    const ks = await loadKeystore(store);
    ui.saved = { repo: ks.repo, pat: !!ks.pat, key: !!ks.key }; // never the PAT itself
    ui.storage = await storageEstimate();
  } catch (e) {
    fail(e);
    return;
  }
  ui.syncMsg = '';
  ui.view = 'settings';
  ui.err = null;
  render();
}

const RESULT_TEXT = { offline: 'No connection; will retry.', auth: 'Token refused.' };
function resultText(r) {
  if (!r) return 'Sync failed.';
  if (r.status === 'unconfigured') return 'Sync is not set up.';
  if (r.error) return problemText(r.error);
  if (r.drain && r.drain.stopped === 'auth') return 'Token refused.';
  if (r.drain && r.drain.stopped === 'error') return drainErrorText(r.drain.http);
  if (r.pull && r.pull.status !== 'ok' && r.pull.status !== 'not_modified') {
    return r.pull.error ? problemText(r.pull.error) : (RESULT_TEXT[r.pull.status] || 'Nothing published by the laptop yet.');
  }
  return r.drain && r.drain.remaining ? `${r.drain.remaining} upload(s) still waiting.` : 'Synced.';
}

async function onSyncNow() {
  setSyncMsg('Syncing...');
  setSyncMsg(resultText(await syncNow()));
}

const NAME_OK = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

async function onUnlock(f) {
  const owner = f.owner.value.trim();
  const repo = f.repo.value.trim();
  const passphrase = f.pass.value;
  try {
    const old = await loadKeystore(store);
    const pat = f.pat.value.trim() || old.pat;
    if (!NAME_OK.test(owner) || !NAME_OK.test(repo) || !pat) { setSyncMsg('Enter owner, repo and token.'); return; }
    if (!passphrase && !old.key) { setSyncMsg('Enter the passphrase.'); return; }
    setSyncMsg('Checking...');
    let key;
    if (passphrase) {
      const gh = createGitHub({ owner, repo, token: pat });
      key = await unlock(passphrase, await gh.getJson('down/crypto.json'));
    }
    // another repo or another key: everything uploaded and pulled so far is forgotten and sent again
    await syncer.exclusive(() => saveTarget(store, { key, owner, repo, pat }));
    await store.setMeta('sync_paused', null);
    await store.setMeta('sync_error', null);
    if ((await store.allReviews()).length === 0) await store.setMeta('restore_pending', true); // empty phone: restore
    f.pass.value = '';
    f.pat.value = '';
    f.pat.placeholder = 'saved';
    ui.saved = { repo: { owner, repo }, pat: true, key: true };
    await onSyncNow();
  } catch (e) {
    if (e instanceof BadPassphrase) setSyncMsg('Wrong passphrase.');
    else if (e.kind === 'not_found') setSyncMsg('crypto.json not found: check owner and repo, or run srs.py init-crypto on the laptop.');
    else setSyncMsg(String((e && e.message) || e));
  }
}

async function onForget() {
  if (!confirm('Forget the token, repo and key on this phone? Reviews stay.')) return;
  try {
    await forget(store);
    for (const k of ['head_etag', 'sync_paused', 'sync_error', 'restore_pending', 'coach', 'coach_health']) await store.setMeta(k, null);
    ui.sync = await syncStatus(store, now());
    await openSettings();
    setSyncMsg('Forgotten.');
  } catch (e) {
    fail(e);
  }
}

async function onExport() {
  try {
    await Promise.allSettled([...pending]);
    const json = await exportAll(store, { now, appVer: APP_VER });
    const name = `srs-export-${new Date(now()).toISOString().replace(/[:.]/g, '-')}.json`;
    const file = new File([json], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return; // he closed the share sheet
      }
    }
    const a = el('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  } catch (e) {
    fail(e);
  }
}

function syncSection() {
  const box = el('div');
  box.appendChild(el('h2', null, 'Sync'));
  const saved = ui.saved || { repo: null, pat: false, key: false };
  const input = (type, value, placeholder) => {
    const i = el('input');
    i.type = type;
    i.value = value || '';
    if (placeholder) i.placeholder = placeholder;
    i.setAttribute('autocapitalize', 'none');
    i.setAttribute('autocorrect', 'off');
    i.setAttribute('autocomplete', 'off');
    i.spellcheck = false;
    return i;
  };
  const f = {
    owner: input('text', saved.repo && saved.repo.owner),
    repo: input('text', saved.repo && saved.repo.repo),
    pat: input('password', '', saved.pat ? 'saved' : ''),
    pass: input('password', '', saved.key ? 'unlocked' : ''),
  };
  box.appendChild(field('Repo owner', f.owner));
  box.appendChild(field('Repo name', f.repo));
  box.appendChild(field('Token', f.pat));
  box.appendChild(field('Passphrase', f.pass));
  const msg = el('div', 'muted', ui.syncMsg);
  msg.id = 'syncmsg';
  box.appendChild(msg);
  const stack = el('div', 'stack');
  stack.appendChild(btn('Unlock', 'big', () => onUnlock(f)));
  stack.appendChild(btn('Sync now', 'big', onSyncNow));
  stack.appendChild(btn('Forget', 'big', onForget));
  stack.appendChild(btn('Export all', 'big', onExport));
  box.appendChild(stack);
  const est = ui.storage;
  if (est && est.usage !== undefined) {
    const mb = (n) => (n / 1e6).toFixed(n < 1e7 ? 1 : 0);
    box.appendChild(el('div', 'muted', `Storage used: ${mb(est.usage)} MB of ${mb(est.quota || 0)} MB`));
  }
  return box;
}

function waitText(w) {
  const min = Math.max(1, Math.ceil(w.nextDueInMs / 60000));
  return `${w.count} card${w.count === 1 ? '' : 's'} back in ${min} min`;
}

// S14: the meaning Duolingo teaches, with the dictionary's small under it
function glossLine(item) {
  const dict = (item.gloss || []).slice(0, 3).join('; ');
  if (!item.duo_en) return el('div', 'gloss', dict);
  const box = el('div');
  box.appendChild(el('div', 'gloss', item.duo_en));
  if (dict && dict !== item.duo_en) box.appendChild(el('div', 'muted small', dict));
  return box;
}

// 'S2U4' -> 'Duolingo: section 2, unit 4'; a word from outside Duolingo shows its HSK level
function unitText(item) {
  const m = /^S(\d+)U(\d+)$/.exec(item.duo_unit || '');
  if (m) return `Duolingo: section ${m[1]}, unit ${m[2]}`;
  return item.hsk_new ? `HSK ${item.hsk_new}` : '';
}

const TRACE = 'Trace the line with your hand as you say it';

// S15: the pinyin with each syllable's pitch line over it; the lines follow the spoken tones
function shapedPinyin(item) {
  const lines = contours(spokenSyl(item).map((x) => x.t));
  return pinyinView(item, (i) => shapeSvg(lines[i], spokenSyl(item)[i].t, i));
}

function wordDetails(item, { shapes = false } = {}) {
  const box = el('div', 'word');
  box.appendChild(el('p', 'hanzi', item.hanzi));
  box.appendChild(shapes ? shapedPinyin(item) : pinyinView(item));
  box.appendChild(glossLine(item));
  // design 8.1: `same` gets no character drilling; `variant` shows the Japanese form small; `new` is flagged
  if (item.kanji_class === 'variant' && item.ja_form) box.appendChild(el('div', 'muted small', 'Japanese: ' + item.ja_form));
  const meta = el('div', 'meta');
  if (item.kanji_class === 'new') meta.appendChild(el('span', 'chip warn', ['new character', (item.kanji_new || []).join(' ')].join(': ').replace(/: $/, '')));
  for (const n of item.note_readings || []) meta.appendChild(el('span', 'chip', 'also: ' + n.marks + (n.gloss ? ' ' + n.gloss : '')));
  if (meta.childNodes.length) box.appendChild(meta);
  if (unitText(item)) box.appendChild(el('div', 'muted small', unitText(item)));
  if ((item.measure_words || []).length) box.appendChild(el('div', 'muted', 'MW: ' + item.measure_words.map((m) => (m && typeof m === 'object') ? (m.hanzi || m.mw || m.s || JSON.stringify(m)) : m).join(' ')));
  return box;
}

// ---- S15: his own memory hook, on the answer side only ----
// ui.hook = {item_id, text, edit}: what he is typing for the card on screen
const missedNow = (cur) => cur.commit === 'none' || cur.correct === false;
const hookAsked = (cur) => asksHook({ hook: ui.hooks.get(cur.item.id), misses: ui.misses.get(cur.item.id), missedNow: missedNow(cur) });

function writeHook(itemId, text) {
  const ts = now();
  const clean = cleanHook(text);
  ui.hooks.set(itemId, { text: clean, ts });
  ui.misses.delete(itemId); // the count starts again after every answer to the question
  watch(store.appendEvent({ id: uuidv7(ts, Math.random), device, ts, type: 'hook', payload: { item_id: itemId, text: clean } }));
}

// a grade closes the box: typed text is saved, and a question left empty counts as "not now". True = an event was written
// (or had been, on this card), so this card's own Again is already behind the newest hook event.
function settleHook(itemId) {
  const h = ui.hook;
  ui.hook = null;
  if (!h || h.item_id !== itemId) return false;
  const old = (ui.hooks.get(itemId) || {}).text || '';
  const text = cleanHook(h.text);
  if (h.open && (h.asked || text !== old)) { writeHook(itemId, text); return true; } // an erased hook is a deleted one
  return !!h.saved;
}

function hookBox(cur) {
  const item = cur.item;
  const saved = (ui.hooks.get(item.id) || {}).text || '';
  if (!ui.hook || ui.hook.item_id !== item.id) {
    const asked = hookAsked(cur);
    ui.hook = { item_id: item.id, text: saved, open: asked, asked, saved: false };
  }
  const h = ui.hook;
  const box = el('div', h.open ? 'note hook' : 'hook');
  if (!h.open) {
    if (saved) box.appendChild(el('div', 'hook-text', 'Hook: ' + saved));
    box.appendChild(btn(saved ? 'Edit hook' : 'Add a hook', 'ghost small', () => {
      h.open = true;
      h.text = saved;
      render();
      root.querySelector('.hook input').focus(); // inside the tap, or iOS keeps the keyboard shut
    }));
    return box;
  }
  box.appendChild(el('div', null, h.asked ? 'Missed twice. What does it remind you of?' : 'What does it remind you of?'));
  const input = el('input', 'typed');
  input.type = 'text';
  input.value = h.text;
  input.maxLength = HOOK_MAX;
  input.placeholder = 'a person, place or moment';
  input.setAttribute('aria-label', 'Memory hook');
  input.addEventListener('input', () => { h.text = input.value; });
  const save = () => {
    writeHook(item.id, h.text);
    Object.assign(h, { open: false, asked: false, saved: true });
    render();
    lockUntil = performance.now() + LOCK_MS; // the grades just moved up to where this button was
  };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.isComposing) save(); });
  box.appendChild(input);
  box.appendChild(btn('Save hook', null, save));
  return box;
}

// S9: the contrast banner of a false friend, on first exposure only (session decides: cur.ffBanner)
function ffBanner(cur) {
  const x = cur.item.false_friend;
  const box = el('div', 'ff');
  const senses = [x.ja_sense && `Japanese: ${x.ja_sense}`, x.zh_sense && `Chinese: ${x.zh_sense}`].filter(Boolean).join(' / ');
  box.appendChild(el('div', null, 'False friend: ' + (x.note || senses)));
  box.appendChild(btn('Not a false friend', null, onFfReject));
  return box;
}

function onFfReject() {
  try { watch(session.ffReject().write); } catch (e) { fail(e); return; }
  render();
}

function onJaUnknown() {
  if (session.current().jaMarked) return;
  try { watch(session.jaUnknown().write); } catch (e) { fail(e); return; }
  render();
}

const youSaid = (s) => (s && s.wrong_text ? el('div', 'muted', 'You said: ' + s.wrong_text) : null);

// Replay = what played on arrival; Slow and Other voice follow the sentence when there is one.
function aidRow(cur) {
  const c = cur.sclips;
  const row = el('div', 'row aids');
  const aid = (label, kind, id) => {
    const b = act(label, () => onAid(kind, id));
    if (!id) b.disabled = true;
    row.appendChild(b);
  };
  if (cur.sentence && !isCorrection(cur.item)) aid('Word', 'word', c.word);
  aid('Slow', 'slow', c.slow);
  aid('Other voice', 'other', c.other);
  return row;
}

// the round button in the middle of every listening screen
function playButton(onTap, clip = true, cls = '') {
  const box = el('div', `stage ${cls}`.trim());
  const b = withIcon(btn('Replay', 'play', onTap), 'play');
  if (!clip) b.disabled = true;
  box.appendChild(b);
  if (!cls) box.appendChild(waves());
  return box;
}

// top of a card: leave, and how far today's cards are
function cardBar() {
  const bar = el('div', 'topbar');
  const x = withIcon(btn('', 'ghost close', goHome), 'close');
  x.setAttribute('aria-label', 'Home');
  bar.appendChild(x);
  const { lanes } = session.plan();
  const left = (lanes.due || 0) + (lanes.new_floor || 0) + (lanes.new_more || 0) + (lanes.recall || 0) + (lanes.probable || 0);
  const done = session.summary().reviews;
  bar.appendChild(progressBar(done, done + left));
  return bar;
}

function pandaAsks(text) {
  const box = el('div', 'asks');
  const q = ask(text);
  q.className += ' bubble';
  box.appendChild(q);
  box.appendChild(panda('thinking', 'hop'));
  return box;
}

// the English he answers from; small once the answer is out
function promptBox(text) {
  const box = el('div', `word prompt${ui.revealed ? ' short' : ''}${text.length > 26 ? ' long' : ''}`);
  box.appendChild(el('p', 'gloss', text));
  return box;
}

// every card opens with the question he is answering
const ask = (text) => el('h2', 'ask', text);

// an SVG-free bar: a <progress>, as the CSP allows no inline style
function progressBar(value, max) {
  const p = el('progress', 'way');
  p.max = Math.max(1, max);
  p.value = Math.max(0, Math.min(p.max, value));
  p.setAttribute('aria-label', 'Progress');
  return p;
}

// the panel that slides up from the bottom; correct = true / false / null (nothing was marked)
function resultSheet(correct) {
  const box = el('div', 'sheet' + (correct === true ? ' ok' : correct === false ? ' miss' : ''));
  if (correct !== true && correct !== false) return box;
  const head = el('div', 'sheethead');
  head.appendChild(el('h2', null, correct ? 'Right!' : 'Not quite'));
  head.appendChild(panda(correct ? 'happy' : 'oops'));
  box.appendChild(head);
  return box;
}

// a small labelled button with its picture above the words
const ACT = { Replay: 'replay', Word: 'word', Sentence: 'play', Slow: 'slow', 'Other voice': 'voice', Flag: 'flag' };
const act = (label, fn) => withIcon(btn(label, 'act', fn), ACT[label]);

// end of a session or tone block: stats = [[icon, number, label, colour class]]
function party(title, celebrate, stats, counts = celebrate) { // counts: today is a study day now
  const box = el('div', 'party');
  if (celebrate) box.appendChild(confetti());
  box.appendChild(panda(celebrate ? 'celebrate' : 'thinking', 'hop'));
  box.appendChild(el('h1', null, title));
  const row = el('div', 'results');
  for (const s of stats) row.appendChild(statTile(...s));
  box.appendChild(row);
  const run = ui.s6 && streak(counts ? [...ui.s6.stamps, now()] : ui.s6.stamps, now());
  if (run && run.n) {
    const days = el('div', 'days');
    const line = el('p');
    line.appendChild(flame());
    line.appendChild(el('span', null, `${run.n} day streak`));
    days.appendChild(line);
    const list = el('ol');
    for (const d of run.week) {
      const li = el('li', d.today ? 'now' : '', d.label);
      const dot = el('i', d.on ? 'on' : '');
      if (d.on) dot.appendChild(icon('check'));
      li.appendChild(dot);
      list.appendChild(li);
    }
    days.appendChild(list);
    box.appendChild(days);
  }
  return box;
}

function statTile(ico, n, label, cls) {
  const box = el('div', 'stat ' + cls);
  box.appendChild(icon(ico));
  box.appendChild(el('b', null, String(n)));
  box.appendChild(el('span', null, label));
  return box;
}

// what the four buttons judge; L2 and L3 were marked already
const judged = (cur) => {
  if (cur.mode === 'L2' || cur.mode === 'L3') return null;
  if (cur.mode === 'W' || cur.mode === 'L4') return 'Did you say it right?';
  return isCorrection(cur.item) ? 'Did you understand it?' : `Did you know ${cur.item.hanzi}?`;
};

function gradeRow(cur) {
  const f = document.createDocumentFragment();
  f.appendChild(rebuildNotes(cur.item));
  const marked = cur.mode === 'L2' || cur.mode === 'L3';
  const box = resultSheet(marked ? cur.correct : null);
  if (judged(cur)) box.appendChild(ask(judged(cur)));
  const prev = cur.previews; // the labels computed at commit time, the very same numbers grade() applies (A1)
  const grades = el('div', 'grades');
  [[1, 'Missed'], [2, 'Barely'], [3, 'Knew it'], [4, 'Easy']].forEach(([r, name]) => {
    const b = el('button', `grade g${r}` + (ui.pre === r ? ' pre' : ''));
    b.type = 'button';
    b.appendChild(el('span', null, name));
    b.appendChild(el('span', 'lbl', prev && prev[r] ? prev[r].label : ''));
    b.addEventListener('click', tap(() => onGrade(r)));
    grades.appendChild(b);
  });
  box.appendChild(grades);
  f.appendChild(box);
  return f;
}

// a rebuilt leech on reveal (item.hint_en + item.rebuild, from the laptop): hint, contrast sentence, pair, Japanese note
function rebuildNotes(item) {
  const f = document.createDocumentFragment();
  if (item.hint_en) f.appendChild(el('div', 'muted', 'Hint: ' + item.hint_en));
  const r = item.rebuild || {};
  if (r.contrast) {
    f.appendChild(el('div', 'muted', 'Contrast'));
    f.appendChild(sentenceView(r.contrast));
  }
  if (r.pair) f.appendChild(el('div', 'muted', `Compare: ${r.pair.hanzi} ${r.pair.py}`));
  if (r.ja_note) f.appendChild(el('div', 'muted', r.ja_note));
  return f;
}

// ---- ladder screens (design 7.5, S10) ----
const clipUrl = (id) => (id ? audio.url(id) : null);
const playClips = (ids) => player.playSequence(ids.map(clipUrl));

function aidButton(label, kind, id) {
  const b = act(label, () => onAid(kind, id));
  if (!id) b.disabled = true;
  return b;
}

// commit / answer are synchronous, so the clip still starts inside the tap
function revealWith(fn, clips) {
  let r;
  try { r = fn(); } catch (e) { fail(e); return; }
  ui.pre = r.prehighlight;
  ui.revealed = true;
  render();
  playClips(clips(session.current()));
}

const onL2Pick = (i) => revealWith(() => session.answer(i), (c) => [c.sclips.word, c.sentence && c.sentence.clip]);
const onL3Answer = (x) => {
  if (typeof x === 'string' && !x.trim()) return;
  revealWith(() => session.answer(x), (c) => [c.sentence && c.sentence.clip]);
};
const onL3GiveUp = () => revealWith(() => session.commit('none'), (c) => [c.sentence && c.sentence.clip]);

function onShowEnglish() {
  try { session.aid('english'); } catch (e) { fail(e); return; }
  render();
}


function viewL2(cur) {
  const f = document.createDocumentFragment();
  const item = cur.item;
  const question = 'How do you say it? Say it, then pick';
  f.appendChild(ui.revealed ? ask(question) : pandaAsks(question));
  const said = promptBox(item.duo_en || (item.gloss || []).slice(0, 3).join('; '));
  if (cur.sentence && cur.sentence.en) said.appendChild(el('div', 'muted', cur.sentence.en));
  if (!ui.revealed) f.appendChild(said); // the answer card repeats it
  const box = el('div', 'options two' + (cur.options.options.every((o) => o.syl.length === 1) ? ' one' : ''));
  cur.options.options.forEach((o, i) => {
    let cls = 'big opt';
    if (ui.revealed && i === cur.options.answer) cls += ' right';
    else if (ui.revealed && i === cur.picked) cls += ' wrong';
    const b = el('button', cls);
    b.type = 'button';
    b.appendChild(pinyinSpans(o.syl));
    if (!ui.revealed) b.addEventListener('click', tap(() => onL2Pick(i)));
    box.appendChild(b);
  });
  f.appendChild(box);
  if (!ui.revealed) {
    f.appendChild(btn('No idea', 'big foot', () => revealWith(() => session.commit('none'), (c) => [c.sclips.word])));
    return f;
  }
  f.appendChild(wordDetails(item, { shapes: true }));
  f.appendChild(hookBox(cur));
  if (cur.sentence) f.appendChild(sentenceView(cur.sentence));
  const rp = el('div', 'row aids');
  rp.appendChild(act('Replay', () => { playClip(cur.sclips.word); redraw(root); }));
  if (cur.sentence) rp.appendChild(act('Sentence', () => playClip(cur.sentence.clip)));
  f.appendChild(rp);
  f.appendChild(gradeRow(cur));
  return f;
}

function typedBox() {
  const box = el('div', 'stack');
  const input = el('input', 'typed');
  input.type = 'text';
  input.value = ui.typed;
  input.placeholder = 'pinyin with tone numbers: da3suan4';
  input.setAttribute('autocapitalize', 'none');
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('autocomplete', 'off');
  input.spellcheck = false;
  input.addEventListener('input', () => { ui.typed = input.value; });
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') onL3Answer(input.value); });
  box.appendChild(input);
  box.appendChild(btn('Check', 'primary big', () => onL3Answer(input.value)));
  return box;
}

function viewL3(cur) {
  const f = document.createDocumentFragment();
  const c = cur.cloze;
  const item = cur.item;
  f.appendChild(ask(c.typed ? 'Which word is missing? Type it' : 'Which word is missing?'));
  if (!ui.revealed) {
    if (!c.masked) f.appendChild(el('p', 'hanzi cloze', c.hidden));
    f.appendChild(playButton(() => onAid('replay', cur.sclips.arrival), cur.sclips.arrival, 'mini'));
    if (cur.aids.english) f.appendChild(el('div', 'gloss', (cur.sentence && cur.sentence.en) || ''));
    const row = el('div', 'row aids');
    row.appendChild(aidButton('Slow', 'slow', cur.sclips.slow));
    row.appendChild(aidButton('Other voice', 'other', cur.sclips.other));
    f.appendChild(row);
    if (!cur.aids.english) f.appendChild(btn('Show English', null, onShowEnglish));
    if (c.typed) f.appendChild(typedBox());
    else {
      const box = el('div', 'options two');
      c.options.forEach((o, i) => box.appendChild(btn(o.py, 'big opt', () => onL3Answer(i))));
      f.appendChild(box);
    }
    f.appendChild(btn('No idea', 'big foot', onL3GiveUp));
    return f;
  }
  f.appendChild(el('div', 'gloss', `${c.target}  ${c.syl.map((x) => x.s).join(' ')}`));
  if (cur.sentence) f.appendChild(sentenceView(cur.sentence));
  const said = youSaid(cur.sentence);
  if (said) f.appendChild(said);
  if (item.kind === 'word') {
    f.appendChild(wordDetails(item));
    f.appendChild(hookBox(cur));
  }
  const rp = el('div', 'row aids');
  if (cur.sentence) {
    rp.appendChild(act('Replay', () => playClip(cur.sentence.clip)));
    rp.appendChild(act('Flag', onFlag));
  } else rp.appendChild(el('span', 'muted', 'Sentence flagged.'));
  f.appendChild(rp);
  f.appendChild(gradeRow(cur));
  return f;
}

function viewL4(cur) {
  const f = document.createDocumentFragment();
  const item = cur.item;
  const p = cur.production;
  const question = 'Answer out loud, using this word';
  f.appendChild(ui.revealed ? ask(question) : pandaAsks(question));
  const said = promptBox(p.prompt);
  said.prepend(el('p', 'hanzi', item.hanzi));
  f.appendChild(said);
  const clips = p.models.map((m) => m.clip);
  if (!ui.revealed) {
    f.appendChild(btn('Show examples', 'primary big foot', () => revealWith(() => session.commit('show'), () => clips)));
    return f;
  }
  for (const m of p.models) {
    const box = el('div', 'rowcard');
    box.appendChild(el('p', 'gloss txt', m.zh));
    if (m.clip) box.appendChild(withIcon(btn('Play', 'act', () => playClip(m.clip)), 'play'));
    f.appendChild(box);
  }
  f.appendChild(shapedPinyin(item));
  f.appendChild(hookBox(cur));
  f.appendChild(gradeRow(cur));
  return f;
}

function viewR(cur) {
  const f = document.createDocumentFragment();
  const item = cur.item;
  const question = 'What does it mean, and how do you say it?';
  f.appendChild(ui.revealed ? ask(question) : pandaAsks(question));
  if (!ui.revealed) {
    const box = el('div', 'word prompt');
    box.appendChild(el('p', 'hanzi', item.hanzi));
    f.appendChild(box);
    f.appendChild(btn('Show', 'primary big foot', () => revealWith(() => session.commit('show'), (c) => [c.sclips.word])));
    return f;
  }
  f.appendChild(wordDetails(item));
  f.appendChild(hookBox(cur));
  const rp = el('div', 'row aids');
  rp.appendChild(act('Replay', () => playClip(cur.sclips.word)));
  f.appendChild(rp);
  f.appendChild(gradeRow(cur));
  return f;
}

// S13: English -> say it. Nothing Chinese is on screen before Show.
function viewW(cur) {
  const f = document.createDocumentFragment();
  const { text, syllables, also } = cur.recall;
  if (ui.revealed) f.appendChild(ask('Say it out loud in Chinese'));
  else f.appendChild(pandaAsks('Say it out loud in Chinese'));
  const said = promptBox(text);
  if (!ui.revealed) {
    const blanks = el('div', 'blanks');
    for (let i = 0; i < syllables; i++) blanks.appendChild(el('i'));
    said.appendChild(blanks);
  }
  said.appendChild(el('div', 'pill', `${syllables} syllable${syllables === 1 ? '' : 's'}`));
  f.appendChild(said);
  if (!ui.revealed) {
    f.appendChild(btn('Show', 'primary big foot', () => revealWith(() => session.commit('show'), (c) => [c.sclips.word])));
    return f;
  }
  f.appendChild(wordDetails(cur.item, { shapes: true }));
  f.appendChild(hookBox(cur));
  if (also.length) {
    f.appendChild(el('div', 'note', 'Also counts: ' + also.slice(0, 4).map((i) => `${i.hanzi} ${i.pinyin_marks || ''}`.trim()).join(', ')));
  }
  const rp = el('div', 'row aids');
  rp.appendChild(act('Replay', () => { playClip(cur.sclips.word); redraw(root); }));
  rp.appendChild(act('Slow', () => { playClip((cur.item.clips || {}).v1_slow); redraw(root); }));
  f.appendChild(rp);
  f.appendChild(gradeRow(cur));
  return f;
}

const LADDER_VIEWS = { L2: viewL2, L3: viewL3, L4: viewL4, R: viewR, W: viewW };

function viewCard() {
  const f = document.createDocumentFragment();
  const cur = session.current();
  if (cur.mode === 'done' || cur.mode === 'wait') {
    ui.summary = session.summary();
    ui.view = 'done';
    return viewDone();
  }
  const item = cur.item;
  const fix = isCorrection(item); // S8: the card is its sentence; there is no word to show
  if (LADDER_VIEWS[cur.mode]) {
    return LADDER_VIEWS[cur.mode](cur);
  }
  if (cur.mode === 'L0') {
    f.appendChild(ask(fix ? 'Your correction: listen and repeat' : 'New word: listen and repeat'));
    if (!fix) {
      f.appendChild(wordDetails(item, { shapes: true }));
      f.appendChild(el('div', 'muted small mid', TRACE));
    }
    if (cur.ffBanner) f.appendChild(ffBanner(cur));
    if (cur.sentence) f.appendChild(sentenceView(cur.sentence));
    const said = youSaid(cur.sentence);
    if (said) f.appendChild(said);
    const clips = item.clips || {};
    const row = el('div', 'row aids');
    row.appendChild(act('Replay', () => { playArrival(cur); redraw(root); }));
    row.appendChild(act('Slow', () => { playClip(fix ? cur.sclips.slow : clips.v1_slow); redraw(root); }));
    f.appendChild(row);
    if (!fix && !clips.v1) f.appendChild(el('div', 'muted', 'No audio for this word.'));
    f.appendChild(btn('Next', 'primary big foot', onIntroduce));
    return f;
  }
  if (cur.lane === 'probable') f.appendChild(el('div', 'note', 'You may know this one already. Pick Easy if it was instant.'));
  if (!ui.revealed) {
    f.appendChild(ask(cur.sentence ? 'What does this sentence mean?' : 'What does this word mean?'));
    f.appendChild(playButton(() => onAid('replay', cur.sclips.arrival), cur.sclips.arrival));
    f.appendChild(aidRow(cur));
    const row = el('div', 'stack foot');
    row.appendChild(btn('I know', 'primary big', () => onCommit('got')));
    row.appendChild(btn('Not sure', 'sun big', () => onCommit('unsure')));
    row.appendChild(btn('No idea', 'big', () => onCommit('none')));
    f.appendChild(row);
    return f;
  }
  if (cur.sentence) f.appendChild(sentenceView(cur.sentence));
  const said = youSaid(cur.sentence);
  if (said) f.appendChild(said);
  if (!fix) {
    f.appendChild(wordDetails(item));
    f.appendChild(hookBox(cur));
  }
  if (cur.ffBanner) f.appendChild(ffBanner(cur));
  if (!fix) {
    const ja = btn(cur.jaMarked ? 'Noted: character not recognized' : 'Didn\u2019t recognize a character', 'ghost', onJaUnknown);
    ja.disabled = cur.jaMarked;
    f.appendChild(ja);
  }
  if (ffButton(cur)) f.appendChild(btn('Not a false friend', 'small', onFfReject)); // the banner has its own
  const rp = el('div', 'row aids');
  rp.appendChild(act('Replay', () => playClip(cur.sclips.arrival)));
  if (cur.sentence) {
    if (!fix) rp.appendChild(act('Word', () => playClip(cur.sclips.word)));
    rp.appendChild(act('Flag', onFlag));
  } else if (cur.sentenceId) {
    rp.appendChild(el('span', 'muted', 'Sentence flagged.'));
  }
  f.appendChild(rp);
  f.appendChild(gradeRow(cur));
  return f;
}

function viewDone() {
  const f = document.createDocumentFragment();
  const s = ui.summary || { reviews: 0, minutes: 0, pctPass: 0, pending: 0, failed: 0 };
  const cur = session && session.current();
  const waiting = cur && cur.mode === 'wait';
  const pct = s.pctPass <= 1 ? s.pctPass * 100 : s.pctPass;
  f.appendChild(header());
  f.appendChild(party(waiting ? 'Almost done' : 'Done!', s.reviews > 0, [
    ['cycle', s.reviews, 'Reviews', 'c'], ['clock', Math.round(s.minutes), 'Minutes', 's'], ['check', `${Math.round(pct)}%`, 'Right', 'b']]));
  const sticky = failBanner(); // C2: never says "saved" while a write has failed
  if (sticky) f.appendChild(sticky);
  else f.appendChild(el('div', 'muted small mid', `saved, ${pending.size || s.pending || 0} pending`));
  if (waiting) {
    f.appendChild(el('div', 'note', waitText(cur)));
    f.appendChild(btn('Continue', 'primary big', onContinue));
  }
  if (!waiting && ui.s6 && ui.s6.toneReady) f.appendChild(btn(toneLabel(), 'primary big', startTone)); // end-of-session offer
  f.appendChild(btn('Home', waiting ? 'big' : 'primary big', goHome));
  return f;
}

function field(label, input) {
  const d = el('label', 'field');
  d.appendChild(el('span', null, label));
  d.appendChild(input);
  return d;
}

const CARD_NAME = { L1: 'Listen', L2: 'Pick the sound', L3: 'Missing word', L4: 'Use it', R: 'Read', W: 'Say it', tone: 'Tones' };
const WEAK_LABEL = { tones: 'Tones', words: 'Words', listening: 'Listening', reading: 'Reading' };

function viewSettings() {
  const f = document.createDocumentFragment();
  f.appendChild(el('h1', null, 'Settings'));
  f.appendChild(header());
  const num = (v, min, max) => {
    const i = el('input');
    i.type = 'number';
    i.min = String(min);
    i.max = String(max);
    i.value = String(v);
    return i;
  };
  const drawn = structuredClone(settings); // what this screen shows: Save compares with it, not with later values
  const newPer = num(settings.new_per_day, 0, 50);
  const recall = num(settings.recall_per_day, 0, 25);
  const budget = num(settings.budget_min, 5, 240);
  const toneMin = num(settings.tone_min, 3, 18);
  const zero = el('select');
  const opts = [['', 'none']].concat(DAYS.map((d, i) => [String(i), d]));
  for (const [v, t] of opts) {
    const o = el('option', null, t);
    o.value = v;
    zero.appendChild(o);
  }
  zero.value = settings.zero_new_weekday === null || settings.zero_new_weekday === undefined ? '' : String(settings.zero_new_weekday);
  const tone = el('input');
  tone.type = 'checkbox';
  tone.checked = !!settings.tone_colors;
  const fuzz = el('input');
  fuzz.type = 'checkbox';
  fuzz.checked = !!settings.fuzz;
  f.appendChild(field('New per day', newPer));
  f.appendChild(field('Recall words per day', recall));
  f.appendChild(field('Budget (minutes)', budget));
  f.appendChild(field('Zero-new weekday', zero));
  const clozeSel = el('select');
  for (const [v, t] of [['pick', 'pick 1 of 4'], ['typed', 'type pinyin']]) {
    const o = el('option', null, t);
    o.value = v;
    clozeSel.appendChild(o);
  }
  clozeSel.value = settings.cloze_input || 'pick';
  f.appendChild(field('Tone block (minutes)', toneMin));
  f.appendChild(field('Cloze input', clozeSel));
  f.appendChild(field('Tone colours', tone));
  f.appendChild(field('Fuzz (dev only)', fuzz));
  // S12: redrawn in place, so the other fields keep what he typed
  let rank = weakRank(settings.weak_rank).slice();
  const rankBox = el('div');
  const drawRank = () => {
    rankBox.replaceChildren(...rank.map((key, i) => {
      const line = el('div', 'field');
      line.appendChild(el('span', null, `${i + 1}. ${WEAK_LABEL[key]}`));
      const up = btn('Up', null, () => {
        [rank[i - 1], rank[i]] = [rank[i], rank[i - 1]];
        drawRank();
      });
      up.disabled = i === 0;
      line.appendChild(up);
      return line;
    }));
  };
  drawRank();
  f.appendChild(el('h2', null, 'What feels weakest?'));
  f.appendChild(rankBox);
  const stack = el('div', 'stack');
  stack.appendChild(btn('Save', 'primary big', async () => {
    if (ui.saving) return; // a second tap before the first has settled
    ui.saving = true;
    const next = {
      new_per_day: clampInt(newPer.value, 0, 50, drawn.new_per_day), // C7: clamp, never fall back on 0
      recall_per_day: clampInt(recall.value, 0, 25, drawn.recall_per_day),
      budget_min: clampInt(budget.value, 5, 240, drawn.budget_min),
      zero_new_weekday: zero.value === '' ? null : Number(zero.value),
      tone_colors: tone.checked,
      tone_min: toneMinFor(weakRank(drawn.weak_rank), rank, drawn.tone_min,
        clampInt(toneMin.value, 3, 18, drawn.tone_min)),
      fuzz: fuzz.checked,
      cloze_input: clozeSel.value,
      weak_rank: rank.slice(),
    };
    for (const key of Object.keys(next)) if (JSON.stringify(next[key]) === JSON.stringify(drawn[key])) delete next[key];
    try {
      await saveSettings(next);
      if (ui.view === 'settings') await goHome(); // he may have tapped another tab meanwhile
    } catch (e) {
      fail(e);
    } finally {
      ui.saving = false;
    }
  }));
  f.appendChild(stack);
  f.appendChild(btn('Pasted texts', 'big', openPastes));
  f.appendChild(mockSection());
  f.appendChild(syncSection());
  const credit = el('p', 'muted', 'Real voices: Chen Wang and Yue Tan, ');
  const src = el('a', null, 'Audio-CMN');
  src.href = 'https://github.com/hugolpz/audio-cmn';
  const lic = el('a', null, 'CC BY-SA 4.0');
  lic.href = 'https://creativecommons.org/licenses/by-sa/4.0/';
  for (const x of [src, lic]) { x.target = '_blank'; x.rel = 'noopener noreferrer'; }
  for (const x of [src, el('span', null, ', '), lic, el('span', null, ', trimmed and leveled.')]) credit.appendChild(x);
  f.appendChild(credit);
  const dev = el('div', 'stack dev');
  const retake = btn('Retake placement (dev)', null, openPlacement);
  if (!ui.s6 || ui.s6.realReview) retake.disabled = true; // seeds are history once a real review exists
  dev.appendChild(retake);
  dev.appendChild(btn('Reset local data (dev)', 'danger', resetData));
  f.appendChild(dev);
  return f;
}

async function saveSettings(next, mark = {}) {
  const ts = now();
  const events = [];
  for (const key of Object.keys(next)) {
    if (JSON.stringify(next[key]) === JSON.stringify(settings[key])) continue;
    events.push({ id: uuidv7(ts, Math.random), device, ts, type: 'settings', payload: { key, value: next[key], ...mark } });
  }
  if (events.length) await store.commitBatch({ events }); // all or none
  const fuzzChanged = 'fuzz' in next && next.fuzz !== settings.fuzz;
  settings = Object.assign({}, settings, next);
  // only chosen values are stored: a default stays free to change, and a restore can still fill it
  await store.setMeta('settings_user', Object.assign({}, await store.getMeta('settings_user'), next));
  if (fuzzChanged) await initScheduler(true);
  await makeSession();
}

async function resetData() {
  if (!confirm('Delete ALL local data (reviews, cards, items) in this browser?')) return;
  try {
    // closes this tab's connection first; other tabs close theirs on versionchange. If one still holds it,
    // the delete waits: the page is locked with a message (the store is closed, so nothing may run on it).
    await store.deleteDatabase(() => {
      ui.fatal = 'Reset is waiting for other tabs of this app: close them, then reload this page.';
      render();
    });
    location.reload();
  } catch (e) {
    ui.fatal = 'Reset failed (' + String((e && e.message) || e) + '). Reload the page.';
    try { await store.init(); } catch (e2) { /* the reload will reopen it */ }
    render();
  }
}

// ---- render ----
function loadingView() {
  const box = el('div', 'loading');
  box.appendChild(panda('thinking'));
  box.appendChild(el('p', 'muted', 'Loading...'));
  return box;
}

function render() {
  if (ui.view === 'home' && !ui.loading) checkDay();
  root.classList.toggle('no-tone', !(settings && settings.tone_colors));
  // C3: a SCREEN change opens a 350 ms window that swallows taps. A re-render of the same screen (a failed-write
  // banner, a setting toggle) does not re-arm it, so a deliberate tap is never dropped.
  const c = session && session.current ? session.current() : null;
  const key = [ui.fatal ? 'fatal' : '', ui.loading ? 'loading' : '', ui.view, c && c.mode, c && c.card && c.card.id, c && c.item && c.item.id, !!ui.revealed, session && session.summary ? session.summary().reviews : 0,
    ui.tone && ui.tone.trial && ui.tone.trial.n, ui.tone && !!ui.tone.res, ui.tone && !!ui.tone.done,
    ui.place && ui.place.stage, ui.place && ui.place.trial && ui.place.trial.n, ui.place && ui.place.ci,
    ui.paste && ui.paste.stage, ui.pastes && ui.pastes.open && ui.pastes.open.id, ui.pastes && ui.pastes.confirm,
    ui.drill, ui.check && ui.check.answers.length, ui.check && ui.check.revealed, ui.check && ui.check.done].join('|');
  const fresh = key !== lastScreenKey;
  if (fresh) { lockUntil = performance.now() + LOCK_MS; lastScreenKey = key; }
  const f = el('div', `screen v-${ui.view}${fresh ? ' enter' : ''}`);
  if (ui.fatal) {
    f.appendChild(el('div', 'banner', ui.fatal));
    f.appendChild(btn('Reload', 'primary big', () => location.reload()));
  } else if (ui.loading) {
    f.appendChild(loadingView());
  } else {
    if (ui.err) f.appendChild(el('div', 'banner', ui.err));
    if (!session && ui.view !== 'settings') {
      // boot failed before a session existed
    } else if (ui.view === 'settings') f.appendChild(viewSettings());
    else if (ui.view === 'card') {
      const card = viewCard(); // may turn into the Done screen
      if (ui.view === 'card') f.appendChild(cardBar());
      f.appendChild(card);
    }
    else if (ui.view === 'done') f.appendChild(viewDone());
    else if (ui.view === 'tone') f.appendChild(viewTone());
    else if (ui.view === 'drills') f.appendChild(viewDrills());
    else if (ui.view === 'drill') f.appendChild(viewDrill());
    else if (ui.view === 'stats') f.appendChild(viewStats());
    else if (ui.view === 'check') f.appendChild(viewCheck());
    else if (ui.view === 'placement') f.appendChild(viewPlacement());
    else if (ui.view === 'paste') f.appendChild(viewPaste());
    else if (ui.view === 'pastes') f.appendChild(viewPastes());
    else f.appendChild(viewHome());
    if (session && TAB_OF[ui.view] && !(ui.paste && ui.paste.stage === 'saving')) f.appendChild(tabBar());
  }
  root.replaceChildren(f);
  if (fresh && window.scrollTo) window.scrollTo(0, 0);
}

// ---- offline shell (sw.js) ----
// The notice sits outside #app, so render() never wipes it. Nothing reloads until he taps the button.
// What a reload would cut off, as the question to ask first (in the page: window.confirm is unreliable standalone).
function unsavedWork() {
  if (ui.view === 'check' && ui.check && !ui.check.done) {
    return 'Reload now? The check ends here; the answers so far are kept.';
  }
  if (ui.paste && ui.paste.text.trim()) return 'Reload now? The pasted text is not saved and will be lost.';
  return null;
}

function registerShell() {
  const local = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  if (!('serviceWorker' in navigator) || (location.protocol !== 'https:' && !local)) return;
  const sw = navigator.serviceWorker;
  let asked = false;
  let notice = null;
  sw.addEventListener('controllerchange', () => { if (asked) location.reload(); });
  const offer = (worker) => {
    if (!sw.controller) return; // first install: there is nothing older to replace
    if (notice) notice.remove();
    const box = el('div', 'note');
    notice = box;
    const reload = async () => {
      asked = true;
      if (ui.check && !ui.check.done) finishCheck(); // same as Stop
      await flushTrials();
      await Promise.allSettled([...pending]);
      ready(); // the page reloads on controllerchange; until then the plain notice is back
      worker.postMessage({ type: 'skip-waiting' });
    };
    function ready() {
      box.replaceChildren(el('span', null, 'Update ready. '), btn('Reload', null, () => {
        const question = unsavedWork();
        if (!question) return reload();
        box.replaceChildren(el('span', null, `${question} `), btn('Reload anyway', null, reload), btn('Cancel', null, ready));
        return undefined;
      }));
    }
    ready();
    document.body.prepend(box);
  };
  sw.register('./sw.js', { scope: './' }).then((reg) => {
    if (reg.waiting) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') offer(w); });
    });
    // a Home Screen app is resumed far more often than it is loaded
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => {}); // no service worker: the app still runs, only offline cold open is missing
}

boot();
registerShell();
