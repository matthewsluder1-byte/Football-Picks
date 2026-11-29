// Season standings from the saved weeks.
//
// Pool rules (from the commissioner's answers):
//   Week winner: most correct. Tie -> closest to the Monday-night combined score (either side).
//                Still tied (same distance, or no guesses saved) -> the winners split.
//   Season:      total correct over the year. Tie -> lowest average miss on the Monday totals.
// A wrong pick, a NO PICK and a tied game all count as not correct.
import { scorePlayers, gameResult } from './scoring.js';
import { cleanName, nameKey } from './parser.js';

/** Monday total for a final tiebreak game, else null. */
function tiebreakTotal(weekData, eventsById) {
  const ev = eventsById.get(weekData.tiebreakGameId);
  return ev && gameResult(ev) ? (ev.home.score || 0) + (ev.away.score || 0) : null;
}

/** One week: scores, whether every game is final, the winner(s) and each player's tiebreak miss. */
export function weekSummary(weekData, eventsById, nowMs = Date.now()) {
  const scored = scorePlayers(weekData, eventsById, nowMs);
  const final = weekData.games.every(g => gameResult(eventsById.get(g.id)));
  const total = tiebreakTotal(weekData, eventsById);
  const guesses = weekData.tiebreak || {};
  const miss = pid => (total != null && typeof guesses[pid] === 'number' ? Math.abs(guesses[pid] - total) : null);
  const players = Object.fromEntries(scored.map(s => [s.pid, { correct: s.correct, max: s.max, miss: miss(s.pid) }]));
  let winners = [];
  if (final && scored.length) {
    const best = Math.max(...scored.map(s => s.correct));
    winners = scored.filter(s => s.correct === best).map(s => s.pid);
    const misses = winners.map(miss).filter(m => m != null);
    if (winners.length > 1 && misses.length) {
      const m = Math.min(...misses);
      winners = winners.filter(p => miss(p) === m);
    }
  }
  return { final, total, winners, players };
}

/**
 * The pool site's "Regular Season Correct Picks Standings", copied and pasted:
 *   Rank  Player Name  Weeks Entered  Total Correct Picks  Tie Breaker Average   (header may wrap over lines)
 *   1<TAB>Piltch, Neal<TAB>12<TAB>115<TAB>11.00
 * @returns {{ rows: [{ rank, name, key, weeksEntered, total, tbAvg }], errors: string[] }}
 */
export function parseStandings(text) {
  const rows = [], errors = [];
  for (const raw of String(text).replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/\t/g, ' ').trim();
    if (!line) continue;
    const m = /^(\d+)\s+(.*?[a-z].*?)\s+(\d+)\s+(\d+)(?:\s+(\d+(?:\.\d+)?|-))?$/i.exec(line);
    if (m) rows.push({ rank: +m[1], name: cleanName(m[2]), key: nameKey(m[2]), weeksEntered: +m[3], total: +m[4], tbAvg: m[5] && m[5] !== '-' ? +m[5] : null });
    else if (/^\d+\s/.test(line)) errors.push(`Couldn't read: "${line.slice(0, 60)}"`);
  }
  if (!rows.length) errors.unshift('No standings rows found. Copy the whole table, from "Rank" to the last player.');
  return { rows, errors };
}

/**
 * @param weeks [{ week, data, events: Map }]
 * @param snap  optional standings snapshot from the pool site: { week, includedGames: [gameId], rows: [{ pid, total, weeksEntered, tbAvg, rank }] }
 *   Its totals count weeks before `week` plus the games of `week` that were final when it was pasted
 *   (`includedGames`). Those games are taken back out and week `week` is then counted from the saved
 *   picks like any later week, so nothing is counted twice. Its tiebreak average covers finished weeks only.
 * @returns { weeks: number[], before: week|null, rows: [{ pid, total, before, played, wins, avgMiss, byWeek: { [w]: { correct, final, won, max } } }] }
 * rows sorted: total desc, then average tiebreak miss asc (players with no guesses last).
 */
export function seasonStandings(weeks, nowMs = Date.now(), snap = null, pastWinners = []) {
  let sorted = [...weeks].sort((a, b) => a.week - b.week);
  const rows = new Map();
  const row = pid => {
    if (!rows.has(pid)) rows.set(pid, { pid, total: 0, before: snap ? 0 : null, played: 0, wins: 0, missSum: 0, missN: 0, byWeek: {} });
    return rows.get(pid);
  };
  if (snap) {
    const W = snap.week;
    const inc = new Set(snap.includedGames || []);
    const wk = sorted.find(w => w.week === W);
    const scored = wk ? scorePlayers(wk.data, wk.events, nowMs) : [];
    const counted = pid => scored.find(s => s.pid === pid)?.cells.filter(c => inc.has(c.gameId) && c.state === 'win').length ?? 0;
    const entered = pid => Object.values(wk?.data.picks[pid] || {}).some(v => v !== 'NONE');
    const weekDone = !!wk && wk.data.games.every(g => inc.has(g.id));
    for (const s of snap.rows) {
      const r = row(s.pid);
      r.before = r.total = s.total - counted(s.pid);
      r.order = snap.rows.indexOf(s);   // exact ties keep the pool's own order
      // Weeks Entered counts week W once it has started; its tiebreak isn't in the average until it's over.
      const tbWeeks = s.weeksEntered - (inc.size > 0 && !weekDone && (!wk || entered(s.pid)) ? 1 : 0);
      if (s.tbAvg != null && tbWeeks > 0) { r.missSum = s.tbAvg * tbWeeks; r.missN = tbWeeks; }
    }
    // Week W itself is only re-counted when it's saved here; otherwise its finished games stay in the snapshot.
    sorted = sorted.filter(w => w.week > W || (w.week === W && wk));
  }
  for (const w of sorted) {
    const s = weekSummary(w.data, w.events, nowMs);
    for (const [pid, p] of Object.entries(s.players)) {
      const r = row(pid);
      const won = s.winners.includes(pid);
      r.byWeek[w.week] = { correct: p.correct, max: p.max, final: s.final, won, share: won ? 1 / s.winners.length : 0 };
      r.total += p.correct;
      r.played++;
      if (won) { r.wins += 1 / s.winners.length; (r.wonWeeks ||= []).push(w.week); }
      if (s.final && p.miss != null) { r.missSum += p.miss; r.missN++; }
    }
  }
  // Winners of weeks not saved here as grids (from the pool's results pages): [{ week, pids }].
  const savedWeeks = new Set(sorted.map(w => w.week));
  const pastWins = [];
  for (const { week, pids } of pastWinners) {
    if (savedWeeks.has(week) || !pids.length) continue;
    pastWins.push(week);
    for (const pid of pids) { const r = row(pid); r.wins += 1 / pids.length; (r.wonWeeks ||= []).push(week); }
  }
  const out = [...rows.values()].map(({ missSum, missN, order, ...r }) => ({ ...r, order: order ?? Infinity, avgMiss: missN ? missSum / missN : null }));
  out.sort((a, b) => b.total - a.total || (a.avgMiss ?? Infinity) - (b.avgMiss ?? Infinity) || (a.order - b.order) || a.pid.localeCompare(b.pid));
  out.forEach(r => { delete r.order; r.wonWeeks?.sort((a, b) => a - b); });
  // Rank with ties: same total and same average miss share a rank.
  out.forEach((r, i) => {
    const p = out[i - 1];
    r.rank = p && p.total === r.total && p.avgMiss === r.avgMiss ? p.rank : i + 1;
  });
  return { weeks: sorted.map(w => w.week), before: snap ? snap.week : null, pastWins: pastWins.sort((a, b) => a - b), rows: out };
}
