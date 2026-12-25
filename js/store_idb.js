// store_idb.js - IdbStore: IndexedDB "mandarin_srs" v3, same interface as MemoryStore (see store.js). API:
//   new IdbStore({name?='mandarin_srs', indexedDB?=globalThis.indexedDB})
//   .init() / getMeta / setMeta / putItems / getItem / allItems / countItems / getCard / putCard / allCards /
//   appendReview / appendEvent / commitReview(row, card) / commitIntroduce(event, card) / reviewsByDay / allReviews / reviewsForCard / eventsByType / allEvents /
//   countUnuploaded / putPack / getPack / packNames / close() / deleteDatabase() (dev reset)
//   S5: getSentence / putSentences / allSentences / putDelta / allDeltas / putOutbox / allOutbox / deleteOutbox /
//       commitOutbox / completeOutbox / resetUploadState / markQueued / markUploaded / unuploadedReviews / importRows
//       (see store.js)
//   S6: commitBatch / allTagStats / putTagStats (tag_stats exists since v1: no version bump)
//   S7: sentencesForItem / getRunway / putRunway
//   S8: updateOutbox / purgeIntake (no new object store: no version bump)
// Stores (design 6.2): items, sentences, cards, review_log, events, packs, tag_stats, outbox, meta; v2 adds deltas;
// v3 adds the runway store and the sentences index item_id.
// Planner check: IndexedDB cannot index booleans, so the `uploaded` index never holds rows; countUnuploaded
// scans review_log with a cursor instead (the index is still created, per spec, for a future numeric flag).
import { dayKey } from './day.js';
import { mergeDelta } from './store.js';

const STORES = [
  ['items', 'id'], ['sentences', 'id'], ['cards', 'id'], ['review_log', 'id'], ['events', 'id'],
  ['packs', 'name'], ['tag_stats', 'tag'], ['outbox', 'path'], ['meta', 'key'],
];

const DB_VERSION = 3;

const wrap = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

export class IdbStore {
  constructor({ name = 'mandarin_srs', indexedDB = globalThis.indexedDB } = {}) {
    this.name = name; this.idb = indexedDB; this.db = null;
  }

  init() {
    if (this.db) return Promise.resolve(this);
    return new Promise((res, rej) => {
      const open = this.idb.open(this.name, DB_VERSION);
      open.onupgradeneeded = (ev) => {
        const db = open.result;
        const old = ev.oldVersion;
        if (old < 1) { // v1 block: runs only when the DB is new
          for (const [n, key] of STORES) {
            const os = db.createObjectStore(n, { keyPath: key });
            if (n === 'review_log') {
              os.createIndex('ts', 'ts'); os.createIndex('card_id', 'card_id');
              os.createIndex('day', 'day'); os.createIndex('uploaded', 'uploaded');
            }
            if (n === 'events') os.createIndex('type', 'type');
          }
        }
        if (old < 2) db.createObjectStore('deltas', { keyPath: 'card_id' }); // S5
        if (old < 3) { // S7: `sentences` exists since v1, so the index goes on through the upgrade transaction
          db.createObjectStore('runway', { keyPath: 'key' });
          open.transaction.objectStore('sentences').createIndex('item_id', 'item_id');
        }
      };
      open.onsuccess = () => {
        const db = open.result;
        // another tab upgrading or deleting the DB must not be blocked by this connection
        db.onversionchange = () => { db.close(); if (this.db === db) this.db = null; };
        this.db = db; res(this);
      };
      open.onerror = () => rej(open.error);
      // blocked = another tab still holds an older connection; the open request stays pending and succeeds later
      open.onblocked = () => { console.warn('IndexedDB open blocked: close other tabs of this app'); };
    });
  }

  close() { if (this.db) { this.db.close(); this.db = null; } }

  // Resolves only when the delete really happened. `onBlocked()` is called if another tab still holds the DB
  // (the request stays pending and completes once that tab closes or reloads).
  deleteDatabase(onBlocked) {
    this.close();
    return new Promise((res, rej) => {
      const r = this.idb.deleteDatabase(this.name);
      r.onsuccess = () => res(); r.onerror = () => rej(r.error);
      r.onblocked = () => { if (onBlocked) onBlocked(); };
    });
  }

  _store(name, mode = 'readonly') { return this.db.transaction(name, mode).objectStore(name); }

  // run a write transaction; resolves when the transaction commits
  _write(names, fn, opts) {
    return new Promise((res, rej) => {
      const tx = opts ? this.db.transaction(names, 'readwrite', opts) : this.db.transaction(names, 'readwrite');
      tx.oncomplete = () => res();
      tx.onabort = () => rej(tx.error || new Error('transaction aborted'));
      tx.onerror = () => rej(tx.error);
      try { fn(tx); } catch (e) { try { tx.abort(); } catch (_) { /* already done */ } rej(e); }
    });
  }

  async getMeta(key) { const r = await wrap(this._store('meta').get(key)); return r ? r.value : null; }
  setMeta(key, value) { return this._write('meta', (tx) => { tx.objectStore('meta').put({ key, value }); }); }

  putItems(items) { return this._write('items', (tx) => { const s = tx.objectStore('items'); for (const i of items) s.put(i); }); }
  async getItem(id) { return (await wrap(this._store('items').get(id))) || null; }
  allItems() { return wrap(this._store('items').getAll()); }
  countItems() { return wrap(this._store('items').count()); }

  async getCard(id) { return (await wrap(this._store('cards').get(id))) || null; }
  putCard(card) { return this._write('cards', (tx) => { tx.objectStore('cards').put(card); }); }
  allCards() { return wrap(this._store('cards').getAll()); }

  appendReview(row) {
    const v = { ...row, day: dayKey(row.ts) };
    return this._write('review_log', (tx) => { tx.objectStore('review_log').add(v); }, { durability: 'strict' });
  }
  appendEvent(ev) {
    return this._write('events', (tx) => { tx.objectStore('events').add(ev); }, { durability: 'strict' });
  }

  // One transaction: if the add() fails (duplicate id) the transaction aborts and the card put is rolled back.
  commitReview(row, card) {
    const v = { ...row, day: dayKey(row.ts) };
    return this._write(['review_log', 'cards'], (tx) => {
      tx.objectStore('review_log').add(v);
      tx.objectStore('cards').put(card);
    }, { durability: 'strict' });
  }
  commitIntroduce(ev, card) {
    return this._write(['events', 'cards'], (tx) => {
      tx.objectStore('events').add(ev);
      tx.objectStore('cards').put(card);
    }, { durability: 'strict' });
  }

  commitBatch({ rows = [], events = [], cards = [] }) {
    return this._write(['review_log', 'events', 'cards'], (tx) => {
      for (const r of rows) tx.objectStore('review_log').add({ ...r, day: dayKey(r.ts) });
      for (const e of events) tx.objectStore('events').add(e);
      for (const c of cards) tx.objectStore('cards').put(c);
    }, { durability: 'strict' });
  }

  allTagStats() { return wrap(this._store('tag_stats').getAll()); }
  putTagStats(list) {
    return this._write('tag_stats', (tx) => {
      const s = tx.objectStore('tag_stats');
      s.clear();
      for (const x of list) s.put(x);
    });
  }

  async _sorted(req) { const rows = await wrap(req); return rows.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1)); }
  reviewsByDay(day) { return this._sorted(this._store('review_log').index('day').getAll(day)); }
  allReviews() { return this._sorted(this._store('review_log').getAll()); }
  reviewsForCard(cardId) { return this._sorted(this._store('review_log').index('card_id').getAll(cardId)); }
  eventsByType(type) { return this._sorted(this._store('events').index('type').getAll(type)); }
  allEvents() { return this._sorted(this._store('events').getAll()); }

  countUnuploaded() {
    return new Promise((res, rej) => {
      let n = 0;
      const c = this._store('review_log').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return res(n);
        if (cur.value.uploaded === false) n++;
        cur.continue();
      };
      c.onerror = () => rej(c.error);
    });
  }

  putPack(p) { return this._write('packs', (tx) => { tx.objectStore('packs').put({ name: p.name, blob: p.blob, idx: p.idx, sha256: p.sha256 }); }); }
  async getPack(name) { return (await wrap(this._store('packs').get(name))) || null; }
  packNames() { return wrap(this._store('packs').getAllKeys()); }

  async getSentence(id) { return (await wrap(this._store('sentences').get(id))) || null; }
  putSentences(list) { return this._write('sentences', (tx) => { const s = tx.objectStore('sentences'); for (const x of list) s.put(x); }); }
  allSentences() { return wrap(this._store('sentences').getAll()); }
  sentencesForItem(itemId) { return wrap(this._store('sentences').index('item_id').getAll(itemId)); }

  async getRunway() {
    const r = await wrap(this._store('runway').get('current'));
    return r ? r.value : null;
  }
  putRunway(value) { return this._write('runway', (tx) => { tx.objectStore('runway').put({ key: 'current', value }); }); }

  putDelta(d) {
    return this._write(['deltas', 'cards'], (tx) => {
      const deltas = tx.objectStore('deltas');
      const cards = tx.objectStore('cards');
      const od = deltas.get(d.card_id);
      od.onsuccess = () => {
        const best = !od.result || d.state_t > od.result.state_t ? d : od.result;
        deltas.put(best);
        const oc = cards.get(d.card_id);
        oc.onsuccess = () => {
          const card = mergeDelta(oc.result, best);
          if (card) cards.put(card);
        };
      };
    });
  }
  allDeltas() { return wrap(this._store('deltas').getAll()); }

  putOutbox(e) { return this._write('outbox', (tx) => { tx.objectStore('outbox').put(e); }); }
  allOutbox() { return wrap(this._store('outbox').getAll()); }
  deleteOutbox(path) { return this._write('outbox', (tx) => { tx.objectStore('outbox').delete(path); }); }

  updateOutbox(e) {
    return this._write('outbox', (tx) => {
      const s = tx.objectStore('outbox');
      const g = s.getKey(e.path);
      g.onsuccess = () => { if (g.result !== undefined) s.put(e); };
    });
  }

  purgeIntake(intakeId, ev = null) {
    return this._write(['events', 'outbox'], (tx) => {
      const events = tx.objectStore('events');
      events.delete(intakeId);
      if (ev) events.add(ev);
      const c = tx.objectStore('outbox').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        if ((cur.value.row_ids || []).includes(intakeId)) cur.delete();
        cur.continue();
      };
    }, { durability: 'strict' });
  }

  // inside a transaction over review_log and events: merge `patch` into whichever store holds each id
  _mark(tx, ids, patch, only = () => true) {
    for (const id of ids) {
      for (const name of ['review_log', 'events']) {
        const s = tx.objectStore(name);
        const g = s.get(id);
        g.onsuccess = () => { if (g.result && only(g.result)) s.put({ ...g.result, ...patch }); };
      }
    }
  }
  markQueued(ids, path) { return this._write(['review_log', 'events'], (tx) => this._mark(tx, ids, { queued_in: path })); }
  markUploaded(ids) { return this._write(['review_log', 'events'], (tx) => this._mark(tx, ids, { uploaded: true })); }
  commitOutbox(entry) {
    return this._write(['outbox', 'review_log', 'events'], (tx) => {
      tx.objectStore('outbox').put(entry);
      this._mark(tx, entry.row_ids || [], { queued_in: entry.path });
    }, { durability: 'strict' });
  }
  completeOutbox(path, ids) {
    return this._write(['outbox', 'review_log', 'events'], (tx) => {
      tx.objectStore('outbox').delete(path);
      this._mark(tx, ids, { uploaded: true }, (x) => x.queued_in === path);
    }, { durability: 'strict' });
  }
  resetUploadState() {
    return this._write(['outbox', 'review_log', 'events'], (tx) => {
      tx.objectStore('outbox').clear();
      for (const name of ['review_log', 'events']) {
        const c = tx.objectStore(name).openCursor();
        c.onsuccess = () => {
          const cur = c.result;
          if (!cur) return;
          const { queued_in, ...rest } = cur.value; // eslint-disable-line no-unused-vars
          cur.update({ ...rest, uploaded: false });
          cur.continue();
        };
      }
    }, { durability: 'strict' });
  }

  unuploadedReviews() {
    return new Promise((res, rej) => {
      const out = [];
      const c = this._store('review_log').openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return res(out.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1)));
        if (cur.value.uploaded === false) out.push(cur.value);
        cur.continue();
      };
      c.onerror = () => rej(c.error);
    });
  }

  async importRows({ reviews = [], events = [] }) {
    const added = { reviews: 0, events: 0 };
    await this._write(['review_log', 'events'], (tx) => {
      const put = (name, x, make, field) => {
        const s = tx.objectStore(name);
        const g = s.get(x.id);
        g.onsuccess = () => {
          if (!g.result) added[field]++;
          s.put({ ...(g.result || make(x)), uploaded: true });
        };
      };
      // the same id can appear twice in one batch (archive + upload): count it once
      const once = (list) => new Map(list.map((x) => [x.id, x])).values();
      for (const r of once(reviews)) put('review_log', r, (v) => ({ ...v, day: dayKey(v.ts) }), 'reviews');
      for (const e of once(events)) put('events', e, (v) => v, 'events');
    });
    return added;
  }
}
