// sync.js - sync orchestrator (S5_spec "Phone side"). No DOM. API:
//   packUploads(store, device, appVer, {now?, rand?}) -> Promise<number of files queued>   no key -> 0, rows stay unqueued
//   applyBundle(store, bundle) -> Promise           idempotent; state_delta first, then the cards_meta flags.
//     S7: sentences from upserts.sentences; {id, tombstoned:true} (or tombstones.sentences) leaves a contentless
//     dead row that no later upsert revives, whatever its rev (the laptop never un-tombstones); `runway`
//     ([{item_id, day}]) replaces the stored one (stored as {built_at, items:[{id, day}]}); an absent runway keeps
//     the old one. S12: `duo` ({day, only, units_done, words:[{id, first}]}, oldest first) replaces meta `duo` the same way
//   validSetting(key, value) -> boolean       a known setting with a usable value
//   staleToneMin(value, events) -> boolean    a saved 5 or 10 (old defaults) that no settings event chose
//   coachBanners(coach) -> string[]                 Home banners from meta `coach` (HEAD.coach)
//   pull(store, gh, key, {now?, drainHttp?}) -> Promise<{status:'ok'|'not_modified'|'none'|'offline'|'auth'|'error',
//     bundles, packs, error?}>   ('blocked' too: GitHub refused while online; BLOCKED_TEXT goes to sync_error until a
//     request gets through)   invalid HEAD fields are ignored and named in sync_error; a pack whose idx `_pack` or
//     an archive whose `name` is not the requested one stops with an error; HEAD 404 is 'none' unless drainHttp is 404
//   restore(store, gh, key, device, {now?, drainHttp?}) -> Promise<{status, bundles, packs, reviews, events, cards,
//     skipped?: path[], error?}>   reads every up/ reviews|events|intake file not in the archive's `covered` (pastes
//     named by a purge event are dropped again). `settings` events are folded to the latest value per known key (ts,
//     then id) and merged into meta `settings_user` where it has no value of its own; an unreadable
//     one is skipped, returned in `skipped` and listed in sync_error
//   purgeIntake(store, intakeId, event?) -> Promise  store.purgeIntake under the pack lock (a running pack cannot
//     re-queue the text)
//   resetSyncState(store) -> Promise                forget what was uploaded and pulled (everything re-queues)
//   targetChanged(old keystore, {owner, repo, key?}) -> Promise<boolean>   other repo, or a key that differs
//   saveTarget(store, {key?, owner, repo, pat}) -> Promise<boolean reset>   resetSyncState when changed, then save
//   exportAll(store, {now?, appVer?}) -> Promise<JSON string>   no PAT, no key, no pasted texts (`note` says so)
//   syncStatus(store, now) -> Promise<{configured, lastSync, unsynced, unsyncedOld, paused, error, laptopStale}>
//   requestPersist() -> Promise<boolean|null>  (A7);   storageEstimate() -> Promise<{usage, quota}|null>
//   createSyncer({store, device, appVer, now?, sleep?, fetch?, base?}) ->
//     run({pull=true}) -> Promise<{status:'unconfigured'|'done'|'error', drain?, pull?}>   calls are serialized; pull has
//     `restored: true` when it was a restore (the app then reads its settings again)
//     exclusive(fn) -> Promise   run fn between syncs (used for saveTarget)
//     onHide() -> Promise   pack + best-effort keepalive flush
// meta keys used: duo, head_etag, applied_bundle, last_pull, last_sync, laptop_seen, sched, sched.params, sync_error,
// sync_paused, restore_pending, cards_suspended, tombstoned_intake, tag_events, bundle_items, decoys, tone_pairs,
// partner_words, coach, coach_health, settings_user (restore only).
import { encryptJson, decryptBytes, encryptBytes, sha256hex, gunzip, OldSystem } from './crypt.js';
import { createGitHub, GitHubError } from './github.js';
import { createOutbox, drainErrorText, drainIdle } from './outbox.js';
import { loadKeystore, saveKeystore, isConfigured } from './keystore.js';
import { foldCards } from './fold.js';
import { uuidv7, defaultRand } from './util.js';
import { refreshTagStats } from './tags.js';
import { weakRank } from './dashboard.js';

const ROWS_PER_FILE = 25;
const EVENTS_PER_FILE = 50;
const DAY = 86400000;
const UNSYNCED_OLD_MS = DAY;
const LAPTOP_STALE_MS = 36 * 3600000;
const PARAM_COUNT = 21;
export const BLOCKED_TEXT = 'Sync blocked: this network or a content blocker refused GitHub. Reviews are safe.';

const utcDay = (ts) => new Date(ts).toISOString().slice(0, 10).replace(/-/g, '');
const chunks = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };
const byTs = (a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1);
// local bookkeeping never leaves the phone
const wire = ({ queued_in, ...rest }) => rest; // eslint-disable-line no-unused-vars

const packing = new WeakMap(); // store -> promise chain, so two callers cannot queue the same rows twice

function withPackLock(store, fn) {
  const prev = packing.get(store) || Promise.resolve();
  const p = prev.catch(() => {}).then(fn);
  packing.set(store, p);
  return p;
}

export function packUploads(store, device, appVer, opts = {}) {
  return withPackLock(store, () => packNow(store, device, appVer, opts));
}

export function purgeIntake(store, intakeId, event = null) {
  return withPackLock(store, () => store.purgeIntake(intakeId, event));
}

export async function resetSyncState(store) {
  await drainIdle(store); // a PUT in flight must not finish on top of the reset
  await withPackLock(store, async () => {
    await store.resetUploadState();
    await store.setMeta('head_etag', null);
    await store.setMeta('applied_bundle', null);
  });
}

export async function targetChanged(old, { owner, repo, key }) {
  if (!old.repo || old.repo.owner !== owner || old.repo.repo !== repo) return true;
  if (!key) return false;
  if (!old.key) return true;
  try { // keys are non-extractable: the same key is the one that opens what the other sealed
    await decryptBytes(old.key, await encryptBytes(key, new Uint8Array(1)));
    return false;
  } catch (_) {
    return true;
  }
}

export async function saveTarget(store, { key, owner, repo, pat }) {
  const changed = await targetChanged(await loadKeystore(store), { owner, repo, key });
  if (changed) await resetSyncState(store); // before the save: a crash in between only repeats the reset
  await saveKeystore(store, { key, repo: { owner, repo }, pat });
  return changed;
}

async function packNow(store, device, appVer, { now = Date.now, rand = defaultRand }) {
  const { key } = await loadKeystore(store);
  if (!key) return 0;
  const outbox = createOutbox(store);
  const rows = (await store.unuploadedReviews()).filter((r) => !r.queued_in);
  const events = (await store.allEvents()).filter((e) => !e.queued_in && e.uploaded !== true);
  const files = [
    ...chunks(rows, ROWS_PER_FILE).map((c) => ({ kind: 'reviews', field: 'rows', list: c })),
    ...chunks(events.filter((e) => e.type !== 'intake'), EVENTS_PER_FILE).map((c) => ({ kind: 'events', field: 'events', list: c })),
    // Planner check: an intake file has the events shape with exactly one event (a purge then removes one file).
    ...events.filter((e) => e.type === 'intake').map((e) => ({ kind: 'intake', field: 'events', list: [e] })),
  ];
  for (const file of files) {
    const t = now();
    const newest = Math.max(...file.list.map((x) => x.ts));
    const id = uuidv7(t, rand).replace(/-/g, '');
    await outbox.enqueue({
      path: `up/${device}/${file.kind}/${utcDay(newest)}/${id}.bin`,
      body: await encryptJson(key, { device, app_ver: appVer, [file.field]: file.list.map(wire) }),
      kind: file.kind, row_ids: file.list.map((x) => x.id), created: t,
      message: 'up', // commit messages are plaintext on GitHub: no device, kind or row count
    });
  }
  return files.length;
}

const revOf = (x) => (x && x.rev) || 0;

// HEAD.coach is unauthenticated plaintext: only known fields of a known type are kept.
function coachFields(c) {
  if (!c || typeof c !== 'object') return null;
  return {
    ok: typeof c.ok === 'boolean' ? c.ok : null,
    last_run: typeof c.last_run === 'number' || typeof c.last_run === 'string' ? c.last_run : null,
    runway_days: Number.isFinite(c.runway_days) ? c.runway_days : null,
    paused: typeof c.paused === 'string' ? c.paused.slice(0, 80) : c.paused === true,
    rejecting: c.rejecting === true,
  };
}

// The laptop's 7-day coach numbers (bundle.coach_health, inside the encryption): numbers and the route name only.
export function healthFields(h) {
  if (!h || typeof h !== 'object') return null;
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  return {
    rejection_rate: num(h.rejection_rate),
    flags: num(h.flags),
    calls: num(h.calls),
    cost_usd: num(h.cost_usd),
    route: typeof h.route === 'string' ? h.route.slice(0, 20) : null,
  };
}

// bundle.duo -> the stored shape, or null (absent or not that shape: the stored one stays)
function duoFields(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.words)) return null;
  const text = (v) => (typeof v === 'string' ? v : null);
  return {
    day: text(d.day), only: d.only === true, units_done: Number.isFinite(d.units_done) ? d.units_done : null,
    words: d.words.filter((w) => w && typeof w.id === 'string').map((w) => ({ id: w.id, first: text(w.first) })),
  };
}

const int = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi;
const flag = (v) => typeof v === 'boolean';
const SETTING_CHECKS = {
  new_per_day: int(0, 50), recall_per_day: int(0, 25), budget_min: int(5, 240), probable_per_day: int(0, 100), tone_min: int(3, 18),
  zero_new_weekday: (v) => v === null || int(0, 6)(v), tone_colors: flag, fuzz: flag,
  cloze_input: (v) => v === 'pick' || v === 'typed', weak_rank: (v) => weakRank(v) === v,
};
export const validSetting = (key, value) => Object.hasOwn(SETTING_CHECKS, key) && SETTING_CHECKS[key](value);
// an old save stored every default with it: such a tone_min gives way unless an event shows he chose it
export const staleToneMin = (value, events) => (value === 5 || value === 10)
  && !events.some((e) => e.payload.key === 'tone_min' && e.payload.value === value);

async function restoreSettings(store) {
  const events = (await store.eventsByType('settings')).filter((e) => e.payload)
    .sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
  const latest = new Map(events.map((e) => [e.payload.key, e.payload.value]));
  const user = (await store.getMeta('settings_user')) || {};
  if (staleToneMin(user.tone_min, events)) delete user.tone_min;
  for (const [key, value] of latest) if (!Object.hasOwn(user, key) && validSetting(key, value)) user[key] = value;
  await store.setMeta('settings_user', user);
}

export function coachBanners(coach) {
  const out = [];
  if (!coach) return out;
  if (coach.paused) out.push(typeof coach.paused === 'string' ? `coach paused: ${coach.paused}` : 'coach paused');
  if (coach.ok === false) out.push('coach failed');
  if (coach.rejecting) out.push('coach rejecting a lot: prompt needs tightening');
  return out;
}

export async function applyBundle(store, bundle) {
  const up = bundle.upserts || {};
  const items = [];
  for (const i of up.items || []) {
    const old = await store.getItem(i.id);
    if (!old || revOf(i) >= revOf(old)) items.push(i);
  }
  if (items.length) {
    await store.putItems(items);
    await store.setMeta('bundle_items', true);
  }

  // Sentences: last state per id wins inside one bundle; a tombstone is final (the laptop never un-tombstones).
  const tomb = bundle.tombstones || {};
  const next = new Map(); // id -> row to store
  const current = async (id) => next.get(id) || store.getSentence(id);
  const bury = (old, id, s) => {
    const itemId = (old && old.item_id) || (s && s.item_id);
    return { id, ...(itemId ? { item_id: itemId } : {}), rev: Math.max(revOf(old), revOf(s)), tombstoned: true, deleted: true };
  };
  for (const s of up.sentences || []) {
    const old = await current(s.id);
    if (s.tombstoned) { next.set(s.id, bury(old, s.id, s)); continue; }
    if (old && (old.deleted || revOf(s) < revOf(old))) continue;
    next.set(s.id, s);
  }
  for (const id of tomb.sentences || []) next.set(id, bury(await current(id), id));
  if (next.size) await store.putSentences([...next.values()]);

  if (Array.isArray(bundle.runway)) { // the whole list every time
    const list = bundle.runway.map((x) => ({ id: x.item_id, day: x.day ?? null }));
    await store.putRunway({ built_at: bundle.built_at ?? null, items: list });
  }
  const duo = duoFields(bundle.duo);
  if (duo) await store.setMeta('duo', duo);
  if (bundle.weekly !== undefined) await store.setMeta('weekly', bundle.weekly); // S11: weekly_plan suggestion, display only
  if (bundle.coach_health !== undefined) await store.setMeta('coach_health', healthFields(bundle.coach_health));

  if ((tomb.intake || []).length) {
    for (const id of tomb.intake) await purgeIntake(store, id);
    const seen = new Set([...((await store.getMeta('tombstoned_intake')) || []), ...tomb.intake]);
    await store.setMeta('tombstoned_intake', [...seen]);
  }

  // S8: the laptop's tag evidence (tags.storedMentions). Planner check: a full bundle carries all rows and replaces
  // the list; a delta adds to it.
  const tagRows = up.tag_events || bundle.tag_events || [];
  if (tagRows.length || bundle.full) {
    const key = (r) => `${r.raw_ref}|${r.tag}|${r.t}`;
    const old = bundle.full ? [] : (await store.getMeta('tag_events')) || [];
    await store.setMeta('tag_events', [...new Map([...old, ...tagRows].map((r) => [key(r), r])).values()]);
  }
  if (tagRows.length || bundle.full || (tomb.intake || []).length) await refreshTagStats(store);

  // S6 data (decoys, minimal pairs, partner words) lives in meta, like the dev seed. Only a full bundle may empty it.
  for (const k of ['decoys', 'tone_pairs', 'partner_words']) {
    const v = up[k] || bundle[k];
    if (Array.isArray(v) && (v.length || bundle.full)) await store.setMeta(k, v);
  }

  // deltas first: a card that a delta creates must then get its flag
  for (const d of bundle.state_delta || []) await store.putDelta(d); // keeps the largest state_t and merges the card

  // Planner check: a cards_meta entry is {card_id (or id), suspended}. The flags are also kept in meta so that a
  // restore, which builds the cards after the bundles, can re-apply them.
  const metas = up.cards_meta || [];
  if (metas.length) {
    const flags = (await store.getMeta('cards_suspended')) || {};
    for (const m of metas) flags[m.card_id || m.id] = !!m.suspended;
    await store.setMeta('cards_suspended', flags);
    for (const m of metas) {
      const c = await store.getCard(m.card_id || m.id);
      if (c && c.suspended !== !!m.suspended) await store.putCard({ ...c, suspended: !!m.suspended });
    }
  }
}

class Integrity extends Error {}

// decryptJson, but the plaintext is inflated when it starts with the gzip magic, whatever the flag says (S3 A5)
async function openJson(key, env) {
  const { flag, bytes } = await decryptBytes(key, env);
  if (flag === 0) throw new Error('envelope holds raw bytes, not JSON');
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await gunzip(bytes) : bytes;
  return JSON.parse(new TextDecoder().decode(raw));
}

// Keep sync_error in step with the network: 'blocked' shows its message (never over another error), a request that
// got through or a plain offline takes it away, null (no request made) changes nothing.
async function noteNet(store, net) {
  const had = await store.getMeta('sync_error');
  if (net === 'blocked') {
    if (!had) await store.setMeta('sync_error', BLOCKED_TEXT);
  } else if (net && had === BLOCKED_TEXT) await store.setMeta('sync_error', null);
}

async function fetchChecked(gh, path, want) {
  const bytes = await gh.getRaw(path);
  if ((await sha256hex(bytes)) !== want) throw new Integrity(`checksum mismatch: ${path}`);
  return bytes;
}

async function decrypted(fn, path) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof OldSystem) throw e; // not the file's fault: say what is
    throw new Integrity(`could not decrypt: ${path}`);
  }
}

// Record a failure and turn it into a status. Offline is not an error (the next trigger retries).
async function failed(store, e, counts) {
  if (e instanceof GitHubError && e.kind === 'auth') {
    await store.setMeta('sync_paused', 'auth');
    return { status: 'auth', ...counts };
  }
  if (e instanceof GitHubError && e.kind === 'retry') {
    await noteNet(store, e.net || 'ok');
    if (e.net === 'blocked') return { status: 'blocked', ...counts, error: BLOCKED_TEXT };
    return { status: 'offline', ...counts, error: e.message };
  }
  const msg = String((e && e.message) || e);
  await store.setMeta('sync_error', msg);
  return { status: 'error', ...counts, error: msg };
}

const isCount = (v) => Number.isInteger(v) && v >= 0;
const goodParams = (p) => Array.isArray(p) && p.length === PARAM_COUNT
  && p.every((x) => Number.isFinite(x) && x > 0 && x <= 100);

// HEAD.json is plaintext: the fields the phone uses are checked, and a bad one is ignored (the old value stays).
function headFields(head) {
  const bad = [];
  const counts = isCount(head.full_from) && isCount(head.bundle) && head.full_from <= head.bundle;
  if (!counts) bad.push('bundle/full_from');
  const sched = head.sched && goodParams(head.sched.params) ? head.sched : null;
  if (head.sched && !sched) bad.push('sched.params');
  const seen = Number.isFinite(head.laptop_seen) ? head.laptop_seen : null;
  if (seen === null) bad.push('laptop_seen');
  if (head.coach != null && typeof head.coach !== 'object') bad.push('coach');
  return { fullFrom: counts ? head.full_from : 0, sched, seen, coach: coachFields(head.coach), bad };
}

export async function pull(store, gh, key, { now = Date.now, drainHttp } = {}) {
  const counts = { bundles: 0, packs: 0 };
  try {
    let res;
    try {
      res = await gh.getHead(await store.getMeta('head_etag'));
    } catch (e) {
      if (e.kind !== 'not_found') throw e;
      if (drainHttp !== 404) return { status: 'none', ...counts }; // the laptop has not published yet
      const error = drainErrorText(404); // the upload got 404 too: the token cannot see the repo
      await store.setMeta('sync_error', error);
      return { status: 'error', ...counts, error };
    }
    if (await store.getMeta('sync_paused')) await store.setMeta('sync_paused', null);
    if (res.status === 'not_modified') {
      await noteNet(store, 'ok');
      await store.setMeta('last_pull', now());
      return { status: 'not_modified', ...counts };
    }
    const head = res.json;
    const applied = await store.getMeta('applied_bundle');
    const fields = headFields(head);
    const from = applied === null ? fields.fullFrom : applied + 1;
    const nos = Object.keys(head.bundles || {}).map(Number).filter((n) => n >= from).sort((a, b) => a - b);
    for (const no of nos) {
      const path = `down/bundles/${String(no).padStart(6, '0')}.bin`;
      const env = await fetchChecked(gh, path, head.bundles[String(no)]);
      const bundle = await decrypted(() => openJson(key, env), path);
      if (bundle.no !== no) throw new Integrity(`bundle number mismatch: ${path}`);
      await applyBundle(store, bundle);
      await store.setMeta('applied_bundle', no);
      counts.bundles++;
    }
    const have = new Set(await store.packNames());
    for (const [name, sums] of Object.entries(head.packs || {})) {
      if (have.has(name)) continue;
      if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Integrity('bad pack name in HEAD.json');
      const binPath = `down/audio/${name}.bin`;
      const idxPath = `down/audio/${name}.idx.bin`;
      const bin = await fetchChecked(gh, binPath, sums.bin);
      const idxEnv = await fetchChecked(gh, idxPath, sums.idx);
      const raw = (await decrypted(() => decryptBytes(key, bin), binPath)).bytes;
      const { _pack, ...idx } = await decrypted(() => openJson(key, idxEnv), idxPath);
      if (_pack !== name) throw new Integrity(`pack name mismatch: ${idxPath}`);
      await store.putPack({ name, blob: new Blob([raw], { type: 'application/octet-stream' }), idx, sha256: sums.bin });
      counts.packs++;
    }
    if (fields.sched) {
      await store.setMeta('sched', fields.sched);
      await store.setMeta('sched.params', fields.sched.params);
    }
    if (fields.seen !== null) await store.setMeta('laptop_seen', fields.seen);
    if (fields.coach) await store.setMeta('coach', fields.coach);
    await store.setMeta('last_pull', now());
    await store.setMeta('sync_error', fields.bad.length ? `HEAD.json has invalid fields (ignored): ${fields.bad.join(', ')}` : null);
    await store.setMeta('head_etag', res.etag); // last: a pull that failed part-way is repeated in full
    return { status: 'ok', ...counts };
  } catch (e) {
    return failed(store, e, counts);
  }
}

export async function restore(store, gh, key, device, { now = Date.now, drainHttp } = {}) {
  let counts = { bundles: 0, packs: 0, reviews: 0, events: 0, cards: 0 };
  try {
    await store.setMeta('restore_pending', true); // an interrupted restore is run again by the syncer
    await store.setMeta('head_etag', null);
    await store.setMeta('applied_bundle', null);
    const p = await pull(store, gh, key, { now, drainHttp });
    if (p.status !== 'ok' && p.status !== 'none') return { ...counts, ...p };
    counts.bundles = p.bundles; counts.packs = p.packs;

    let head = null;
    if (p.status === 'ok') head = (await gh.getHead(null)).json;
    let covered = new Set(); // up/ files whose rows the archive already holds
    if (head && head.archive) {
      // Planner check: archive.name may be "logs-000123", "logs-000123.bin" or a full path.
      const base = String(head.archive.name).split('/').pop().replace(/\.bin$/, '');
      const path = `down/archive/${base}.bin`;
      const env = await fetchChecked(gh, path, head.archive.sha256);
      const a = await decrypted(() => openJson(key, env), path);
      if (a.name !== base) throw new Integrity(`archive name mismatch: ${path}`);
      const n = await store.importRows({ reviews: a.reviews || [], events: a.events || [] });
      counts.reviews += n.reviews; counts.events += n.events;
      covered = new Set(Array.isArray(a.covered) ? a.covered : []);
    }

    const files = (await gh.listTree('up/'))
      .filter((path) => /^up\/[^/]+\/(reviews|events|intake)\/\d{8}\/[^/]+\.bin$/.test(path) && !covered.has(path))
      .sort();
    const reviews = [];
    const events = [];
    const skipped = [];
    for (const path of files) {
      const env = await gh.getRaw(path); // a network failure still stops the restore; it is run again
      try { // an unreadable upload (e.g. sent under an old passphrase) must not block the rest
        const doc = await openJson(key, env);
        const rows = doc.rows || [];
        const evs = doc.events || [];
        if (!Array.isArray(rows) || !Array.isArray(evs)) throw new Error('bad shape');
        reviews.push(...rows);
        events.push(...evs);
      } catch (e) {
        if (e instanceof OldSystem) throw e; // every file would fail: stop and say why
        skipped.push(path);
      }
    }
    const n = await store.importRows({ reviews, events });
    counts.reviews += n.reviews; counts.events += n.events;
    // S8: a purged paste can still sit in up/ or the archive until purge_now.cmd has run; it must not come back
    for (const e of await store.eventsByType('purge')) await purgeIntake(store, e.payload.intake_id);
    await refreshTagStats(store, now());
    await restoreSettings(store);

    const folded = foldCards({
      reviews: (await store.allReviews()).sort(byTs),
      events: [
        ...await store.eventsByType('introduce'), ...await store.eventsByType('unlock'),
        ...await store.eventsByType('ja_unknown'), ...await store.eventsByType('leech'),
      ],
      deltas: await store.allDeltas(),
    });
    const flags = (await store.getMeta('cards_suspended')) || {};
    for (const c of folded.values()) {
      await store.putCard({ ...c, suspended: c.suspended || !!flags[c.id] });
      counts.cards++;
    }
    await store.setMeta('restore_pending', false);
    if (!skipped.length) return { status: 'ok', ...counts };
    const prior = p.status === 'ok' ? await store.getMeta('sync_error') : null;
    const note = `Restore skipped ${skipped.length} unreadable upload(s): ${skipped.join(', ')}`;
    await store.setMeta('sync_error', prior ? `${prior}. ${note}` : note);
    return { status: 'ok', ...counts, skipped };
  } catch (e) {
    return failed(store, e, counts);
  }
}

export async function exportAll(store, { now = Date.now, appVer = 'dev' } = {}) {
  const device = (await store.getMeta('device')) || (await store.getMeta('device_id'));
  return JSON.stringify({
    note: 'pasted texts are not included',
    exported_at: now(), device, app_ver: appVer,
    reviews: (await store.allReviews()).map(wire),
    events: (await store.allEvents()).filter((e) => e.type !== 'intake').map(wire),
    meta: { device_id: device, applied_bundle: await store.getMeta('applied_bundle') },
  });
}

export async function syncStatus(store, now) {
  const ks = await loadKeystore(store);
  const unsent = await store.unuploadedReviews();
  const seen = await store.getMeta('laptop_seen');
  const seenMs = typeof seen === 'number' ? seen : seen ? Date.parse(seen) : NaN;
  const configured = isConfigured(ks);
  const coach = await store.getMeta('coach');
  return {
    ...(coach ? { coach } : {}),
    configured,
    lastSync: await store.getMeta('last_sync'),
    unsynced: unsent.length,
    unsyncedOld: unsent.some((r) => now - r.ts > UNSYNCED_OLD_MS),
    paused: await store.getMeta('sync_paused'),
    error: await store.getMeta('sync_error'),
    laptopStale: configured && Number.isFinite(seenMs) && now - seenMs > LAPTOP_STALE_MS,
  };
}

export async function requestPersist() {
  const s = globalThis.navigator && globalThis.navigator.storage;
  if (!s || !s.persist) return null;
  try { return (await s.persisted()) || (await s.persist()); } catch (_) { return null; }
}

export async function storageEstimate() {
  const s = globalThis.navigator && globalThis.navigator.storage;
  if (!s || !s.estimate) return null;
  try { return await s.estimate(); } catch (_) { return null; }
}

export function createSyncer({ store, device, appVer, now = Date.now, sleep, fetch, base }) {
  const outbox = createOutbox(store);
  let chain = Promise.resolve();

  async function transport() {
    const ks = await loadKeystore(store);
    if (!isConfigured(ks)) return null;
    const gh = createGitHub({ owner: ks.repo.owner, repo: ks.repo.repo, token: ks.pat, fetch, base });
    return { gh, key: ks.key };
  }

  async function once(doPull) {
    const t = await transport();
    if (!t) return { status: 'unconfigured' };
    try {
      await packUploads(store, device, appVer, { now });
      const drain = await outbox.drain(t.gh, { now, sleep });
      let pulled = null;
      const restoring = await store.getMeta('restore_pending');
      if ((doPull || restoring) && drain.stopped !== 'auth') {
        const opts = { now, drainHttp: drain.http };
        pulled = restoring ? { ...await restore(store, t.gh, t.key, device, opts), restored: true } // the app reloads settings
          : await pull(store, t.gh, t.key, opts);
      }
      if (drain.stopped === 'error') { // a good pull clears sync_error; the failed upload must stay visible
        const msg = drainErrorText(drain.http);
        const had = await store.getMeta('sync_error');
        if (!String(had).includes(msg)) await store.setMeta('sync_error', had ? `${msg} ${had}` : msg);
      }
      const net = t.gh.netState();
      await noteNet(store, net);
      const ok = drain.remaining === 0 && (!pulled || ['ok', 'not_modified', 'none'].includes(pulled.status));
      if (ok) await store.setMeta('last_sync', now());
      return { status: 'done', drain, pull: pulled, ...(net === 'blocked' ? { error: BLOCKED_TEXT } : {}) };
    } catch (e) {
      const msg = String((e && e.message) || e);
      await store.setMeta('sync_error', msg);
      return { status: 'error', error: msg };
    }
  }

  function exclusive(fn) {
    const p = chain.then(fn);
    chain = p.catch(() => {});
    return p;
  }

  function run({ pull: doPull = true } = {}) {
    return exclusive(() => once(doPull));
  }

  // Not chained behind run(): the page may be frozen before a running sync ends. flushOnHide() itself refuses to
  // start a second PUT while a drain is in progress.
  async function onHide() {
    const t = await transport();
    if (!t) return null;
    await packUploads(store, device, appVer, { now });
    return outbox.flushOnHide(t.gh);
  }

  return { run, onHide, exclusive };
}
