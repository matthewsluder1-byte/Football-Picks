import { test, eq, ok } from './harness.js';
import { weekSummary, seasonStandings } from '../js/season.js';
import { historyTimes, winHistory } from '../js/history.js';
import { rewindEvent } from '../js/replay.js';

const team = (abbr, score = null, quarters = []) => ({ abbr, score, quarters, name: abbr, winner: false });
const fin = (id, away, home, date = '2026-11-15T18:00:00Z') => ({ id, date, state: 'post', completed: true, period: 4, clock: 0, detail: 'Final',
  away: team('AAA', away, [away, 0, 0, 0]), home: team('HHH', home, [0, home, 0, 0]), possession: null, neutral: false, line: null });
const games = [{ id: 'g0', order: 0, kickoff: '2026-11-15T18:00:00Z', away: 'AAA', home: 'HHH' },
               { id: 'g1', order: 1, kickoff: '2026-11-17T01:15:00Z', away: 'AAA', home: 'HHH' }];
const evs = (...l) => new Map(l.map(e => [e.id, e]));
const late = Date.parse('2026-11-20T00:00:00Z');

test('week winner: most correct', () => {
  const wk = { games, tiebreakGameId: 'g1', picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'AAA', g1: 'HHH' } } };
  const s = weekSummary(wk, evs(fin('g0', 3, 10), fin('g1', 20, 24)), late);
  eq([s.final, s.winners, s.total], [true, ['a'], 44]);
});
test('week tie: closest Monday total wins, either side', () => {
  const wk = { games, tiebreakGameId: 'g1', tiebreak: { a: 40, b: 47 }, picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'HHH', g1: 'HHH' } } };
  eq(weekSummary(wk, evs(fin('g0', 3, 10), fin('g1', 20, 24)), late).winners, ['b']);   // 47 is 3 away, 40 is 4
});
test('week tie with no guesses: winners split', () => {
  const wk = { games, tiebreakGameId: 'g1', picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'HHH', g1: 'HHH' } } };
  eq(weekSummary(wk, evs(fin('g0', 3, 10), fin('g1', 20, 24)), late).winners, ['a', 'b']);
});
test('unfinished week has no winner yet', () => {
  const wk = { games, tiebreakGameId: 'g1', picks: { a: { g0: 'HHH', g1: 'HHH' } } };
  const pre = { ...fin('g1', 0, 0), state: 'pre', completed: false };
  eq(weekSummary(wk, evs(fin('g0', 3, 10), pre), late).winners, []);
});
test('season: totals, split wins, average miss breaks the tie', () => {
  const w1 = { games, tiebreakGameId: 'g1', tiebreak: { a: 44, b: 54 }, picks: { a: { g0: 'HHH', g1: 'AAA' }, b: { g0: 'AAA', g1: 'HHH' } } };
  const w2 = { games, tiebreakGameId: 'g1', tiebreak: { a: 44, b: 44 }, picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'HHH', g1: 'HHH' } } };
  const e = evs(fin('g0', 3, 10), fin('g1', 20, 24));
  const st = seasonStandings([{ week: 2, data: w2, events: e }, { week: 1, data: w1, events: e }], late);
  eq(st.weeks, [1, 2]);
  eq(st.rows.map(r => [r.pid, r.total, r.wins, r.avgMiss, r.rank]), [['a', 3, 1.5, 0, 1], ['b', 3, 0.5, 5, 2]]);
  eq(st.rows[0].byWeek[1], { correct: 1, max: 1, final: true, won: true, share: 1 });
});

// ---------- win % over time ----------
const k = Date.parse('2026-11-15T18:00:00Z');
test('rewinding a game in progress keeps finished quarters only', () => {
  const live = { ...fin('g0', 14, 7), state: 'in', completed: false, period: 3, clock: 300, detail: '5:00 - 3rd',
    away: team('AAA', 14, [7, 7, 0]), home: team('HHH', 7, [0, 7, 0]) };
  const r = rewindEvent(live, k + 50 * 60e3);                  // 2nd quarter by the model
  eq([r.state, r.period, r.away.score, r.home.score], ['in', 2, 7, 0]);
  eq(rewindEvent(live, k + 150 * 60e3), live);                 // past what's been played: real state
});
test('chart moments: before kickoff, locks and quarter ends, never in the future', () => {
  const wk = { games, picks: {} };
  const board = { events: [fin('g0', 3, 10), fin('g1', 20, 24, '2026-11-17T01:15:00Z')] };
  const t = historyTimes(wk, board, k + 100 * 60e3);
  eq(t[0], Date.parse('2026-11-15T18:00:00Z') - 60e3);        // a minute before the noon Central Sunday lock
  ok(t.every((x, i) => i === 0 || x > t[i - 1]), 'sorted');
  ok(t.every(x => x <= k + 100 * 60e3), 'nothing after now');
  ok(t.includes(k + 85 * 60e3 + 1), 'halftime is a moment');
});
test('chart ends at the real result: the leader at 100%', async () => {
  const wk = { games, updatedAt: 'x', picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'AAA', g1: 'AAA' } } };
  const board = { events: [fin('g0', 3, 10), fin('g1', 20, 24, '2026-11-17T01:15:00Z')] };
  const pts = await winHistory(wk, board, late, { sims: 300 });
  eq(pts.at(-1).players, { a: 1, b: 0 });
  ok(pts[0].players.a > 0.2 && pts[0].players.a < 0.8, `before kickoff a is ${pts[0].players.a}`);
});

// ---------- my picks ----------
import { analystRecord } from '../js/mypicks.js';
test('analysts graded on final games only; ties skipped; your pool picks on the same games', () => {
  const tie = { ...fin('g1', 17, 17), id: 'g1' };
  const pending = { ...fin('g2', 0, 0), id: 'g2', state: 'pre', completed: false };
  const mine = { games: [
    { id: 'g0', pick: 'HHH', verdicts: { scheme: { pick: 'HHH' }, market: { pick: 'AAA' } } },
    { id: 'g1', pick: 'HHH', verdicts: { scheme: { pick: 'HHH' }, market: { pick: 'HHH' } } },
    { id: 'g2', pick: 'AAA', verdicts: { scheme: { pick: 'AAA' }, market: { pick: 'AAA' } } },
  ] };
  const rec = analystRecord([{ mine, events: evs(fin('g0', 3, 10), tie, pending), myPoolPicks: { g0: 'AAA', g1: 'HHH' } }]);
  eq(rec, { consensus: { right: 1, graded: 1 }, scheme: { right: 1, graded: 1 }, market: { right: 0, graded: 1 }, you: { right: 0, graded: 1 } });
});

// ---------- pool standings as a starting point ----------
import { parseStandings } from '../js/season.js';
const standingsText = await (await fetch('fixtures/standings-2026-w12.txt')).text();
test('standings paste: 53 players, header wrapped over lines, ties in rank', () => {
  const { rows, errors } = parseStandings(standingsText);
  eq([rows.length, errors], [53, []]);
  eq(rows[0], { rank: 1, name: 'Piltch, Neal', key: 'piltch,neal', weeksEntered: 12, total: 115, tbAvg: 11 });
  eq(rows[12].key, 'gilkey,jeff');                         // "Gilkey , Jeff "Gick"" matches the roster key
  eq([rows[47].rank, rows[48].rank, rows[52].total], [48, 48, 71]);
});
test('standings + saved week: finished games of that week are not counted twice', () => {
  // Snapshot pasted mid-week 2: g0 (final) already in the pool totals; g1 not played yet.
  const wk = { games, tiebreakGameId: 'g1', picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'AAA', g1: 'HHH' } } };
  const snap = { week: 2, includedGames: ['g0'], rows: [
    { pid: 'a', total: 21, weeksEntered: 2, tbAvg: 4 },      // 20 before week 2 + g0 right
    { pid: 'b', total: 20, weeksEntered: 2, tbAvg: 6 } ] };  // 20 before week 2, g0 wrong
  const mid = evs(fin('g0', 3, 10), { ...fin('g1', 0, 0), state: 'pre', completed: false });
  let st = seasonStandings([{ week: 2, data: wk, events: mid }], late, snap);
  eq(st.rows.map(r => [r.pid, r.before, r.total, r.avgMiss]), [['a', 20, 21, 4], ['b', 20, 20, 6]]);
  eq(st.before, 2);
  // Monday's game finishes (home wins): both pick it, totals move on from the snapshot.
  st = seasonStandings([{ week: 2, data: wk, events: evs(fin('g0', 3, 10), fin('g1', 20, 24)) }], late, snap);
  eq(st.rows.map(r => [r.pid, r.total, r.byWeek[2].correct]), [['a', 22, 2], ['b', 21, 1]]);
});
test('past weekly winners (from the pool) add to weeks won; saved weeks are never counted twice', () => {
  const wk = { games, tiebreakGameId: 'g1', picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'AAA', g1: 'HHH' } } };
  const e = evs(fin('g0', 3, 10), fin('g1', 20, 24));
  const st = seasonStandings([{ week: 3, data: wk, events: e }], late, null,
    [{ week: 1, pids: ['b'] }, { week: 2, pids: ['a', 'b'] }, { week: 3, pids: ['b'] }]);   // week 3 is saved: its own result wins
  eq(st.rows.map(r => [r.pid, r.wins, r.wonWeeks]), [['a', 1.5, [2, 3]], ['b', 1.5, [1, 2]]]);
  eq(st.pastWins, [1, 2]);
});

// ---------- season prize odds ----------
import { seasonOdds, calibrate } from '../js/seasonodds.js';
const near = (a, b, tol, msg) => ok(Math.abs(a - b) <= tol, `${msg}: ${a} not within ${tol} of ${b}`);
const srow = (pid, total, avgMiss = 10, missN = 11) => ({ pid, total, avgMiss, missN, byWeek: {} });
test('season odds: each place adds up to 100% across players', () => {
  const rows = [srow('a', 110), srow('b', 109), srow('c', 108), srow('d', 105), srow('e', 100)];
  const o = seasonOdds({ rows, futureWeeks: [16, 16, 16], sims: 3000 });
  for (const k of ['p1', 'p2', 'p3']) near(Object.values(o.players).reduce((s, x) => s + x[k], 0), 1, 1e-9, k);
  ok(o.players.a.p1 > o.players.e.p1, 'leader more likely to win than last place');
});
test('season odds: no weeks left = the standings as they are (clinched 100%)', () => {
  const o = seasonOdds({ rows: [srow('a', 110), srow('b', 112), srow('c', 111), srow('d', 90)], futureWeeks: [], sims: 200 });
  eq([o.players.b.p1, o.players.c.p2, o.players.a.p3, o.players.d.top3], [1, 1, 1, 0]);
});
test('season odds: too far behind to catch 3rd = 0%', () => {
  const o = seasonOdds({ rows: [srow('a', 120), srow('b', 119), srow('c', 118), srow('z', 90)], futureWeeks: [16], sims: 2000 });
  eq(o.players.z.top3, 0);                                   // 90 + 16 can't reach 118
});
test('season odds: tie on total goes to the lower average Monday miss', () => {
  const o = seasonOdds({ rows: [srow('a', 110, 14), srow('b', 110, 9)], futureWeeks: [], sims: 100 });
  eq([o.players.b.p1, o.players.a.p2], [1, 1]);
});
test('season odds: a player who skips weeks is less likely to finish first', () => {
  const rows = [srow('a', 110), srow('b', 110)];
  const o = seasonOdds({ rows, futureWeeks: [16, 16, 16, 16], enter: { b: 0.5 }, sims: 3000 });
  ok(o.players.a.p1 > 0.8, `steady player ${o.players.a.p1}`);
});
test('calibrate: majority right rate and agreement come from saved weeks', () => {
  const wk = { games, picks: { a: { g0: 'HHH', g1: 'HHH' }, b: { g0: 'HHH', g1: 'HHH' }, c: { g0: 'AAA', g1: 'HHH' } } };
  const cal = calibrate([{ data: wk, events: evs(fin('g0', 3, 10), fin('g1', 20, 24)) }]);
  eq(cal.games, 2);
  ok(cal.q > 0.66 && cal.f.a > cal.f.c, `q ${cal.q}, f.a ${cal.f.a}, f.c ${cal.f.c}`);
});
test('season cheer-for: the game you and a rival picked differently decides your top 3', () => {
  // a and b are tied at 100; c and d have 101. One open game: a took the home team, b the away team.
  // Whoever wins it reaches 101 and beats c and d on the Monday tiebreaker; the other misses the top 3.
  const wk = { games: [{ id: 'g0', order: 0, kickoff: '2026-11-15T18:00:00Z', away: 'AAA', home: 'HHH' }], picks: { a: { g0: 'HHH' }, b: { g0: 'AAA' } } };
  const pre = evs({ ...fin('g0', 0, 0), state: 'pre', completed: false });
  const rows = [srow('a', 100, 5), srow('b', 100, 5), srow('c', 101, 15), srow('d', 101, 15)];
  const o = seasonOdds({ rows, current: { week: 12, data: wk, events: pre }, futureWeeks: [], sims: 2000, now: Date.parse('2026-11-14T12:00:00Z'), focus: 'a' });
  const s = o.swing[0];
  eq([s.gameId, s.team, s.other, s.ifTeam, s.ifOther], ['g0', 'HHH', 'AAA', 1, 0]);
});
