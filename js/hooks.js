// hooks.js - his own memory hook for a word (S15). Pure. API:
//   event `hook` {item_id, text}   the newest per item wins; text '' = none (deleted, or asked and left empty)
//   cleanHook(text) -> whitespace collapsed, at most HOOK_MAX characters
//   foldHooks(events) -> Map item_id -> {text, ts}
//   countMisses(reviews, hooks) -> Map item_id -> real reviews rated Again after the item's newest hook event
//   asksHook({hook, misses, missedNow}) -> boolean   no hook yet and HOOK_MISSES misses, this card's included
export const HOOK_MAX = 120;
export const HOOK_MISSES = 2;

export const cleanHook = (text) => [...String(text ?? '').replace(/\s+/g, ' ').trim()].slice(0, HOOK_MAX).join('').trim();

export function foldHooks(events = []) {
  const out = new Map();
  const sorted = events.filter((e) => e.type === 'hook' && e.payload && e.payload.item_id)
    .sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const e of sorted) out.set(e.payload.item_id, { text: cleanHook(e.payload.text), ts: e.ts });
  return out;
}

export function countMisses(reviews = [], hooks = new Map()) {
  const out = new Map();
  for (const r of reviews) {
    if (r.synthetic || r.rating !== 1 || !r.item_id) continue;
    const h = hooks.get(r.item_id);
    if (h && r.ts <= h.ts) continue;
    out.set(r.item_id, (out.get(r.item_id) || 0) + 1);
  }
  return out;
}

export const asksHook = ({ hook, misses = 0, missedNow = false }) => !(hook && hook.text)
  && misses + (missedNow ? 1 : 0) >= HOOK_MISSES;
