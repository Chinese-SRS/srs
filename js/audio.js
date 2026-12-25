// audio.js - clip URLs and playback. API:
//   new DevAudio(base?)      .url(clipId) -> new URL('../audio/<clipId>.mp3', base).href, base = the page URL
//                            (default location.href; served under /app/ this is the dev server's /audio/...).
//                            With no page location (node) it falls back to '/audio/<clipId>.mp3'. DevAudio.url static = the fallback.
//   new PackAudio(store)     .init() -> Promise<number clips indexed>; .url(clipId) -> blob URL | null (cached, sync);
//                            .has(clipId); .preload(clipIds) -> number created; .verify(clipId) -> Promise<boolean>
//                            (sha1 of the slice vs idx[2]); .revokeAll()
//   Both: .drop(clipIds)     purged clips (meta `purged_clips`): url() stays null and the pack index entry leaves
//                            memory. PackAudio.init() applies the stored list itself.
//   playbackSession()        iOS: play with the silent switch on (navigator.audioSession); no-op elsewhere
//   new Player(audioEl)      .play(url) -> Promise (call inside the tap handler; sets src and calls play() synchronously;
//                            a null/undefined/empty url does nothing);
//                            .playSequence(urls) chains on 'ended'; .stop(); .playing
// Pack idx format (srs.py pack): {clip_id: [off, len, sha1, raw_sha1?]}.
import { sha1hex } from './util.js';

export class DevAudio {
  static url(clipId) { return clipId ? `/audio/${clipId}.mp3` : null; }
  constructor(base = (globalThis.location && globalThis.location.href) || null) { this.base = base; this.purged = new Set(); }
  drop(clipIds) { for (const id of clipIds) if (id) this.purged.add(id); }
  url(clipId) {
    if (!clipId || this.purged.has(clipId)) return null;
    return this.base ? new URL(`../audio/${clipId}.mp3`, this.base).href : DevAudio.url(clipId);
  }
}

export class PackAudio {
  constructor(store) {
    this.store = store; this.clipPack = new Map(); this.packs = new Map(); this.urls = new Map();
  }

  async init() {
    this.clipPack.clear(); this.packs.clear();
    for (const name of await this.store.packNames()) {
      const pack = await this.store.getPack(name);
      if (!pack) continue;
      this.packs.set(name, pack);
      for (const id of Object.keys(pack.idx)) this.clipPack.set(id, name);
    }
    this.drop((await this.store.getMeta('purged_clips')) || []);
    return this.clipPack.size;
  }

  has(clipId) { return this.clipPack.has(clipId); }

  drop(clipIds) {
    for (const id of clipIds) {
      const name = this.clipPack.get(id);
      if (!name) continue;
      delete this.packs.get(name).idx[id];
      this.clipPack.delete(id);
      if (this.urls.has(id)) URL.revokeObjectURL(this.urls.get(id));
      this.urls.delete(id);
    }
  }

  _slice(clipId) {
    const name = this.clipPack.get(clipId);
    if (!name) return null;
    const pack = this.packs.get(name);
    const [off, len] = pack.idx[clipId];
    return pack.blob.slice(off, off + len, 'audio/mpeg');
  }

  url(clipId) {
    if (!clipId) return null;
    let u = this.urls.get(clipId);
    if (!u) {
      const b = this._slice(clipId);
      if (!b) return null;
      u = URL.createObjectURL(b);
      this.urls.set(clipId, u);
    }
    return u;
  }

  preload(clipIds) {
    let n = 0;
    for (const id of clipIds) if (id && !this.urls.has(id) && this.url(id)) n++;
    return n;
  }

  async verify(clipId) {
    const b = this._slice(clipId);
    if (!b) return false;
    const want = this.packs.get(this.clipPack.get(clipId)).idx[clipId][2];
    return (await sha1hex(await b.arrayBuffer())) === want;
  }

  revokeAll() {
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
  }
}

export function playbackSession() {
  try {
    const s = globalThis.navigator && globalThis.navigator.audioSession;
    if (s && s.type !== 'playback') s.type = 'playback';
  } catch (_) { /* the clip still plays, only the silent switch applies */ }
}

export class Player {
  constructor(el) {
    this.el = el; this.queue = []; this.playing = false;
    this._onEnded = () => this._next();
    el.addEventListener('ended', this._onEnded);
  }

  _start(url) {
    playbackSession(); // the first call is inside the first tap, before anything makes sound
    this.el.src = url;
    this.playing = true;
    const p = this.el.play();
    // autoplay refusals must not surface as unhandled rejections
    return p && p.catch ? p.catch(() => { this.playing = false; }) : Promise.resolve();
  }

  play(url) {
    if (!url) return Promise.resolve(); // nothing to play (missing clip): no error, current clip untouched
    this.queue = [];
    return this._start(url);
  }

  playSequence(urls) {
    const list = urls.filter(Boolean);
    if (!list.length) return Promise.resolve();
    this.queue = list.slice(1);
    return this._start(list[0]);
  }

  _next() {
    if (this.queue.length) this._start(this.queue.shift());
    else this.playing = false;
  }

  stop() {
    this.queue = []; this.playing = false;
    if (this.el.pause) this.el.pause();
  }
}
