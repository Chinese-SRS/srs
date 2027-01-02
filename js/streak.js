// streak.js - days in a row with any practice (real reviews or tone trials). Display only. API:
//   streak(stamps: number[], now) -> {n, today: bool, week: [{label, on, today}]}   week = Monday..Sunday of this week
// A day runs 04:00 to 04:00 (day.js). Today not studied yet does not break it: n then counts up to yesterday.
import { dayKey, dayStart, weekday } from './day.js';

const shift = (key, by) => new Date(Date.parse(key + 'T00:00:00Z') + by * 86400000).toISOString().slice(0, 10);

export function streak(stamps, now) {
  const days = new Set();
  let start = Infinity;
  for (const ts of [...stamps].sort((a, b) => b - a)) { // newest first: one date lookup per day, not per review
    if (ts >= start) continue;
    start = dayStart(ts);
    days.add(dayKey(ts));
  }
  const today = dayKey(now);
  let n = 0;
  for (let d = days.has(today) ? today : shift(today, -1); days.has(d); d = shift(d, -1)) n++;
  const monday = shift(today, -((weekday(now) + 6) % 7));
  const week = [...'MTWTFSS'].map((label, i) => {
    const d = shift(monday, i);
    return { label, on: days.has(d), today: d === today };
  });
  return { n, today: days.has(today), week };
}
