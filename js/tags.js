// tags.js - tag evidence and weakness, the full design 8.3 model (S9). Pure except the store readers and writers.
// Evidence routing:
//   tone.* / init.* / final.*   tone-block and placement trials, L2 tone-choice picks (l2Evidence), intake mentions.
//                               Never ordinary L1 / L3 reviews.
//   grammar.*                   reviews of `g:` items, L3 reviews whose sentence has that grammar tag on its target_span,
//                               reviews of correction items, intake mentions
//   lex.*                       the item's own reviews (the target); no other tag of the sentence ever gets anything
// API:
//   normTone(t) -> 0..4                      neutral is 0 (5 is accepted as neutral)
//   toneTags(syl[{s,t}]) -> string[]         tone.single.<t> of every syllable + tone.pair of every adjacent pair
//   itemTags(word) -> Set                    toneTags(word.syl) + the word's own tone.*/init.*/final.* tags
//   trialTags(syl, contrast, wrong[], only?) -> {tags, fail_tags}
//        contrast 'init.*'|'final.*': the trial is evidence for that tag only; otherwise tone evidence. A tag fails when a
//        misidentified syllable belongs to it. `only` (pair trials: syl_index) limits the evidence to that syllable's
//        tone.single and the adjacent tone.pair tags, the only part of the word the trial tested.
//   createTagState() -> Map;  applyTrial(state, payload, ts)     one tone_trial payload (the only evidence there is)
//   reviewExposures(reviews, items, sentences?) -> [{ts, id, tags, fail}]   the routing above for review rows (not
//        synthetic), with design 8.3's fail weight: Again 1, Hard 0.3, Good/Easy 0. `items` should have ff_reject applied.
//   l2Evidence(item, picked[{t}]) -> {context:'l2', item_id, wrong_syllables, tags, fail_tags}
//        scored against the spoken tones (item.spoken_syl, else item.syl); a syllable whose tone sandhi changed is never
//        a fail. Tags are the citation tags of item.syl. The result is a `tone_trial` payload: S10 writes it as such an
//        event (adding `voice`), and the trial replay below counts it.
//   focusTags(list) -> the 2 weak tags with the highest score
//   computeTagStats(toneTrialEvents, {mentions?, exposures?, now?}) -> {state, list}   replays trials, exposures and the
//        intake mentions [{tag, ts, sev, top}] (intake.mentions) as ONE time-ordered stream, so weak-exit hysteresis
//        holds. At each step a mention adds m = sev_w * 2^(-age_days/10) * (top ? 2 : 1), age as of that step (and as of
//        `now` at the end), to both N and F, outside the 40-exposure window; one with m < 0.1 is not in n_raw / fail_rate
//   statsList(state) -> [{tag, recent, block, total, changed, single, weak, status:'weak'|'emerging'|null, score, n_raw, fail_rate}]
//        `weak` = the weak state before the 5-tag cap; `block` = last 20 tone-block trials (tone exit rule)
//   weakSet(list) -> Set of tags with status weak or emerging;  singleSet(list) -> Set of tags in single-voice mode
//   storedMentions(store) -> Promise<mentions>   from the intake events and meta `tag_events` (laptop rows)
//   storedExposures(store) -> Promise<exposures>   reviewExposures of the stored log
//   refreshTagStats(store, now?) -> Promise<list>  recomputes from trials, mentions and exposures; writes IDB tag_stats
//        and meta `focus_tags` (session.start reads it for the queue)
//   snapshotTagStats(store, list, {now?, device?, rand?}) -> Promise<event|null>   the snapshot the laptop coach reads,
//        at most one per study day unless a status or the focus changed:
//        event type 'tag_stats', payload {day, focus:[tag], tags:[{tag, status:'weak'|'emerging', weak_raw, score, n_raw,
//        fail_rate}]}; weak_raw = weak ignoring the 5-tag cap (status and focus keep the cap)

import { mentions as mentionList, isCorrection } from './intake.js';
import { foldStatus, applyStatus } from './fold.js';
import { dayKey } from './day.js';
import { uuidv7, defaultRand } from './util.js';

export const WINDOW = 40;
export const DECAY = 0.95;
export const BLOCK_WINDOW = 20;
export const MAX_WEAK = 5;
export const FOCUS_N = 2;
export const MIN_MENTION = 0.1; // a mention decayed below this no longer counts as an exposure

export function normTone(t) { return t >= 1 && t <= 4 ? t : 0; }

export function toneTags(syl = []) {
  const out = new Set();
  syl.forEach((x, i) => {
    out.add(`tone.single.${normTone(x.t)}`);
    if (i + 1 < syl.length) out.add(`tone.pair.${normTone(x.t)}-${normTone(syl[i + 1].t)}`);
  });
  return [...out];
}

export function itemTags(word) {
  const out = new Set(toneTags(word.syl || []));
  for (const t of word.tags || []) if (/^(tone|init|final)\./.test(t)) out.add(t);
  return out;
}

// the tags one syllable belongs to
function sylTags(syl, i) {
  if (!syl[i]) return [];
  const out = [`tone.single.${normTone(syl[i].t)}`];
  if (i + 1 < syl.length) out.push(`tone.pair.${normTone(syl[i].t)}-${normTone(syl[i + 1].t)}`);
  if (i > 0) out.push(`tone.pair.${normTone(syl[i - 1].t)}-${normTone(syl[i].t)}`);
  return out;
}

export function trialTags(syl, contrast, wrong = [], only = null) {
  if (contrast && /^(init|final)\./.test(contrast)) {
    return { tags: [contrast], fail_tags: wrong.length ? [contrast] : [] };
  }
  const tags = only == null ? toneTags(syl) : [...new Set(sylTags(syl, only))];
  const fail = new Set(wrong.flatMap((i) => sylTags(syl, i)));
  return { tags, fail_tags: tags.filter((t) => fail.has(t)) };
}

export function createTagState() { return new Map(); }

// fail is a weight: 0 or 1 for a trial, 0.3 for a Hard review
const accuracy = (list) => (list.length ? 1 - list.reduce((a, x) => a + x.fail, 0) / list.length : 0);
const FAIL_WEIGHT = { 1: 1, 2: 0.3 };

const SEV_W = { 1: 0.5, 2: 1.0, 3: 1.5 };
export const mentionWeight = (m, now) => (SEV_W[m.sev] ?? 1) * 2 ** (-Math.max(0, now - m.ts) / 86400000 / 10) * (m.top ? 2 : 1);

function score(recent, mentioned = []) {
  let n = 0; let f = 0; let w = 1;
  for (const m of mentioned) { n += m; f += m; }
  for (let i = recent.length - 1; i >= 0; i--) { n += w; f += w * recent[i].fail; w *= DECAY; }
  return (f + 2) / (n + 10);
}

// t = the replay step the tag is evaluated at (mentions are weighted by their age then)
function update(r, t) {
  // Planner check: a mention counts as one failed exposure for n_raw and the raw fail rate (design 8.3 lists it as
  // evidence); it takes no rank in the 0.95^rank weighting.
  if (r.said) r.mentions = r.said.map((m) => mentionWeight(m, t));
  const k = (r.mentions || []).filter((m) => m >= MIN_MENTION).length;
  r.n_raw = r.recent.length + k;
  r.fail_rate = r.n_raw ? 1 - (accuracy(r.recent) * r.recent.length) / r.n_raw : 0;
  r.score = score(r.recent, r.mentions);

  // weak: entry, and exit with hysteresis
  if (!r.weak) r.weak = r.score >= 0.25 && r.n_raw >= 8;
  else if (r.score < 0.18) {
    if (!r.tag.startsWith('tone.')) r.weak = false;
    else {
      const last = r.block; // its own buffer: other trials must not push block trials out
      if (last.length >= 20 && accuracy(last) >= 0.85 && new Set(last.map((x) => x.voice)).size >= 3) r.weak = false;
    }
  }

  // single-voice fallback: below 65% over 30 trials in; 80% over 20 out. Only trials since the last switch count.
  const since = r.total - r.changed;
  if (!r.single && since >= 30 && accuracy(r.recent.slice(-30)) < 0.65) { r.single = true; r.changed = r.total; }
  else if (r.single && since >= 20 && accuracy(r.recent.slice(-20)) >= 0.8) { r.single = false; r.changed = r.total; }
}

export function applyTrial(state, p, ts) {
  if (p.retry) return; // S21: asked again right after the answer was shown
  const failed = new Set(p.fail_tags || []);
  for (const tag of p.tags || []) {
    if (!/^(tone|init|final)\./.test(tag)) continue;
    let r = state.get(tag);
    if (!r) { r = blank(tag); state.set(tag, r); }
    const x = { ts, fail: failed.has(tag) ? 1 : 0, voice: p.voice, block: p.context === 'block' };
    r.recent.push(x);
    if (r.recent.length > WINDOW) r.recent.shift();
    if (x.block) { r.block.push(x); if (r.block.length > BLOCK_WINDOW) r.block.shift(); }
    r.total++;
    update(r, ts);
  }
}

// Planner check: ordinary L1 / L3 reviews give the target item's lex.* tags a rating-weighted exposure; its grammar.*
// tags get nothing unless it is a `g:` or correction item (design 8.3 lists only those sources for grammar).
// Planner check: an L3 cloze "targets the grammar span" when the sentence tag's span equals its target_span.
function ownTags(item) {
  const grammar = isCorrection(item) || item.id.startsWith('g:');
  const out = (item.tags || []).filter((t) => t.startsWith('lex.') || (grammar && t.startsWith('grammar.')));
  if (item.id.startsWith('g:') && !out.some((t) => t.startsWith('grammar.'))) out.push(`grammar.${item.id.slice(2).split('@')[0]}`);
  return out;
}

const sameSpan = (a, b) => Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];

export function reviewExposures(reviews, items, sentences = []) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const sent = new Map(sentences.map((s) => [s.id, s]));
  const out = [];
  for (const r of reviews) {
    const item = byId.get(r.item_id);
    if (r.synthetic || !item) continue;
    const tags = new Set(ownTags(item));
    const s = r.type === 'L3' ? sent.get(r.sentence_id) : null;
    for (const g of (s && s.tags) || []) {
      if (g.tag && g.tag.startsWith('grammar.') && sameSpan(g.span, s.target_span)) tags.add(g.tag);
    }
    if (tags.size) out.push({ ts: r.ts, id: r.id, tags: [...tags], fail: FAIL_WEIGHT[r.rating] || 0 });
  }
  return out;
}

export function l2Evidence(item, picked) {
  const cite = item.syl;
  const spoken = item.spoken_syl && item.spoken_syl.length === cite.length ? item.spoken_syl : cite;
  const wrong = cite.map((x, i) => i).filter((i) => picked[i]
    && normTone(spoken[i].t) === normTone(cite[i].t) // changed by sandhi: never a fail
    && normTone(picked[i].t) !== normTone(spoken[i].t));
  return { context: 'l2', item_id: item.id, wrong_syllables: wrong, ...trialTags(cite, null, wrong) };
}

export function focusTags(list) {
  return list.filter((r) => r.status === 'weak').sort((a, b) => b.score - a.score || (a.tag < b.tag ? -1 : 1))
    .slice(0, FOCUS_N).map((r) => r.tag);
}

function applyExposure(state, x) {
  for (const tag of x.tags) {
    let r = state.get(tag);
    if (!r) { r = blank(tag); state.set(tag, r); }
    r.recent.push({ ts: x.ts, fail: x.fail });
    if (r.recent.length > WINDOW) r.recent.shift();
    r.total++;
    update(r, x.ts);
  }
}

function applyMention(state, m) {
  let r = state.get(m.tag);
  if (!r) { r = blank(m.tag); state.set(m.tag, r); }
  (r.said ||= []).push(m);
  update(r, m.ts);
}

export function statsList(state) {
  const list = [...state.values()].map((r) => ({ ...r, recent: r.recent.slice(), block: r.block.slice(), status: null }));
  const weak = list.filter((r) => r.weak).sort((a, b) => b.score - a.score || (a.tag < b.tag ? -1 : 1));
  weak.forEach((r, i) => { r.status = i < MAX_WEAK ? 'weak' : 'emerging'; }); // cap of 5 weak tags
  for (const r of list) if (!r.status && r.n_raw >= 4 && r.fail_rate > 0.4) r.status = 'emerging';
  return list.sort((a, b) => (a.tag < b.tag ? -1 : 1));
}

const blank = (tag) => ({ tag, recent: [], block: [], total: 0, changed: 0, single: false, weak: false });

export function computeTagStats(events = [], { mentions = [], exposures = [], now = Date.now() } = {}) {
  const state = createTagState();
  const steps = [
    ...events.filter((e) => e.type === 'tone_trial').map((e) => ({ ts: e.ts, id: e.id, run: () => applyTrial(state, e.payload, e.ts) })),
    ...exposures.map((x) => ({ ts: x.ts, id: x.id, run: () => applyExposure(state, x) })),
    ...mentions.map((m) => ({ ts: m.ts, id: '', run: () => applyMention(state, m) })),
  ].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const s of steps) s.run();
  for (const r of state.values()) if (r.said) update(r, now); // mentions keep decaying after the last step
  return { state, list: statsList(state) };
}

export function weakSet(list) { return new Set(list.filter((r) => r.status).map((r) => r.tag)); }
export function singleSet(list) { return new Set(list.filter((r) => r.single).map((r) => r.tag)); }

export async function storedMentions(store) {
  return mentionList(await store.eventsByType('intake'), (await store.getMeta('tag_events')) || []);
}

export async function storedExposures(store) {
  const folded = foldStatus(await store.eventsByType('ff_reject'));
  const items = (await store.allItems()).map((x) => applyStatus(x, folded.get(x.id)));
  return reviewExposures(await store.allReviews(), items, await store.allSentences());
}

export async function refreshTagStats(store, now = Date.now()) {
  const { list } = computeTagStats(await store.eventsByType('tone_trial'), {
    mentions: await storedMentions(store), exposures: await storedExposures(store), now,
  });
  await store.putTagStats(list);
  await store.setMeta('focus_tags', focusTags(list));
  return list;
}

const round3 = (x) => Math.round(x * 1000) / 1000;

export async function snapshotTagStats(store, list, { now = Date.now(), device = 'phone', rand = defaultRand } = {}) {
  if (!list.length) return null;
  const focus = focusTags(list);
  const tags = list.filter((r) => r.status)
    .map((r) => ({
      tag: r.tag, status: r.status, weak_raw: !!r.weak, score: round3(r.score), n_raw: r.n_raw, fail_rate: round3(r.fail_rate),
    }));
  const day = dayKey(now);
  const sig = JSON.stringify([day, focus, tags.map((t) => [t.tag, t.status, t.weak_raw])]);
  if (sig === await store.getMeta('tag_snapshot_sig')) return null;
  const ev = { id: uuidv7(now, rand), device, ts: now, type: 'tag_stats', payload: { day, focus, tags } };
  await store.appendEvent(ev);
  await store.setMeta('tag_snapshot_sig', sig);
  return ev;
}
