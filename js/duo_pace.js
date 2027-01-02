// duo_pace.js - Duolingo units against the plan "score 60 (early B1) by Mar 31" (James 2027-01-02). Display only. API:
//   duoScore(done) -> Duolingo Score after `done` finished units (the course path read on 2027-01-02)
//   duoPace(duo, now) -> null | {score, goal, left, by, today, behind, day, late, finished, doneToday}
// The plan: 1 unit on a weekday, 2 on Saturday and Sunday, from 16 finished units on the morning of Jan 2.
// `behind` compares duo.units_done with the plan through duo.day (> 0 behind, < 0 ahead); read today, today's own units
// count as still to do instead.
import { dayKey } from './day.js';

export const PACE = { start: '2027-01-02', from: 16, units: 130, goal: 60, by: '2027-03-31' };

const DAY = 86400000;
const at = (day) => Date.parse(`${day}T00:00:00Z`);
const quota = (t) => ([0, 6].includes(new Date(t).getUTCDay()) ? 2 : 1);

export function duoScore(done) {
  if (done < 10) return null; // section 1 has no even steps
  if (done < 40) return 10 + Math.floor((done - 10) / 3);
  if (done < 70) return 20 + Math.floor((done - 40) / 3);
  return Math.min(PACE.goal, 30 + Math.floor((done - 70) / 2));
}

function planned(day) { // units the plan has finished by the end of `day`
  let n = PACE.from;
  for (let t = at(PACE.start); t <= at(day) && n < PACE.units; t += DAY) n += quota(t);
  return Math.min(n, PACE.units);
}

export function duoPace(duo, now) {
  const done = duo && duo.units_done;
  if (!Number.isInteger(done) || done < 10 || !/^\d{4}-\d\d-\d\d$/.test(duo.day || '')) return null;
  const today = dayKey(now);
  const left = Math.max(0, PACE.units - done);
  const most = quota(at(today));
  const have = Math.min(done, PACE.units);
  const out = {
    score: duoScore(done), goal: PACE.goal, left, by: PACE.by, late: today > PACE.by, day: duo.day, finished: left === 0,
    today: Math.min(left, most), behind: duo.day < PACE.start ? 0 : planned(duo.day) - have, doneToday: false,
  };
  if (duo.day < today || today < PACE.start) return out;
  // read today (or after midnight, before 04:00): what is open of today's units is still to do, not behind
  const open = planned(today) - have;
  const share = planned(today) - planned(new Date(at(today) - DAY).toISOString().slice(0, 10));
  out.behind = open > 0 ? Math.max(0, open - share) : open;
  out.today = Math.max(0, Math.min(open, most));
  out.doneToday = open <= 0;
  return out;
}
