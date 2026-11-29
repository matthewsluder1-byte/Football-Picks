// Correct / max-possible counts and pick locks.
import { HIDDEN, NONE } from './parser.js';
import { isTeam } from './merge.js';

/** Winner abbreviation, 'TIE', 'VOID' (postponed/canceled: counts for nobody), or null if not final. */
export function gameResult(ev) {
  if (!ev || ev.state !== 'post') return null;
  if (!ev.completed) return 'VOID';
  if (ev.away.score === ev.home.score) return 'TIE';
  return ev.away.score > ev.home.score ? ev.away.abbr : ev.home.abbr;
}

// The pool runs on Central time: its menu says "Picks Deadline: Sunday 12:00 PM - Central Standard Time".
const POOL_TZ = 'America/Chicago';

function poolParts(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: POOL_TZ, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, wd: p.weekday, h: +p.hour };
}

/** UTC ms for 12:00 noon Central time on the given Central calendar date (CDT = UTC-5, CST = UTC-6). */
export function poolNoon(y, m, d) {
  for (const off of [5, 6]) {
    const t = Date.UTC(y, m - 1, d, 12 + off);
    if (poolParts(t).h === 12) return t;
  }
  return Date.UTC(y, m - 1, d, 18);
}

/**
 * Pool rule: Thursday/Friday/Saturday games lock at kickoff; every Sunday and Monday game
 * locks at noon Central on Sunday (or at kickoff if earlier, e.g. an 8:30 AM CT London game).
 */
export function lockTime(game) {
  const k = Date.parse(game.kickoff);
  const p = poolParts(k);
  if (p.wd !== 'Sun' && p.wd !== 'Mon') return k;
  const sunday = p.wd === 'Mon' ? poolParts(k - 24 * 3600e3) : p;
  return Math.min(k, poolNoon(sunday.y, sunday.m, sunday.d));
}

/** When the grid was last pasted (ms). Older week files without a log count as pasted after every lock. */
export const lastPasted = weekData => { const at = weekData?.log?.at(-1)?.at; return at ? Date.parse(at) : Infinity; };

/**
 * Per player, per game cell state:
 *   win / loss            final, decided
 *   open                  pick known, game not final
 *   hidden                pick not revealed yet (could still be right)
 *   pending-none          no pick yet and the game is not locked (they can still pick)
 *   none                  no pick, game locked, and pasted after the lock: cannot be right
 *                         (NO PICK from a paste before the lock stays pending-none: they may have picked since)
 *   unknown               game final but pick still HIDDEN: re-paste to reveal
 */
export function scorePlayers(weekData, eventsById, nowMs = Date.now()) {
  const games = [...weekData.games].sort((a, b) => a.order - b.order);
  const pastedAt = lastPasted(weekData);
  const results = Object.fromEntries(games.map(g => [g.id, gameResult(eventsById.get(g.id))]));
  return Object.entries(weekData.picks).map(([pid, picks]) => {
    let correct = 0, possible = 0;
    const cells = games.map(g => {
      const v = picks[g.id] ?? NONE;
      const res = results[g.id];
      // A NO PICK only counts as a miss once the grid was pasted after that game locked;
      // one seen in an earlier paste may well have been filled in before the lock.
      const locked = nowMs >= lockTime(g) && pastedAt >= lockTime(g);
      let st;
      if (res) st = v === HIDDEN || (v === NONE && pastedAt < lockTime(g)) ? 'unknown' : v === res ? 'win' : 'loss';
      else if (isTeam(v)) st = 'open';
      else if (v === HIDDEN) st = 'hidden';
      else st = locked ? 'none' : 'pending-none';
      if (st === 'win') correct++;
      if (st === 'open' || st === 'hidden' || st === 'pending-none' || st === 'unknown') possible++;
      return { gameId: g.id, value: v, state: st };
    });
    return { pid, correct, max: correct + possible, cells };
  });
}
