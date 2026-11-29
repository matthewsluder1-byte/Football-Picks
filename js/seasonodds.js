// Season prize odds: each player's chance to finish 1st, 2nd or 3rd in the season standings.
//
// Monte Carlo over the rest of the season:
//   - This week (if it isn't over): the live weekly simulation (odds.js) plays out the games still to
//     come, so a lead built today carries straight into the season odds.
//   - Later weeks: picks aren't known yet. Each game has a "pool favorite" (what most of the pool
//     picks) that wins with probability q. Each player sides with the pool on a game with probability
//     f (their own rate, measured from saved weeks and shrunk toward the pool's rate). Siding with
//     the pool when it's right, or against it when it's wrong, is a correct pick. Players who go
//     against the crowd more often get more variance, which is how someone behind catches up.
//   - A player skips a week (0 points, pool rule) with their own historical skip rate.
//   - Ties on total: lowest average Monday miss wins. Future misses are drawn around each player's
//     own average so far.
import { weekOdds, rng } from './odds.js';
import { gameResult } from './scoring.js';
import { isTeam } from './merge.js';

const Q_PRIOR = 0.66, Q_WEIGHT = 30;      // how often the pool's majority pick wins (NFL favorites: ~2/3)
// How often a player goes with the pool's majority. A player's own rate only takes over as their picks
// pile up (about 4 weeks of games to count half), so one early contrarian pick doesn't move them much.
const F_PRIOR = 0.82, F_WEIGHT = 60;
const MISS_DEFAULT = 12;                  // average Monday miss for someone with no history

/** Pool tendencies from saved weeks: q (majority right rate), f per player (agreement with majority). */
export function calibrate(weeks) {
  let right = 0, games = 0;
  const agree = {}, seen = {};
  let agreeAll = 0, seenAll = 0;
  for (const { data, events } of weeks) {
    for (const g of data.games) {
      const res = gameResult(events.get(g.id));
      if (!res || res === 'TIE' || res === 'VOID') continue;
      const counts = {};
      for (const p of Object.values(data.picks)) { const v = p[g.id]; if (isTeam(v)) counts[v] = (counts[v] || 0) + 1; }
      const [a, b] = Object.entries(counts).sort((x, y) => y[1] - x[1]);
      if (!a || (b && a[1] === b[1])) continue;               // no clear majority
      const maj = a[0];
      games++; if (maj === res) right++;
      for (const [pid, p] of Object.entries(data.picks)) {
        const v = p[g.id];
        if (!isTeam(v)) continue;
        seen[pid] = (seen[pid] || 0) + 1; seenAll++;
        if (v === maj) { agree[pid] = (agree[pid] || 0) + 1; agreeAll++; }
      }
    }
  }
  const fPool = (agreeAll + F_PRIOR * 50) / (seenAll + 50);
  const f = Object.fromEntries(Object.keys(seen).map(pid => [pid, ((agree[pid] || 0) + F_WEIGHT * fPool) / (seen[pid] + F_WEIGHT)]));
  return { q: (right + Q_PRIOR * Q_WEIGHT) / (games + Q_WEIGHT), fPool, f, games };
}

/**
 * @param rows     season standings rows: [{ pid, total, avgMiss, missN, byWeek }]
 * @param current  this week if it isn't over: { week, data, events } (else null)
 * @param futureWeeks number of games in each week still to come, e.g. [16, 14, 16, 16, 16, 16]
 * @param enter    { pid: chance they enter a given week } (default 1)
 * @param cal      calibrate() output
 * @param focus    a player id: also work out how each of this week's open games moves their top-3 and 1st chances
 * @returns { players: { pid: { p1, p2, p3, top3, expTotal } }, sims, weeksLeft,
 *            swing: [{ gameId, team, other, ifTeam, ifOther, p1Team, p1Other }] }   // for focus, biggest effect first
 */
export function seasonOdds({ rows, current = null, futureWeeks = [], enter = {}, cal = calibrate([]), sims = 5000, seed = 11, now = Date.now(), focus = null }) {
  const P = rows.length;
  const idx = new Map(rows.map((r, i) => [r.pid, i]));
  const base = new Float64Array(P), missSum0 = new Float64Array(P), missN0 = new Float64Array(P), meanMiss = new Float64Array(P);
  const follow = new Float64Array(P), pEnter = new Float64Array(P);
  rows.forEach((r, i) => {
    base[i] = r.total - (current ? r.byWeek?.[current.week]?.correct ?? 0 : 0);
    meanMiss[i] = r.avgMiss ?? MISS_DEFAULT;
    missN0[i] = r.missN || 0;
    missSum0[i] = meanMiss[i] * missN0[i];
    follow[i] = cal.f[r.pid] ?? cal.fPool;
    pEnter[i] = Math.min(1, Math.max(0, enter[r.pid] ?? 1));
  });

  // This week: final correct counts per sim from the live weekly simulation.
  const cur = new Float32Array(sims * P);
  const inCur = new Uint8Array(P);
  const fi = focus != null ? idx.get(focus) : undefined;
  let openIdx = [], gmRef = null, outc = null;   // this week's open games and each sim's results (for focus)
  if (current) {
    let s = 0, map = null;
    weekOdds(current.data, current.events, { now, sims, seed, onSim: (score, pids, homeWon, open, gm) => {
      map ||= pids.map(p => idx.get(p));
      for (let j = 0; j < pids.length; j++) { const i = map[j]; if (i !== undefined) cur[s * P + i] = score[j]; }
      if (fi !== undefined) {
        if (!outc) { openIdx = [...open]; gmRef = gm; outc = new Uint8Array(sims * openIdx.length); }
        for (let n = 0; n < openIdx.length; n++) outc[s * openIdx.length + n] = homeWon[openIdx[n]];
      }
      s++;
    } });
    for (const pid of Object.keys(current.data.picks)) { const i = idx.get(pid); if (i !== undefined) inCur[i] = 1; }
  }

  const r = rng(seed + 1);
  const expMiss = m => -m * Math.log(1 - r());
  const tot = new Float64Array(P), ms = new Float64Array(P), mn = new Float64Array(P);
  const c1 = new Float64Array(P), c2 = new Float64Array(P), c3 = new Float64Array(P), exp = new Float64Array(P);
  const nOpen = openIdx.length;
  const cnt = new Float64Array(nOpen * 2), t3 = new Float64Array(nOpen * 2), w1 = new Float64Array(nOpen * 2);
  const G = Math.max(0, ...futureWeeks);
  const poolRight = new Uint8Array(G);
  const avg = i => (mn[i] ? ms[i] / mn[i] : Infinity);
  const better = (a, b) => tot[a] > tot[b] || (tot[a] === tot[b] && avg(a) < avg(b));

  for (let s = 0; s < sims; s++) {
    for (let i = 0; i < P; i++) { tot[i] = base[i] + cur[s * P + i]; ms[i] = missSum0[i]; mn[i] = missN0[i]; }
    if (current) for (let i = 0; i < P; i++) if (inCur[i]) { ms[i] += expMiss(meanMiss[i]); mn[i]++; }
    for (const g of futureWeeks) {
      for (let k = 0; k < g; k++) poolRight[k] = r() < cal.q ? 1 : 0;
      for (let i = 0; i < P; i++) {
        if (r() >= pEnter[i]) continue;                      // skipped the week: 0 points
        let c = 0;
        const f = follow[i];
        for (let k = 0; k < g; k++) c += (r() < f ? 1 : 0) === poolRight[k] ? 1 : 0;
        tot[i] += c; ms[i] += expMiss(meanMiss[i]); mn[i]++;
      }
    }
    let a = -1, b = -1, c = -1;
    for (let i = 0; i < P; i++) {
      exp[i] += tot[i];
      if (a < 0 || better(i, a)) { c = b; b = a; a = i; }
      else if (b < 0 || better(i, b)) { c = b; b = i; }
      else if (c < 0 || better(i, c)) c = i;
    }
    if (a >= 0) c1[a]++;
    if (b >= 0) c2[b]++;
    if (c >= 0) c3[c]++;
    if (outc) {
      const top = fi === a || fi === b || fi === c ? 1 : 0, first = fi === a ? 1 : 0;
      for (let n = 0; n < nOpen; n++) { const k = n * 2 + outc[s * nOpen + n]; cnt[k]++; t3[k] += top; w1[k] += first; }
    }
  }
  // For focus: each open game this week, the side that helps their season more (index 1 = home won).
  const swing = [];
  for (let n = 0; n < nOpen; n++) {
    const g = gmRef[openIdx[n]].g;
    const at = o => (cnt[n * 2 + o] ? t3[n * 2 + o] / cnt[n * 2 + o] : null), a1 = o => (cnt[n * 2 + o] ? w1[n * 2 + o] / cnt[n * 2 + o] : null);
    const homeBetter = (at(1) ?? 0) >= (at(0) ?? 0);
    const [tw, ol] = homeBetter ? [1, 0] : [0, 1];
    swing.push({ gameId: g.id, team: homeBetter ? g.home : g.away, other: homeBetter ? g.away : g.home,
      ifTeam: at(tw), ifOther: at(ol), p1Team: a1(tw), p1Other: a1(ol) });
  }
  swing.sort((x, y) => Math.abs((y.ifTeam ?? 0) - (y.ifOther ?? 0)) - Math.abs((x.ifTeam ?? 0) - (x.ifOther ?? 0)));
  const players = Object.fromEntries(rows.map((row, i) => [row.pid, {
    p1: c1[i] / sims, p2: c2[i] / sims, p3: c3[i] / sims, top3: (c1[i] + c2[i] + c3[i]) / sims, expTotal: exp[i] / sims,
  }]));
  return { players, sims, weeksLeft: futureWeeks.length + (current ? 1 : 0), swing };
}
