// store.js - Store interface + MemoryStore (same semantics as IdbStore). API, all methods async:
//   init()                           open / create
//   getMeta(key) / setMeta(key, v)   getMeta returns null when absent
//   putItems(items[]) / getItem(id) / allItems() / countItems()
//   getCard(id) / putCard(card) / allCards()
//   appendReview(row)                add-only: duplicate id rejects; stores `day` = dayKey(row.ts) on the row
//   appendEvent(ev)                  add-only: duplicate id rejects
//   commitReview(row, card)          ATOMIC: review row (add-only) + card cache put; if the row id is a duplicate the
//                                    promise rejects and the card is left unchanged. IdbStore: ONE strict readwrite
//                                    transaction over ['review_log','cards']. This is the hot-path write (design 7.1).
//   commitIntroduce(event, card)     same for an introduce event + its new card (['events','cards'])
//   commitBatch({rows?, events?, cards?})   ATOMIC: review rows and events (add-only) + card puts; any duplicate id
//                                    rejects the whole batch (seeding, probable outcomes, tone-trial batches)
//   allTagStats() / putTagStats(list)       tag_stats by tag; put REPLACES the whole table (it is recomputed)
//   reviewsByDay(dayKey) / allReviews() / reviewsForCard(card_id)   (ts asc)
//   eventsByType(type) / allEvents()                                 (ts asc)
//   countUnuploaded()                rows with uploaded === false
//   putPack({name, blob, idx, sha256}) / getPack(name) / packNames()
// S5 (sync):
//   getSentence(id) / putSentences(list) / allSentences()
// S7:
//   sentencesForItem(item_id)        sentences of one item (IdbStore: index 'item_id'), tombstoned ones included
//   getRunway() / putRunway(runway)  one record {built_at, items:[{id, day}]}; put replaces it; get is null when none
//   putDelta(d) / allDeltas()        one delta per card_id, the largest state_t wins; ATOMICALLY merges it into the card
//                                    cache when its state_t is larger (an unknown card is created from it)
//   putOutbox(e) / allOutbox() / deleteOutbox(path)
//   updateOutbox(e)                  put only if e.path is still queued (a purge may have removed it mid-drain)
//   purgeIntake(intakeId, event?)    ATOMIC (S8): the intake event is deleted, every outbox entry carrying it too,
//                                    and `event` (the purge event, add-only) is written when given
//   commitOutbox(entry)              ATOMIC: outbox put + `queued_in` = entry.path on rows/events in entry.row_ids
//   completeOutbox(path, rowIds)     ATOMIC: outbox delete + those rows/events still queued_in = path marked
//                                    uploaded = true (a row re-queued by resetUploadState() is left alone)
//   resetUploadState()               ATOMIC: every outbox entry deleted; every review row and event gets
//                                    uploaded = false and loses queued_in (new repo or new key)
//   markQueued(rowIds, path) / markUploaded(rowIds)   ids may name review rows or events
//   unuploadedReviews()              rows with uploaded === false (ts asc)
//   importRows({reviews, events})    -> {reviews, events} newly added; all of them end up uploaded = true (restore)
// Reads return deep copies; writes store deep copies (callers cannot mutate stored data).
// Added beyond the spec: packNames() (PackAudio needs to list packs).
import { dayKey } from './day.js';
import { foldCards } from './fold.js';

// The card after a bundle delta: null when nothing changes. Shared by both stores.
export function mergeDelta(card, d) {
  if (!card) return foldCards({ deltas: [d] }).get(d.card_id);
  if (!(d.state_t > card.state_t)) return null;
  return { ...card, state: structuredClone(d.state), state_t: d.state_t };
}

function clone(v) {
  return v === undefined ? undefined : structuredClone(v);
}

function dupError(what, id) {
  const e = new Error(`duplicate ${what} id: ${id}`);
  e.name = 'ConstraintError';
  return e;
}

export class MemoryStore {
  constructor() {
    this.meta = new Map(); this.items = new Map(); this.cards = new Map();
    this.reviews = new Map(); this.events = new Map(); this.packs = new Map();
    this.runway = null; this.sentences = new Map(); this.deltas = new Map(); this.outbox = new Map(); this.tagStats = new Map();
  }

  async init() { return this; }

  async getMeta(key) { return this.meta.has(key) ? clone(this.meta.get(key)) : null; }
  async setMeta(key, v) { this.meta.set(key, clone(v)); }

  async putItems(items) { for (const i of items) this.items.set(i.id, clone(i)); }
  async getItem(id) { return this.items.has(id) ? clone(this.items.get(id)) : null; }
  async allItems() { return [...this.items.values()].map(clone); }
  async countItems() { return this.items.size; }

  async getCard(id) { return this.cards.has(id) ? clone(this.cards.get(id)) : null; }
  async putCard(card) { this.cards.set(card.id, clone(card)); }
  async allCards() { return [...this.cards.values()].map(clone); }

  async appendReview(row) {
    if (this.reviews.has(row.id)) throw dupError('review', row.id);
    this.reviews.set(row.id, { ...clone(row), day: dayKey(row.ts) });
  }
  async appendEvent(ev) {
    if (this.events.has(ev.id)) throw dupError('event', ev.id);
    this.events.set(ev.id, clone(ev));
  }

  async commitReview(row, card) {
    if (this.reviews.has(row.id)) throw dupError('review', row.id); // check first: all-or-nothing
    this.reviews.set(row.id, { ...clone(row), day: dayKey(row.ts) });
    this.cards.set(card.id, clone(card));
  }
  async commitIntroduce(ev, card) {
    if (this.events.has(ev.id)) throw dupError('event', ev.id);
    this.events.set(ev.id, clone(ev));
    this.cards.set(card.id, clone(card));
  }

  async commitBatch({ rows = [], events = [], cards = [] }) {
    const once = (list, map, what) => { // check everything first: all-or-nothing
      const seen = new Set();
      for (const x of list) {
        if (map.has(x.id) || seen.has(x.id)) throw dupError(what, x.id);
        seen.add(x.id);
      }
    };
    once(rows, this.reviews, 'review');
    once(events, this.events, 'event');
    for (const r of rows) this.reviews.set(r.id, { ...clone(r), day: dayKey(r.ts) });
    for (const e of events) this.events.set(e.id, clone(e));
    for (const c of cards) this.cards.set(c.id, clone(c));
  }

  async allTagStats() { return [...this.tagStats.values()].sort((a, b) => (a.tag < b.tag ? -1 : 1)).map(clone); }
  async putTagStats(list) { this.tagStats = new Map(list.map((x) => [x.tag, clone(x)])); }

  _sortedReviews() { return [...this.reviews.values()].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1)); }
  async reviewsByDay(day) { return this._sortedReviews().filter((r) => r.day === day).map(clone); }
  async allReviews() { return this._sortedReviews().map(clone); }
  async reviewsForCard(cardId) { return this._sortedReviews().filter((r) => r.card_id === cardId).map(clone); }

  _sortedEvents() { return [...this.events.values()].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1)); }
  async eventsByType(type) { return this._sortedEvents().filter((e) => e.type === type).map(clone); }
  async allEvents() { return this._sortedEvents().map(clone); }

  async countUnuploaded() {
    let n = 0;
    for (const r of this.reviews.values()) if (r.uploaded === false) n++;
    return n;
  }

  async putPack(p) {
    // Blobs are immutable, so keep the reference instead of cloning.
    this.packs.set(p.name, { name: p.name, blob: p.blob, idx: clone(p.idx), sha256: p.sha256 });
  }
  async getPack(name) {
    const p = this.packs.get(name);
    return p ? { name: p.name, blob: p.blob, idx: clone(p.idx), sha256: p.sha256 } : null;
  }
  async packNames() { return [...this.packs.keys()]; }

  async getSentence(id) { return this.sentences.has(id) ? clone(this.sentences.get(id)) : null; }
  async putSentences(list) { for (const x of list) this.sentences.set(x.id, clone(x)); }
  async allSentences() { return [...this.sentences.values()].map(clone); }
  async sentencesForItem(itemId) { return [...this.sentences.values()].filter((x) => x.item_id === itemId).map(clone); }

  async getRunway() { return clone(this.runway); }
  async putRunway(runway) { this.runway = clone(runway); }

  async putDelta(d) {
    const old = this.deltas.get(d.card_id);
    const best = !old || d.state_t > old.state_t ? clone(d) : old;
    this.deltas.set(d.card_id, best);
    const card = mergeDelta(this.cards.get(d.card_id), best);
    if (card) this.cards.set(card.id, clone(card));
  }
  async allDeltas() { return [...this.deltas.values()].map(clone); }

  async putOutbox(e) { this.outbox.set(e.path, clone(e)); }
  async allOutbox() { return [...this.outbox.values()].map(clone); }
  async deleteOutbox(path) { this.outbox.delete(path); }
  async updateOutbox(e) { if (this.outbox.has(e.path)) this.outbox.set(e.path, clone(e)); }

  async purgeIntake(intakeId, ev = null) {
    if (ev && this.events.has(ev.id)) throw dupError('event', ev.id);
    this.events.delete(intakeId);
    for (const [path, e] of this.outbox) if ((e.row_ids || []).includes(intakeId)) this.outbox.delete(path);
    if (ev) this.events.set(ev.id, clone(ev));
  }

  _mark(ids, patch, only = () => true) {
    for (const id of ids) {
      for (const map of [this.reviews, this.events]) if (map.has(id) && only(map.get(id))) Object.assign(map.get(id), patch);
    }
  }
  async markQueued(ids, path) { this._mark(ids, { queued_in: path }); }
  async markUploaded(ids) { this._mark(ids, { uploaded: true }); }
  async commitOutbox(entry) {
    this.outbox.set(entry.path, clone(entry));
    this._mark(entry.row_ids || [], { queued_in: entry.path });
  }
  async completeOutbox(path, ids) {
    this.outbox.delete(path);
    this._mark(ids, { uploaded: true }, (x) => x.queued_in === path);
  }
  async resetUploadState() {
    this.outbox.clear();
    for (const map of [this.reviews, this.events]) {
      for (const x of map.values()) { delete x.queued_in; x.uploaded = false; }
    }
  }

  async unuploadedReviews() { return this._sortedReviews().filter((r) => r.uploaded === false).map(clone); }

  async importRows({ reviews = [], events = [] }) {
    const added = { reviews: 0, events: 0 };
    for (const r of reviews) {
      if (!this.reviews.has(r.id)) { this.reviews.set(r.id, { ...clone(r), day: dayKey(r.ts) }); added.reviews++; }
      this.reviews.get(r.id).uploaded = true;
    }
    for (const e of events) {
      if (!this.events.has(e.id)) { this.events.set(e.id, clone(e)); added.events++; }
      this.events.get(e.id).uploaded = true;
    }
    return added;
  }
}
