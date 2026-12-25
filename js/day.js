// day.js - study-day arithmetic, 04:00 America/Chicago rollover. API:
//   dayKey(ts: number) -> 'YYYY-MM-DD'     study day containing ts
//   dayStart(ts: number) -> number         epoch ms of the 04:00 Chicago instant that starts that day
//   weekday(ts: number) -> 0..6            Sunday = 0, of dayKey(ts)
// Planner check: the spec says "Chicago date of ts - 4 h". Subtracting 4 absolute hours breaks on the
// two DST days (04:00 CDT would land on the previous date), so this uses Chicago WALL-CLOCK hour < 4
// -> previous calendar date. Same result on every normal day; the DST days are 23 h / 25 h long.

const ROLL_HOUR = 4;
let fmt = null;

function parts(ts) {
  fmt ||= new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const o = {};
  for (const p of fmt.formatToParts(new Date(ts))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o; // year, month, day, hour, minute, second
}

function civil(ts) {
  const p = parts(ts);
  // wall-clock date, minus one day when before 04:00
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day - (p.hour < ROLL_HOUR ? 1 : 0)));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

export function dayKey(ts) {
  const { y, m, d } = civil(ts);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function zoneOffsetMs(ts) {
  const p = parts(ts);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000;
}

export function dayStart(ts) {
  const { y, m, d } = civil(ts);
  const wall = Date.UTC(y, m - 1, d, ROLL_HOUR, 0, 0);
  const t1 = wall - zoneOffsetMs(wall);
  return wall - zoneOffsetMs(t1);
}

export function weekday(ts) {
  const { y, m, d } = civil(ts);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
