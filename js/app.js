import { fetchScoreboard, fetchLine } from './espn.js';
import { parseGrid, matchSchedule, tiebreakerGameId, HIDDEN, NONE } from './parser.js';
import { matchNames, defaultDecisions, applyDecisions } from './names.js';
import { buildWeek, isTeam } from './merge.js';
import { scorePlayers, gameResult, lockTime } from './scoring.js';
import { loadJSON, saveFiles, isLocal, repoInfo, getToken, setToken, checkGitHub } from './store.js';
import { weekOdds, winProbHome } from './odds.js';
import { rewindBoard, GAME_MS } from './replay.js';
import { demoWeek, DEMO } from './demo.js';
import { seasonStandings, weekSummary, parseStandings } from './season.js';
import { winHistory } from './history.js';
import { lineChart, attachChartHover } from './chart.js';
import { analystRecord, AGENT_NAMES } from './mypicks.js';
import { seasonOdds, calibrate } from './seasonodds.js';

const S = {
  config: null, roster: [], index: null,
  season: null, currentWeek: null, week: null,
  board: null, weekData: null, tab: 'live', pending: null, timer: null, feedError: null,
  // Replay mode (?replay=<week>): a finished week played back at a chosen moment. Never saves.
  replay: null,     // { at: ms, real: final board, realWeek }
  savedRoster: null, odds: null, oddsKey: '',
  hist: null, histKey: '', histCache: new Map(), histRun: 0,   // win-% over time
  pastWeeks: new Map(),                                       // week -> { data, board } for Season
  seasonSort: { key: 'rank', dir: 1 }, seasonRun: 0,
  cardPid: null, mine: null, extraNames: {}, gameCounts: {}, seasonOddsCache: null, sweatRun: 0, sweatOpen: new Set(),                                 // my picks for this week (Phase 4)
};
const plink = pid => `<button class="plink" data-pid="${esc(pid)}">${esc(display(pid))}</button>`;
const now = () => (S.replay?.at ?? Date.now());
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = iso => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const playerById = id => S.roster.find(p => p.id === id);
const display = id => { const p = playerById(id); return p ? (S.config.useInitials ? p.initials : p.name) : (S.extraNames[id] ?? id); };
const meId = () => S.roster.find(p => p.key === S.config.me)?.id;
const eventsById = () => new Map((S.board?.events || []).map(e => [e.id, e]));

function setStatus(msg) { $('#status').textContent = msg; }

async function init() {
  S.config = await loadJSON('data/config.json', { season: 2026, me: 'sluder,matt', useInitials: false });
  S.roster = (await loadJSON('data/players.json', { players: [] })).players;
  S.index = await loadJSON('data/index.json', { weeks: {} });
  S.savedRoster = S.roster;
  try {
    const b = await fetchScoreboard();
    S.season = b.season; S.currentWeek = b.week;
  } catch (e) {
    S.season = S.config.season; S.currentWeek = 1; S.feedError = e.message;
  }
  const rw = parseInt(new URLSearchParams(location.search).get('replay'), 10);
  if (rw >= 1 && rw <= 18) S.replay = { at: null, real: null, realWeek: null };
  buildWeekSelect();
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => { S.tab = b.dataset.tab; render(); }));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !S.replay) refresh(); });
  // Any player name on the page opens their card.
  document.addEventListener('click', e => { const b = e.target.closest('.plink, .board li[data-pid]'); if (b) openCard(b.dataset.pid); });
  await loadWeek(S.replay ? rw : S.currentWeek);
}

// ---------- Replay ----------
const etWeekday = ms => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(new Date(ms));

function replayMarks(events) {
  const ks = [...new Set(events.map(e => Date.parse(e.date)))].sort((a, b) => a - b);
  const sun = ks.filter(k => etWeekday(k) === 'Sun');
  const marks = [];
  if (sun.length) {
    marks.push(['Sun before lock', Math.min(...sun) - 90 * 60e3]);
    for (const k of [...new Set(sun)]) marks.push([`${fmtTime(new Date(k).toISOString())} +1h`, k + 60 * 60e3]);
  }
  const mon = ks.filter(k => etWeekday(k) === 'Mon');
  if (mon.length) marks.push(['Mon 4th qtr', Math.max(...mon) + 150 * 60e3]);
  marks.push(['All final', Math.max(...ks) + GAME_MS + 60e3]);
  return marks;
}

function renderReplayBar() {
  const bar = $('#replayBar');
  if (!S.replay) { bar.hidden = true; return; }
  bar.hidden = false;
  const marks = S.replay.real ? replayMarks(S.replay.real.events) : [];
  bar.innerHTML = `<b>Replay</b> <span>${esc(new Date(S.replay.at || Date.now()).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</span>
    ${[['−1h', -60], ['−15m', -15], ['+15m', 15], ['+1h', 60]].map(([l, m]) => `<button data-step="${m}">${l}</button>`).join('')}
    <select id="replayJump"><option value="">Jump to…</option>${marks.map(([l, t]) => `<option value="${t}">${esc(l)}</option>`).join('')}</select>
    ${S.weekData?.demo ? '<span class="muted small">Demo picks: Thursday paste is real, hidden picks filled in at random.</span>' : ''}
    <a href="./" class="small">Exit replay</a>`;
  bar.querySelectorAll('button[data-step]').forEach(b => b.onclick = () => setReplay(S.replay.at + +b.dataset.step * 60e3));
  $('#replayJump').onchange = e => { if (e.target.value) setReplay(+e.target.value); };
}

function setReplay(at) {
  S.replay.at = at;
  S.board = rewindBoard(S.replay.real, at);
  setStatus('');
  render();
}

function buildWeekSelect() {
  const sel = $('#weekSel');
  const saved = S.index?.weeks?.[S.season] || [];
  sel.innerHTML = Array.from({ length: 18 }, (_, i) => i + 1)
    .map(w => `<option value="${w}">Week ${w}${saved.includes(w) ? ' ✓' : ''}${w === S.currentWeek ? ' (now)' : ''}</option>`).join('');
  sel.value = S.week ?? S.currentWeek;
  sel.onchange = () => loadWeek(+sel.value);
}

async function loadWeek(w) {
  S.week = w;
  $('#weekSel').value = w;
  [S.weekData, S.mine] = await Promise.all([
    loadJSON(`data/${S.season}/week-${w}.json`, null),
    loadJSON(`data/${S.season}/mypicks/week-${w}.json`, null),   // Phase 4: my picks from /my-picks
  ]);
  S.roster = S.savedRoster;
  if (!S.weekData && S.replay && S.season === DEMO.season && w === DEMO.week) {
    const d = await demoWeek();
    S.weekData = d.week; S.roster = d.roster;
  }
  await refresh();
}

async function refresh() {
  if (S.replay) {
    try {
      if (S.replay.realWeek !== S.week) {
        S.replay.real = await fetchScoreboard(S.season, S.week);
        S.replay.realWeek = S.week;
        S.replay.at = replayMarks(S.replay.real.events)[0]?.[1] ?? Date.parse(S.replay.real.events[0].date);
      }
      S.board = rewindBoard(S.replay.real, S.replay.at);
      S.feedError = null;
    } catch (e) { S.feedError = e.message; setStatus(`Score feed error: ${e.message}`); }
    render();
    return;
  }
  try {
    S.board = await fetchScoreboard(S.season, S.week);
    S.feedError = null;
    const live = S.board.events.some(e => e.state === 'in');
    document.body.classList.toggle('is-live', live);
    const t = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    $('#status').innerHTML = live ? `Live<span class="t"> · ${esc(t)}</span>` : esc(t);   // phones show just "Live"
  } catch (e) {
    S.feedError = e.message;
    setStatus(`Score feed error: ${e.message}`);
  }
  if (S.tab !== 'import') render();
  schedule();
}

function schedule() {
  clearTimeout(S.timer);
  const now = Date.now();
  const busy = (S.board?.events || []).some(e => e.state === 'in' || (e.state === 'pre' && Date.parse(e.date) - now < 15 * 60e3));
  S.timer = setTimeout(refresh, busy ? 30e3 : 5 * 60e3);
}

function render() {
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === S.tab));
  renderReplayBar();
  const v = $('#view');
  if (S.tab === 'import' && S.replay) v.innerHTML = '<p class="empty">Import is off in replay mode, so test data never gets saved. <a href="./">Exit replay</a> to import.</p>';
  else if (S.tab === 'live') v.innerHTML = renderLive();
  else if (S.tab === 'picks') v.innerHTML = renderPicks();
  else if (S.tab === 'season') renderSeason(v);
  else if (S.tab === 'sweat') renderSweat(v);
  else renderImport(v);
  if (S.tab === 'live') loadHistory();
  if (S.cardPid && $('#card').open) renderCard();
}

// ---------- Odds ----------
function odds() {
  if (!S.weekData || !S.board) return null;
  const key = `${S.season}|${S.week}|${S.board.fetchedAt}|${S.weekData.updatedAt}|${Math.floor(now() / 60e3)}`;
  if (S.oddsKey !== key) {
    S.odds = weekOdds(S.weekData, eventsById(), { now: now(), focus: meId() });
    S.oddsKey = key;
  }
  return S.odds;
}

const pct = x => (x == null ? '–' : x >= 0.995 && x < 1 ? '>99%' : x > 0 && x < 0.005 ? '<1%' : `${Math.round(x * 100)}%`);
/** Win chance label: "out" only when the player's max is below someone's current correct count. */
function winLabel(win, max, bestCorrect) {
  if (max < bestCorrect) return 'out';
  return win === 0 ? '<1%' : pct(win);
}

function renderOddsCard() {
  const o = odds();
  if (!o) return '';
  const me = meId();
  const scored = scorePlayers(S.weekData, eventsById(), now());
  const mine = scored.find(s => s.pid === me);
  const best = Math.max(0, ...scored.map(s => s.correct));
  const top = Object.entries(o.players).sort((a, b) => b[1].win - a[1].win).slice(0, 5);
  const hidden = Object.values(S.weekData.picks).reduce((n, p) => n + Object.values(p).filter(v => v === HIDDEN).length, 0);
  const games = new Map(S.weekData.games.map(g => [g.id, g]));
  const roots = o.swing.filter(s => s.ifTeam != null && s.ifOther != null && s.ifTeam - s.ifOther >= 0.005).slice(0, 6);
  const elim = mine ? eliminatedBy(S.weekData, scored, me) : null;
  const out = !!(me && o.players[me] && (mine.max < best || elim));
  const meLine = me && o.players[me]
    ? `<div class="eyebrow">Week ${S.week} · your odds</div>
       <div class="big ${out ? 'out' : ''}"><b>${out ? 'Out' : winLabel(o.players[me].win, mine.max, best)}</b> <span>${out ? (elim ? `${esc(shortName(elim.pid))} is ${elim.ahead} ahead; you differ on ${elim.differ ? `only ${elim.differ}` : 'no'} game${elim.differ === 1 ? '' : 's'} left` : "can't catch the leader this week") : 'chance to win the week'}</span></div>
       <div class="meter"><i style="width:${(100 * o.players[me].win).toFixed(1)}%"></i></div>
       <div class="statrow"><span class="chip">${mine.correct} right</span><span class="chip">max ${mine.max}</span><span class="chip">projected ${o.players[me].expCorrect.toFixed(1)}</span></div>`
    : `<div class="eyebrow">Week ${S.week}</div><div class="muted">You (${esc(S.config.me)}) are not in this week's picks.</div>`;
  const topMax = Math.max(0.01, ...top.map(([, x]) => x.win));
  const logoOf = (gid, abbr) => { const e = eventsById().get(gid); const t = e && [e.away, e.home].find(x => x.abbr === abbr); return t?.logo ? `<img src="${esc(t.logo)}" alt="">` : ''; };
  return `<section class="odds">
    <div>${meLine}
      ${roots.length ? `<h3>Root for</h3><ul class="roots">${roots.map(s => {
        return `<li title="${esc(games.get(s.gameId)?.awayName)} at ${esc(games.get(s.gameId)?.homeName)}"><span class="teamchip">${logoOf(s.gameId, s.team)}${esc(s.team)}</span> <span class="muted small">over ${esc(s.other)}</span> <span class="num"><span class="from">${pct(s.ifOther)}</span> → <span class="to">${pct(s.ifTeam)}</span></span></li>`;
      }).join('')}</ul>` : ''}
      ${hidden ? `<div class="note2">${hidden} picks still hidden: odds assume they split like the rest of the pool. Re-paste after the lock for exact odds.</div>` : ''}
    </div>
    <div><div class="eyebrow">Most likely to win week ${S.week}</div>
      <ul class="rank-list">${top.map(([pid, x]) => `<li class="${pid === me ? 'me' : ''}">${plink(pid)}<span class="num">${pct(x.win)}</span><span class="bar"><i style="width:${(100 * x.win / topMax).toFixed(1)}%"></i></span></li>`).join('')}</ul>
    </div>
  </section>`;
}

// ---------- Live ----------
function poolCounts(gameId) {
  const c = { HIDDEN: 0, NONE: 0 };
  for (const p of Object.values(S.weekData?.picks || {})) { const v = p[gameId] ?? NONE; c[v] = (c[v] || 0) + 1; }
  return c;
}

function renderLive() {
  if (!S.board) return `<p class="empty">Score feed unavailable${S.feedError ? `: ${esc(S.feedError)}` : ''}.</p>`;
  const me = meId();
  const tb = S.weekData?.tiebreakGameId;
  const o = odds();
  const cards = S.board.events.map(e => {
    const res = gameResult(e);
    const c = S.weekData ? poolCounts(e.id) : null;
    const myPick = me && S.weekData?.picks?.[me]?.[e.id];
    const lineObj = S.weekData?.lines?.[e.id] || e.line;
    const line = lineObj ? `${esc(lineObj.details || 'EVEN')}${lineObj.overUnder != null ? ` · O/U ${lineObj.overUnder}` : ''}` : '';
    // Win-probability bar: favorite in the accent color, underdog in grey.
    let wpbar = '';
    if (!res) {
      const pHome = o?.games[e.id]?.pHome ?? winProbHome(e, lineObj);
      const homeFav = pHome >= 0.5;
      wpbar = `<div class="wpbar" title="Chance to win">
        <div class="lbl"><span class="${homeFav ? '' : 'fav'}">${esc(e.away.abbr)} ${pct(1 - pHome)}</span><span class="${homeFav ? 'fav' : ''}">${pct(pHome)} ${esc(e.home.abbr)}</span></div>
        <div class="track"><i style="width:${(100 * (1 - pHome)).toFixed(1)}%;background:${homeFav ? 'var(--line-2)' : 'var(--accent)'}"></i><i style="flex:1;background:${homeFav ? 'var(--accent)' : 'var(--line-2)'}"></i></div>
      </div>`;
    }
    const row = t => `
      <div class="team ${res && res === t.abbr ? 'won' : ''} ${res && res !== t.abbr && res !== 'TIE' ? 'lost' : ''}">
        ${t.logo ? `<img src="${esc(t.logo)}" alt="" width="30" height="30" loading="lazy">` : '<span></span>'}
        <div class="nm"><span class="abbr">${esc(t.abbr)}</span><span class="rec">${esc(t.record)}</span>${e.possession === t.abbr ? '<span class="ball" title="Possession">●</span>' : ''}</div>
        <span class="score">${e.state === 'pre' ? '' : esc(t.score)}</span>
      </div>`;
    const status = e.state === 'pre' ? fmtTime(e.date) : e.state === 'post' ? esc(e.detail || 'Final') : esc(e.detail);
    let pool = '';
    if (c) {
      const parts = [`${e.away.abbr} ${c[e.away.abbr] || 0}`, `${e.home.abbr} ${c[e.home.abbr] || 0}`];
      if (c.HIDDEN) parts.push(`${c.HIDDEN} hidden`);
      if (c.NONE) parts.push(`${c.NONE} no pick`);
      const mine = myPick ? `<span class="chip ${res ? (myPick === res ? 'ok' : 'bad') : 'me'}">You: ${esc(isTeam(myPick) ? myPick : myPick === HIDDEN ? 'hidden' : 'no pick')}${res && isTeam(myPick) ? (myPick === res ? ' ✓' : ' ✗') : ''}</span>` : '';
      pool = `<div class="pool">${mine}<span class="split">Pool ${parts.join(' · ')}</span></div>`;
    }
    return `<article class="game ${e.state}">
      <div class="gtop"><span class="gstatus ${e.state === 'in' ? 'live' : ''} ${e.state === 'post' ? 'final' : ''}">${status}</span>${e.id === tb ? '<span class="tag tb">Tiebreaker</span>' : ''}<span class="net">${esc(e.broadcast)}</span></div>
      ${row(e.away)}${row(e.home)}
      ${e.state === 'in' && e.downDistance ? `<div class="sit">${esc(e.downDistance)}${e.redZone ? ' · <b>red zone</b>' : ''}</div>` : ''}
      ${wpbar}
      ${line ? `<div class="line">${line}</div>` : ''}
      ${pool}
      ${modelHtml(e.id, res)}
    </article>`;
  });
  const note = S.weekData ? '' : `<p class="note">No picks saved for week ${S.week}. Use <b>Import</b> to paste the grid.</p>`;
  const hist = S.weekData ? `<section class="histbox"><h3>Chance to win week ${S.week}</h3><div id="histChart">${S.hist && S.histKey.startsWith(`${S.week}|`) ? histChartHtml() : '<p class="muted small">Working out the week so far…</p>'}</div></section>` : '';
  const nLive = S.board.events.filter(e => e.state === 'in').length;
  return `${note}${renderOddsCard()}${hist}
    <div class="section-title"><h2>Games</h2><span class="muted small">${S.board.events.length} this week${nLive ? ` · ${nLive} live` : ''}</span></div>
    <section class="games">${cards.join('')}</section>`;
}

/** My pick from /my-picks on a game card, with the four analysts behind it. */
function modelHtml(gameId, res) {
  const g = S.mine?.games?.find(x => x.id === gameId);
  if (!g) return '';
  const cls = res && res !== 'TIE' && res !== 'VOID' ? (g.pick === res ? 'ok' : 'bad') : '';
  const rows = Object.entries(g.verdicts || {}).map(([a, v]) =>
    `<li><b class="${res && res !== 'TIE' ? (v.pick === res ? 'ok' : 'bad') : ''}">${esc(v.pick)}</b> ${v.confidence}% <span class="muted">${esc(AGENT_NAMES[a] || a)}: ${esc(v.why)}</span></li>`).join('');
  return `<details class="model"><summary><span class="chip ${cls || 'acc'}">My pick: ${esc(g.pick)} · ${g.confidence}%${cls === 'ok' ? ' ✓' : cls === 'bad' ? ' ✗' : ''}</span><span class="muted">${g.agree} of ${g.of} analysts agree</span></summary><ul>${rows}</ul></details>`;
}

// ---------- Picks ----------
/** Row for my /my-picks consensus in the Picks grid. */
function modelRow(weekData) {
  if (!S.mine?.games?.length) return null;
  const ev = eventsById();
  const byId = new Map(S.mine.games.map(g => [g.id, g]));
  let correct = 0, possible = 0;
  const cells = [...weekData.games].sort((a, b) => a.order - b.order).map(g => {
    const m = byId.get(g.id);
    if (!m) return { value: NONE, state: '' };
    const res = gameResult(ev.get(g.id));
    const state = !res ? 'open' : res === m.pick ? 'win' : 'loss';
    if (state === 'win') correct++;
    if (state === 'open') possible++;
    return { value: m.pick, state };
  });
  return { label: 'My picks (analysts)', cells, correct, max: correct + possible, noWin: true, model: true };
}

function picksTable(weekData, rows, opts = {}) {
  const games = [...weekData.games].sort((a, b) => a.order - b.order);
  const head = games.map(g => `<th class="g ${g.id === weekData.tiebreakGameId ? 'tb' : ''}" title="${esc(g.awayName)} at ${esc(g.homeName)}">${esc(g.away)}<br>${esc(g.home)}</th>`).join('');
  const body = rows.map(r => `<tr class="${r.isMe ? 'me' : ''}${r.model ? ' model' : ''}">
      <th class="pname">${r.pid && opts.scores ? plink(r.pid) : esc(r.label)}</th>
      ${opts.scores ? `<td class="num">${r.correct}</td><td class="num muted">${r.max}</td><td class="num">${r.noWin ? '' : winLabel(r.win, r.max, opts.best ?? 0)}</td>` : ''}
      ${r.cells.map(c => `<td class="pk ${c.state || ''}">${c.value === HIDDEN ? '·' : c.value === NONE ? '—' : esc(c.value)}</td>`).join('')}
    </tr>`).join('');
  return `<div class="tablewrap"><table class="grid">
    <thead><tr><th class="pname">Player</th>${opts.scores ? '<th class="num">W</th><th class="num">Max</th><th class="num" title="Chance to win the week">Win</th>' : ''}${head}</tr></thead>
    <tbody>${body}</tbody></table></div>`;
}

function renderPicks() {
  if (!S.weekData) return `<p class="empty">No picks saved for week ${S.week}. Use <b>Import</b>.</p>`;
  const me = meId();
  const o = odds();
  const scored = scorePlayers(S.weekData, eventsById(), now()).map(s => ({ ...s, label: display(s.pid), isMe: s.pid === me, win: o?.players[s.pid]?.win ?? 0 }));
  scored.sort((a, b) => (b.isMe - a.isMe) || (b.win - a.win) || (b.correct - a.correct) || (b.max - a.max) || a.label.localeCompare(b.label));
  const last = S.weekData.log?.at(-1);
  const best = Math.max(0, ...scored.map(s => s.correct));
  return `<div class="section-title"><h2>Week ${S.week} picks</h2><span class="muted small">${scored.length} players · pasted ${last ? fmtTime(last.at) : '?'}</span></div>
    <div class="only-desktop">
      <div class="legendrow"><span class="pk win">right</span><span class="pk loss">wrong</span><span class="pk open">pending</span><span>· hidden</span><span>— no pick</span><span>Tap a name for their card</span></div>
      ${picksTable(S.weekData, [modelRow(S.weekData), ...scored].filter(Boolean), { scores: true, best })}
    </div>
    <div class="only-phone">${leaderboardHtml(scored, best)}</div>`;
}

/** Phone view of the Picks tab: a ranked list; tapping a player opens their card with their picks. */
function leaderboardHtml(scored, best) {
  const rows = [...scored].sort((a, b) => (b.win - a.win) || (b.correct - a.correct) || (b.max - a.max) || a.label.localeCompare(b.label));
  const me = rows.find(r => r.isMe);
  const maxWin = Math.max(0.01, ...rows.map(r => r.win));
  const row = (r, i) => `<li class="${r.isMe ? 'me' : ''}" data-pid="${esc(r.pid)}">
      <span class="rk ${i < 3 ? `r${i + 1}` : ''}">${i + 1}</span>
      <span class="who">${plink(r.pid)}<span class="muted small">${r.correct} right · max ${r.max}</span></span>
      <span class="pctcell"><span class="mini"><i style="width:${(100 * r.win / maxWin).toFixed(0)}%"></i></span><b>${winLabel(r.win, r.max, best)}</b></span>
    </li>`;
  return `${me ? `<ul class="board"><li class="me pinned" data-pid="${esc(me.pid)}"><span class="rk">★</span><span class="who">${plink(me.pid)}<span class="muted small">${me.correct} right · max ${me.max}</span></span><span class="pctcell"><b>${winLabel(me.win, me.max, best)}</b></span></li></ul>` : ''}
    <ul class="board">${rows.map(row).join('')}</ul>
    <p class="muted small">Ranked by chance to win the week. Tap anyone to see their picks.</p>`;
}

// ---------- Win % over time ----------
/** Me plus the four players most likely to win right now. Colors follow the player, not the rank. */
function histSeries(extra = null) {
  const last = S.hist.at(-1).players;
  const me = meId();
  const peak = p => Math.max(...S.hist.map(h => h.players[p] ?? 0));
  // Most likely now; once the week is settled, the ones who had the best shot along the way.
  const others = Object.keys(last).filter(p => p !== me && p !== extra).sort((a, b) => last[b] - last[a] || peak(b) - peak(a)).slice(0, extra ? 3 : 4);
  if (extra && extra !== me) others.push(extra);
  others.sort((a, b) => display(a).localeCompare(display(b)));
  const s = [];
  if (me && me in last) s.push({ pid: me, label: `${display(me)} (you)`, slot: 1, me: true });
  others.forEach((pid, i) => s.push({ pid, label: display(pid), slot: i + 2 }));
  return s;
}
const histChartHtml = () => lineChart(S.hist, histSeries());

async function loadHistory() {
  if (!S.weekData || !S.board) return;
  const key = `${S.week}|${S.weekData.updatedAt}|${S.board.fetchedAt}`;
  if (S.histKey === key) { const box = $('#histChart'); if (box) attachChartHover(box); return; }
  const run = ++S.histRun;
  try {
    const base = S.replay ? S.replay.real : S.board;
    const pts = await winHistory(S.weekData, base, now(), { cache: S.histCache, current: S.board });
    if (run !== S.histRun) return;
    S.hist = pts; S.histKey = key;
  } catch (e) {
    const box = $('#histChart');
    if (box) box.innerHTML = `<p class="err small">Chart failed: ${esc(e.message)}</p>`;
    return;
  }
  const box = $('#histChart');
  if (box && S.tab === 'live') { box.innerHTML = histChartHtml(); attachChartHover(box); }
  if (S.cardPid && $('#card').open) renderCard();
}

// ---------- Player card ----------
function openCard(pid) {
  S.cardPid = pid;
  const d = $('#card');
  if (!d.dataset.wired) {
    d.dataset.wired = '1';
    d.addEventListener('click', e => { if (e.target === d) d.close(); });   // tap outside closes
    d.addEventListener('close', () => { S.cardPid = null; });
  }
  renderCard();
  if (!d.open) d.showModal();
}

function renderCard() {
  const pid = S.cardPid, d = $('#card');
  if (!pid) return;
  const me = meId();
  let body = '';
  const picks = S.weekData?.picks?.[pid];
  if (picks && S.board) {
    const ev = eventsById();
    const scored = scorePlayers(S.weekData, ev, now());
    const mine = scored.find(s => s.pid === pid);
    const best = Math.max(0, ...scored.map(s => s.correct));
    const o = weekOdds(S.weekData, ev, { now: now(), focus: pid });
    const win = o.players[pid].win;
    const sum = weekSummary(S.weekData, ev, now());
    const [cls, status] = sum.final
      ? (sum.winners.includes(pid) ? ['ok', sum.winners.length > 1 ? `Split week ${S.week} (${sum.winners.length} ways)` : `Won week ${S.week}`] : ['', 'Week over'])
      : mine.max < best ? ['bad', "Out: can't catch the leader"]
      : win >= 0.995 ? ['ok', 'All but certain']
      : win === 0 ? ['bad', 'Alive on paper, no way through in 10,000 sims']
      : ['', 'Alive'];
    const needs = o.swing.filter(s => s.ifTeam != null && s.ifOther != null && s.ifTeam - s.ifOther >= 0.01).slice(0, 8);
    const pickOf = gid => { const v = picks[gid] ?? NONE; return isTeam(v) ? `picked ${esc(v)}` : v === HIDDEN ? 'pick hidden' : 'no pick'; };
    const chartSeries = S.hist && S.histKey.startsWith(`${S.week}|`)
      ? (pid === me ? [{ pid, label: `${display(pid)} (you)`, slot: 1, me: true }]
        : [...(me && me in S.hist.at(-1).players ? [{ pid: me, label: `${display(me)} (you)`, slot: 1 }] : []), { pid, label: display(pid), slot: 2, me: true }])
      : null;
    body = `<p><span class="badge ${cls}">${esc(status)}</span></p>
      <div class="stats">
        <div><span class="muted small">Right</span><b>${mine.correct}</b></div>
        <div><span class="muted small">Max</span><b>${mine.max}</b></div>
        <div><span class="muted small">Win week</span><b>${winLabel(win, mine.max, best)}</b></div>
        <div><span class="muted small">Projected</span><b>${o.players[pid].expCorrect.toFixed(1)}</b></div>
      </div>
      ${needs.length ? `<h3>Needs</h3><p class="muted small">Chance to win the week if each result goes the wrong way → the right way.</p>
        <ul class="needs">${needs.map(s => `<li><b>${esc(s.team)}</b> <span class="muted">over ${esc(s.other)} · ${pickOf(s.gameId)}</span>${s.ifOther < 0.005 ? ' <span class="badge bad">must win</span>' : ''}<span class="num">${pct(s.ifOther)} → ${pct(s.ifTeam)}</span></li>`).join('')}</ul>`
        : sum.final ? '' : '<p class="muted small">No single game moves their chances much right now.</p>'}
      ${chartSeries ? `<h3>Chance over the week</h3>${lineChart(S.hist, chartSeries)}` : ''}`;
  } else {
    body = `<p class="muted">No picks for week ${S.week}.</p>`;
  }
  const sr = S.seasonData?.rows.find(r => r.pid === pid);
  const so = S.seasonData?.odds?.players?.[pid];
  if (sr) body += `<h3>Season</h3><p>${sr.total} right · rank ${sr.rank} of ${S.seasonData.rows.length} · ${fmtWins(sr.wins)} weekly win${sr.wins === 1 ? '' : 's'}${sr.wonWeeks?.length ? ` (week${sr.wonWeeks.length === 1 ? '' : 's'} ${sr.wonWeeks.join(', ')})` : ''}${sr.avgMiss != null ? ` · average Monday miss ${sr.avgMiss.toFixed(1)}` : ''}</p>`;
  if (sr && so) body += `<p class="small">Season prize odds: 1st ${pct(so.p1)} · 2nd ${pct(so.p2)} · 3rd ${pct(so.p3)} · projected ${so.expTotal.toFixed(1)} right after week 18</p>`;
  // Their picks this week, game by game.
  if (picks && S.weekData) {
    const cells = scorePlayers(S.weekData, eventsById(), now()).find(s => s.pid === pid)?.cells || [];
    const games = new Map(S.weekData.games.map(g => [g.id, g]));
    body += `<h3>Picks this week</h3><div class="picklist">${cells.map(c => {
      const g = games.get(c.gameId);
      const v = c.value === HIDDEN ? 'hidden' : c.value === NONE ? 'no pick' : c.value;
      return `<div class="pickrow"><span class="muted small">${esc(g?.away)} @ ${esc(g?.home)}</span><span class="pk ${c.state}">${esc(v)}</span></div>`;
    }).join('')}</div>`;
  }
  // Avatar letters from "Last, First" -> "FL" (the roster's initials can be longer, to stay unique).
  const [last = '', first = ''] = (S.roster.find(p => p.id === pid)?.name || display(pid)).replace(/["“”][^"“”]*["“”]/g, '').split(',').map(x => x.trim());
  const initials = ((first[0] || '') + (last[0] || '')).toUpperCase() || '?';
  d.innerHTML = `<div class="head"><span class="avatar">${esc(initials)}</span><h2>${esc(display(pid))}${pid === me ? ' (you)' : ''}</h2><button id="cardClose">Close</button></div><div class="body">${body}</div>`;
  $('#cardClose').onclick = () => d.close();
  attachChartHover(d);
}

// ---------- Sweat: a game-by-game dashboard; tap a game for what it does to your week, season and rivals ----------
const teamLogo = (gid, abbr) => { const e = eventsById().get(gid); const t = e && [e.away, e.home].find(x => x.abbr === abbr); return t?.logo ? `<img src="${esc(t.logo)}" alt="">` : ''; };
const pctS = x => (x == null ? '–' : x > 0 && x < 0.005 ? '<1%' : x > 0.995 && x < 1 ? '>99%' : pct(x));
/** "Last, F." for tight spots. */
const shortName = pid => { const [l = '', f = ''] = display(pid).replace(/["“”][^"“”]*["“”]/g, '').split(',').map(x => x.trim()); return f ? `${l}, ${f[0]}.` : l; };

/**
 * Is `me` mathematically out of the week? Returns the player who has them beat, or null.
 * Out when someone leads you by more picks than the games left where your picks differ: every game
 * you both picked the same way moves you both, so only the differing ones can close the gap.
 * Hidden or missing picks on a game count as differing (they could still go your way).
 */
function eliminatedBy(wk, scored, me) {
  const mine = scored.find(s => s.pid === me);
  if (!wk || !mine) return null;
  const open = wk.games.filter(g => !gameResult(eventsById().get(g.id)));
  let worst = null;
  for (const s of scored) {
    const ahead = s.correct - mine.correct;
    if (s.pid === me || ahead <= 0) continue;
    const differ = open.filter(g => { const a = wk.picks[me]?.[g.id], b = wk.picks[s.pid]?.[g.id]; return !(isTeam(a) && isTeam(b) && a === b); }).length;
    if (ahead > differ && (!worst || ahead - differ > worst.ahead - worst.differ)) worst = { pid: s.pid, ahead, differ };
  }
  return worst;
}

function renderSweat(v) {
  v.innerHTML = sweatHtml(S.seasonData);
  wireSweat(v);
  const run = ++S.sweatRun;
  (async () => {
    const st = await loadSeason();
    st.odds = await seasonPrizeOdds(st);
    if (run !== S.sweatRun) return;
    S.seasonData = st;
    if (S.tab === 'sweat') { v.innerHTML = sweatHtml(st); wireSweat(v); }
  })().catch(e => { if (S.tab === 'sweat') v.insertAdjacentHTML('beforeend', `<p class="err">Season odds failed: ${esc(e.message)}</p>`); });
}

/** Remember which games are expanded, so live refreshes don't close them. */
function wireSweat(v) {
  v.querySelectorAll('details.sg').forEach(d => d.addEventListener('toggle', () => {
    if (d.open) S.sweatOpen.add(d.dataset.gid); else S.sweatOpen.delete(d.dataset.gid);
  }));
}

function sweatHtml(st) {
  if (!S.board) return `<p class="empty">Score feed unavailable${S.feedError ? `: ${esc(S.feedError)}` : ''}.</p>`;
  const me = meId();
  const ev = eventsById();
  const wk = S.weekData;
  const o = wk ? odds() : null;
  const scored = wk ? scorePlayers(wk, ev, now()) : [];
  const mine = scored.find(s => s.pid === me);
  const best = Math.max(0, ...scored.map(s => s.correct));
  const sum = wk ? weekSummary(wk, ev, now()) : null;
  const win = o?.players[me]?.win;
  // Truly out: someone leads you by more picks than the games left where your picks differ.
  const elim = mine && !sum?.final ? eliminatedBy(wk, scored, me) : null;
  const longShot = !!mine && !sum?.final && !elim && win === 0;   // can still win on paper; no simulated path
  const out = !!elim;
  const so = st?.odds && !st.odds.error ? st.odds : null;
  const sMine = so?.players[me];
  const row = st?.rows?.find(r => r.pid === me);
  // Season effects come from the week the season simulation is playing out.
  const seasonWeek = S.week === S.currentWeek;

  // ---- tiles ----
  let weekTile;
  if (!wk) weekTile = `<div class="tile"><span class="eyebrow">Week ${S.week}</span><b class="muted">–</b><span class="small muted">no picks saved</span></div>`;
  else if (sum?.final) weekTile = `<div class="tile"><span class="eyebrow">Week ${S.week}</span><b class="${sum.winners.includes(me) ? 'ok' : 'muted'}">${sum.winners.includes(me) ? 'Won' : 'Over'}</b><span class="small muted">${mine ? `${mine.correct} right` : ''}</span></div>`;
  else if (!mine) weekTile = `<div class="tile"><span class="eyebrow">Week ${S.week}</span><b class="muted">–</b><span class="small muted">not in this week</span></div>`;
  else if (elim) weekTile = `<div class="tile out"><span class="eyebrow">Week ${S.week}</span><b class="bad">Out</b><span class="small muted">${esc(shortName(elim.pid))} is ${elim.ahead} ahead; you differ on ${elim.differ ? `only ${elim.differ} game${elim.differ === 1 ? '' : 's'}` : 'no games'} left</span></div>`;
  else if (longShot) weekTile = `<div class="tile out"><span class="eyebrow">Week ${S.week}</span><b class="bad">~0%</b><span class="small muted">still possible on paper, but no path in 10,000 sims</span></div>`;
  else weekTile = `<div class="tile"><span class="eyebrow">Week ${S.week}</span><b class="acc">${winLabel(win, mine.max, best)}</b><span class="small muted">to win · ${mine.correct} right · max ${mine.max}</span></div>`;
  const seasonTile = `<div class="tile"><span class="eyebrow">Season top 3</span><b class="acc">${sMine ? pctS(sMine.top3) : '…'}</b><span class="small muted">${row ? `rank ${row.rank} · ${row.total} right` : 'working it out'}</span></div>`;

  // ---- games ----
  // Only the games that matter: not over yet, and the result moves your week or season odds by 3 points or more
  // (smaller effects are mostly simulation noise).
  const impactOf = e => {
    if (gameResult(e)) return 0;
    const ws = o?.swing.find(x => x.gameId === e.id), ss = seasonWeek ? so?.swing?.find(x => x.gameId === e.id) : null;
    const w = !out && ws?.ifTeam != null && ws?.ifOther != null ? ws.ifTeam - ws.ifOther : 0;
    const sz = ss?.ifTeam != null && ss?.ifOther != null ? ss.ifTeam - ss.ifOther : 0;
    return Math.max(w, sz);
  };
  const events = S.board.events.filter(e => impactOf(e) >= 0.03).sort((a, b) => impactOf(b) - impactOf(a));
  const leftCount = S.board.events.filter(e => !gameResult(e)).length;
  const rivals = st?.rows ? st.rows.filter(r => r.pid !== me && (Math.abs(r.total - (row?.total ?? 0)) <= 3 || r.rank <= 3)).sort((a, b) => b.total - a.total).slice(0, 8) : [];
  const pickOf = (pid, gid) => wk?.picks?.[pid]?.[gid];
  const rivalLine = (gid, team) => {
    const mineP = pickOf(me, gid);
    if (!seasonWeek || !isTeam(mineP) || !rivals.length) return '';
    const net = r => { const p = pickOf(r.pid, gid); return isTeam(p) ? (mineP === team ? 1 : 0) - (p === team ? 1 : 0) : 0; };
    const gain = rivals.filter(r => net(r) > 0), lose = rivals.filter(r => net(r) < 0);
    const names = l => l.map(r => esc(shortName(r.pid))).join(', ');
    if (!gain.length && !lose.length) return `<div class="fx"><span class="k">Rivals</span><span class="muted">all picked the same side as you</span></div>`;
    return `<div class="fx"><span class="k">Rivals</span><span>if ${esc(team)} wins: ${gain.length ? `<span class="ok">+1 on ${names(gain)}</span>` : ''}${gain.length && lose.length ? ' · ' : ''}${lose.length ? `<span class="bad">−1 on ${names(lose)}</span>` : ''}</span></div>`;
  };
  const card = e => {
    const res = gameResult(e);
    const ws = o?.swing.find(s => s.gameId === e.id);
    const ss = seasonWeek ? so?.swing?.find(s => s.gameId === e.id) : null;
    const wDiff = ws && ws.ifTeam != null && ws.ifOther != null && !out ? ws.ifTeam - ws.ifOther : 0;
    const sDiff = ss && ss.ifTeam != null && ss.ifOther != null ? ss.ifTeam - ss.ifOther : 0;
    // Who to root for: the side that helps you more, this week if you're alive, else the season.
    const root = res ? null : wDiff >= 0.005 && wDiff >= sDiff ? ws.team : sDiff >= 0.003 ? ss.team : null;
    const line = wk?.lines?.[e.id] || e.line;
    const pHome = res ? null : o?.games[e.id]?.pHome ?? winProbHome(e, line);
    const shown = root ?? (pHome != null ? (pHome >= 0.5 ? e.home.abbr : e.away.abbr) : null);
    const pShown = shown == null ? null : shown === e.home.abbr ? pHome : 1 - pHome;
    const status = e.state === 'in' ? `<span class="gstatus live">${esc(e.detail)}</span>`
      : e.state === 'pre' ? `<span class="gstatus">${esc(fmtTime(e.date))}</span>`
      : `<span class="gstatus final">${esc(e.detail || 'Final')}</span>`;
    const myPick = pickOf(me, e.id);
    const tm = t => `<div class="sgt ${res && res === t.abbr ? 'won' : ''} ${res && res !== t.abbr && res !== 'TIE' ? 'lost' : ''} ${root === t.abbr ? 'root' : ''}">
        ${t.logo ? `<img src="${esc(t.logo)}" alt="">` : '<span></span>'}<span class="abbr">${esc(t.abbr)}</span>${e.possession === t.abbr ? '<span class="ball">●</span>' : ''}
        <span class="score">${e.state === 'pre' ? '' : esc(t.score)}</span></div>`;
    const impact = sDiff >= 0.005 ? `<span class="impact" title="Season top-3 chance if ${esc(ss.team)} wins vs loses">+${Math.round(100 * sDiff)} season</span>`
      : wDiff >= 0.005 ? `<span class="impact" title="Week chance if ${esc(ws.team)} wins vs loses">+${Math.round(100 * wDiff)} week</span>` : '';
    const right = res
      ? (isTeam(myPick) ? `<span class="chip ${myPick === res ? 'ok' : 'bad'}">You ${esc(myPick)} ${myPick === res ? '✓' : '✗'}</span>` : '')
      : `${root ? '<span class="rootlbl">Root for</span>' : '<span class="rootlbl">Win %</span>'}<span class="wpbig ${root ? 'acc' : ''}">${pShown != null ? `${esc(shown)} ${pct(pShown)}` : ''}</span>${impact}`;
    // Expanded detail.
    const c = poolCounts(e.id);
    const split = `${esc(e.away.abbr)} ${c[e.away.abbr] || 0} · ${esc(e.home.abbr)} ${c[e.home.abbr] || 0}${c.HIDDEN ? ` · ${c.HIDDEN} hidden` : ''}`;
    const model = S.mine?.games?.find(x => x.id === e.id);
    const fx = [
      !res && wDiff >= 0.005 ? `<div class="fx"><span class="k">This week</span><span>win chance <span class="from">${pctS(ws.ifOther)}</span> → <span class="to">${pctS(ws.ifTeam)}</span> if ${esc(ws.team)} wins</span></div>` : '',
      !res && ss && Math.abs(sDiff) >= 0.003 ? `<div class="fx"><span class="k">Season</span><span>top 3 <span class="from">${pctS(ss.ifOther)}</span> → <span class="to">${pctS(ss.ifTeam)}</span> if ${esc(ss.team)} wins</span></div>` : '',
      !res && ss ? rivalLine(e.id, ss.team) : '',
      wk ? `<div class="fx"><span class="k">Picks</span><span>you: ${esc(isTeam(myPick) ? myPick : myPick === HIDDEN ? 'hidden' : 'no pick')} · pool ${split}</span></div>` : '',
      model ? `<div class="fx"><span class="k">Analysts</span><span>${esc(model.pick)} ${model.confidence}% · ${model.agree} of ${model.of} agree</span></div>` : '',
      line ? `<div class="fx"><span class="k">Line</span><span class="muted">${esc(line.details || 'EVEN')}${line.overUnder != null ? ` · O/U ${line.overUnder}` : ''}</span></div>` : '',
    ].join('');
    return `<details class="sg ${e.state}" data-gid="${esc(e.id)}"${S.sweatOpen.has(e.id) ? ' open' : ''}>
      <summary><div class="sgs">${status}</div><div class="sgteams">${tm(e.away)}${tm(e.home)}</div><div class="sgr">${right}</div></summary>
      <div class="sgfx">${fx || '<div class="fx muted">Nothing riding on this one for you.</div>'}</div>
    </details>`;
  };
  const hidden = wk ? Object.values(wk.picks).reduce((n, p) => n + Object.values(p).filter(x => x === HIDDEN).length, 0) : 0;
  const rivalsHtml = rivals.length && so ? `<div class="section-title"><h2>Rivals</h2><span class="muted small">season gap · top-3 chance</span></div>
    <ul class="board">${rivals.map(r => {
      const gap = r.total - (row?.total ?? 0);
      return `<li data-pid="${esc(r.pid)}"><span class="rk ${r.rank <= 3 ? `r${r.rank}` : ''}">${r.rank}</span><span class="who">${plink(r.pid)}</span><span class="pctcell"><b class="${gap > 0 ? 'bad' : gap < 0 ? 'ok' : 'muted'}">${gap > 0 ? `+${gap}` : gap < 0 ? `−${-gap}` : 'tied'}</b><span class="muted small">${pctS(so.players[r.pid]?.top3)}</span></span></li>`;
    }).join('')}</ul>` : '';
  return `<div class="tiles">${weekTile}${seasonTile}</div>
    <div class="section-title"><h2>Games that matter</h2><span class="muted small">${events.length} of ${leftCount} left · biggest first · tap for details</span></div>
    ${hidden ? `<p class="note2">${hidden} picks still hidden: re-paste after the noon Central lock for exact effects.</p>` : ''}
    ${events.length ? `<div class="sgl">${events.map(card).join('')}</div>`
      : `<p class="empty">${leftCount ? (so ? 'None of the games left moves your odds by 3 points or more.' : 'Working out which games matter…') : 'All games are over this week.'}</p>`}
    ${rivalsHtml}`;
}

// ---------- Season ----------
const fmtWins = w => (Number.isInteger(w) ? String(w) : w.toFixed(1));

async function loadSeason() {
  const saved = S.index?.weeks?.[S.season] || [];
  const mineWeeks = S.index?.mypicks?.[S.season] || [];
  const weeks = [...new Set([...saved, ...mineWeeks, ...(S.weekData && !S.weekData.demo ? [S.week] : [])])];
  const [list, snapRaw] = await Promise.all([Promise.all(weeks.map(async w => {
    if (w === S.week && S.board) return { week: w, data: S.weekData, mine: S.mine, events: eventsById() };
    let c = S.pastWeeks.get(w);
    if (!c) {
      const [data, mine] = await Promise.all([
        loadJSON(`data/${S.season}/week-${w}.json`, null),
        loadJSON(`data/${S.season}/mypicks/week-${w}.json`, null),
      ]);
      if (!data && !mine) return null;
      const board = await fetchScoreboard(S.season, w);
      c = { data, mine, board };
      if (board.events.every(e => e.state === 'post')) S.pastWeeks.set(w, c);   // finished weeks never change
    }
    return { week: w, data: c.data, mine: c.mine, events: new Map(c.board.events.map(e => [e.id, e])) };
  })), loadJSON(`data/${S.season}/standings.json`, null)]);   // the pool's own standings, pasted on this tab
  const winnersRaw = await loadJSON(`data/${S.season}/winners.json`, null);   // past weekly winners from the pool's results pages
  const ok = list.filter(Boolean);
  const snap = snapRaw ? { ...snapRaw, rows: snapRaw.rows.map(r => ({ ...r, pid: pidForKey(r.key, r.name) })) } : null;
  const pastWinners = Object.entries(winnersRaw?.weeks || {}).map(([w, x]) => ({ week: +w, pids: x.winners.map(p => pidForKey(p.key, p.name)) }));
  const st = seasonStandings(ok.filter(x => x.data), now(), snap, pastWinners);
  st.snap = snapRaw;
  st.inputs = ok;
  const me = meId();
  st.analysts = analystRecord(ok.filter(x => x.mine).map(x => ({ mine: x.mine, events: x.events, myPoolPicks: x.data?.picks?.[me] })));
  return st;
}

/** Roster id for a name in the pool's standings; a name not in the roster gets its own id and is shown as written. */
function pidForKey(key, name) {
  const p = S.roster.find(x => x.key === key || (x.aliases || []).includes(key));
  if (p) return p.id;
  S.extraNames[`x:${key}`] = name;
  return `x:${key}`;
}

function analystsHtml(rec) {
  const order = ['consensus', 'scheme', 'situational', 'injury', 'market', 'you'];
  const rows = order.filter(k => rec[k]);
  if (!rows.length) return '';
  const label = k => (k === 'you' ? 'You (your pool picks, same games)' : AGENT_NAMES[k] || k);
  return `<h3>My analysts</h3>
    <div class="tablewrap"><table><thead><tr><th>Source</th><th class="num">Right</th><th class="num">Graded</th><th class="num">Hit rate</th></tr></thead>
    <tbody>${rows.map(k => { const r = rec[k]; return `<tr class="${k === 'consensus' ? 'me' : ''}"><th>${esc(label(k))}</th><td class="num">${r.right}</td><td class="num">${r.graded}</td><td class="num">${r.graded ? Math.round((100 * r.right) / r.graded) + '%' : '–'}</td></tr>`; }).join('')}</tbody></table></div>
    <p class="muted small">Every game /my-picks has picked this season, graded once final. Ties don't count.</p>`;
}

async function renderSeason(v) {
  if (S.seasonData) { v.innerHTML = seasonHtml(S.seasonData); wireSeason(v); }
  else v.innerHTML = '<p class="muted">Adding up the season…</p>';
  const run = ++S.seasonRun;
  let st;
  try { st = await loadSeason(); } catch (e) {
    if (run === S.seasonRun && S.tab === 'season' && !S.seasonData) v.innerHTML = `<p class="err">Could not load the season: ${esc(e.message)}</p>`;
    return;
  }
  if (run !== S.seasonRun) return;
  st.odds = S.seasonData?.odds;   // keep showing the last odds while new ones are worked out
  S.seasonData = st;
  if (S.tab === 'season') { v.innerHTML = seasonHtml(st); wireSeason(v); }
  const odds = await seasonPrizeOdds(st).catch(e => ({ error: e.message }));
  if (run !== S.seasonRun) return;
  st.odds = odds;
  if (S.tab === 'season') { v.innerHTML = seasonHtml(st); wireSeason(v); }
}

// ---------- Season prize odds ----------
/** 1st/2nd/3rd chances for the season prize. Cached for a minute: it's a few seconds of work on a phone. */
async function seasonPrizeOdds(st) {
  const W = S.currentWeek;
  const cur = st.inputs.find(x => x.week === W && x.data);
  const live = cur && !cur.data.games.every(g => gameResult(cur.events.get(g.id)));
  const start = cur ? W + 1 : W;                       // a week not saved here is simulated whole
  const futureWeeks = [];
  await Promise.all(Array.from({ length: Math.max(0, 19 - start) }, (_, i) => start + i).map(async w => {
    if (S.gameCounts[w] == null) {
      try { S.gameCounts[w] = (await fetchScoreboard(S.season, w)).events.length || 16; } catch { S.gameCounts[w] = 16; }
    }
  }));
  for (let w = start; w <= 18; w++) futureWeeks.push(S.gameCounts[w]);
  const key = `${S.season}|${W}|${Math.floor(now() / 60e3)}|${cur?.data.updatedAt}|${st.snap?.pastedAt}|${st.rows.length}`;
  if (S.seasonOddsCache?.key === key) return S.seasonOddsCache.odds;
  // How often each player enters a week, from the pool's "Weeks Entered".
  const enter = {};
  for (const r of st.snap?.rows || []) enter[pidForKey(r.key, r.name)] = r.weeksEntered / Math.max(1, st.snap.week);
  const cal = calibrate(st.inputs.filter(x => x.data).map(x => ({ data: x.data, events: x.events })));
  await new Promise(r => setTimeout(r, 30));          // let the table paint first
  const odds = seasonOdds({ rows: st.rows, current: live ? { week: W, data: cur.data, events: cur.events } : null, futureWeeks, enter, cal, now: now(), focus: meId() });
  odds.cal = cal;
  S.seasonOddsCache = { key, odds };
  return odds;
}

function seasonOddsCard(st) {
  const o = st.odds;
  if (!o) return `<section class="odds"><div class="muted">Working out season prize odds…</div></section>`;
  if (o.error) return `<p class="err small">Season odds failed: ${esc(o.error)}</p>`;
  const me = meId();
  const mine = o.players[me];
  const myRow = st.rows.find(r => r.pid === me);
  const p = x => (x > 0 && x < 0.005 ? '<1%' : pct(x));
  // Podium: the most likely 1st, then the most likely 2nd among the rest, then 3rd.
  const all = Object.entries(o.players);
  const pick = (k, skip) => all.filter(([pid]) => !skip.includes(pid)).sort((a, b) => b[1][k] - a[1][k])[0];
  const f = pick('p1', []), s2 = pick('p2', [f?.[0]]), t3 = pick('p3', [f?.[0], s2?.[0]]);
  const shortName = pid => { const [l = '', f = ''] = display(pid).replace(/["“”][^"“”]*["“”]/g, '').split(',').map(x => x.trim()); return f ? `${l}, ${f[0]}.` : l; };
  const spot = (cls, place, e, k) => `<div class="spot ${cls}">${e ? `<button class="plink who" data-pid="${esc(e[0])}" title="${esc(display(e[0]))}">${esc(shortName(e[0]))}</button><span class="p">${p(e[1][k])}</span>` : ''}<div class="step">${place}</div></div>`;
  const top3 = all.sort((a, b) => b[1].top3 - a[1].top3).slice(0, 5);
  const t3max = Math.max(0.01, ...top3.map(([, x]) => x.top3));
  return `<section class="odds">
    <div>${mine ? `<div class="eyebrow">Season prize · your odds</div>
        <div class="big"><b>${p(mine.top3)}</b> <span>chance to finish top 3</span></div>
        <div class="meter"><i style="width:${(100 * mine.top3).toFixed(1)}%"></i></div>
        <div class="statrow"><span class="chip">1st ${p(mine.p1)}</span><span class="chip">2nd ${p(mine.p2)}</span><span class="chip">3rd ${p(mine.p3)}</span></div>
        <div class="statrow">${myRow ? `<span class="chip me">Rank ${myRow.rank} · ${myRow.total} right</span>` : ''}<span class="chip">projected ${mine.expTotal.toFixed(1)}</span></div>`
      : `<div class="eyebrow">Season prize</div><div class="muted">You (${esc(S.config.me)}) are not in the season standings.</div>`}
      <div class="note2">${o.weeksLeft} week${o.weeksLeft === 1 ? '' : 's'} left, simulated ${o.sims.toLocaleString()} times. The pool's favorite wins ${Math.round(o.cal.q * 100)}% of games; players side with the pool ${Math.round(o.cal.fPool * 100)}% of the time. Each spot shows the likeliest player for it.</div>
    </div>
    <div><div class="eyebrow">Most likely podium</div>
      <div class="podium">${spot('s2', '2ND', s2, 'p2')}${spot('s1', '1ST', f, 'p1')}${spot('s3', '3RD', t3, 'p3')}</div>
      <h3>Most likely top 3</h3>
      <ul class="rank-list">${top3.map(([pid, x]) => `<li class="${pid === me ? 'me' : ''}">${plink(pid)}<span class="num">${p(x.top3)}</span><span class="bar"><i style="width:${(100 * x.top3 / t3max).toFixed(1)}%"></i></span></li>`).join('')}</ul>
    </div>
  </section>`;
}

function seasonHtml(st) {
  const paste = standingsPasteHtml(st);
  if (!st.rows.length) return `<p class="empty">No weeks saved yet. Use <b>Import</b>, or paste the pool's season standings below.</p>${paste}${analystsHtml(st.analysts || {})}`;
  const me = meId();
  const hasMiss = st.rows.some(r => r.avgMiss != null);
  const { key, dir } = S.seasonSort;
  const val = r => key === 'rank' ? r.rank : key === 'name' ? display(r.pid).toLowerCase() : key === 'total' ? r.total
    : key === 'before' ? r.before : key === 'wins' ? r.wins
    : key === 'p1' || key === 'p2' || key === 'p3' ? (st.odds?.players?.[r.pid]?.[key] ?? -1) : key === 'miss' ? (r.avgMiss ?? Infinity) : (r.byWeek[key.slice(1)]?.correct ?? -1);
  const rows = [...st.rows].sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * dir || a.rank - b.rank; });
  const th = (k, label, cls = 'num', title = '') => `<th class="sort ${cls} ${key === k ? 'on' : ''}" data-sort="${k}"${title ? ` title="${esc(title)}"` : ''}>${label}${key === k ? (dir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
  const B = st.before;
  const from = B ?? 1;
  const missing = Array.from({ length: Math.max(0, Math.min(S.currentWeek, 18) - from + 1) }, (_, i) => from + i).filter(w => !st.weeks.includes(w));
  const notes = [];
  if (B) notes.push(`Weeks 1–${B - 1}: the pool's own standings, pasted ${fmtDay(st.snap.pastedAt)}. From week ${B} on: the grids saved here${st.weeks.length ? ` (week${st.weeks.length === 1 ? '' : 's'} ${st.weeks.join(', ')})` : ''}. Weeks still being played count what's right so far.`);
  else notes.push(`Totals from ${st.weeks.length} saved week${st.weeks.length === 1 ? '' : 's'} (${st.weeks.join(', ')}). Weeks still being played count what's right so far. Paste the pool's season standings below to add the weeks before that.`);
  if (missing.length) notes.push(`Not saved yet: week${missing.length === 1 ? '' : 's'} ${missing.join(', ')}. To add one, choose it in the week menu at the top, then paste that week's grid on Import.`);
  if (!B && !hasMiss) notes.push("Monday-total guesses aren't in the pasted grid (they show as XX), so tied weeks are split and the season tiebreaker (average Monday miss) can't be worked out yet.");
  const pw = st.pastWins || [];
  if (B) notes.push(`Avg miss (the season tiebreaker) is the pool's number for weeks 1–${B - 1}. ${pw.length ? `Weeks won: weeks ${pw[0]}–${pw.at(-1)} from the pool's results pages, later weeks from the grids saved here.` : `Weekly wins count from week ${B} on.`}`);
  const od = st.odds?.players;
  const p1max = Math.max(0.01, ...Object.values(od || {}).map(x => x.p1));
  const op = (pid, k) => {
    const x = od?.[pid]?.[k];
    if (x == null) return '';
    const txt = x === 0 ? '<span class="muted">–</span>' : x < 0.005 ? '<1%' : pct(x);
    return k === 'p1' ? `<span class="pctcell"><span class="mini"><i style="width:${(100 * x / p1max).toFixed(0)}%"></i></span>${txt}</span>` : txt;
  };
  return `<section class="season">
    ${seasonOddsCard(st)}
    ${notes.filter(Boolean).map(n => `<p class="muted small">${esc(n)}</p>`).join('')}
    <div class="tablewrap"><table>
      <thead><tr>${th('rank', '#')}${th('name', 'Player', 'pname')}${th('total', 'Right')}${od ? th('p1', '1st', 'num', 'Chance to win the season prize') + th('p2', '2nd') + th('p3', '3rd') : ''}${hasMiss ? th('miss', 'Avg miss', 'num', 'Average distance from the Monday-night total (season tiebreaker)') : ''}${th('wins', 'Weeks won')}
        ${B ? th('before', `Wk 1–${B - 1}`, 'num', "From the pool's standings") : ''}${st.weeks.map(w => th(`w${w}`, `W${w}`)).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr class="${r.pid === me ? 'me' : ''}">
        <td class="num"><span class="rk ${r.rank <= 3 ? `r${r.rank}` : ''}">${r.rank}</span></td><th class="pname">${plink(r.pid)}</th>
        <td class="num"><b>${r.total}</b></td>
        ${od ? `<td class="num">${op(r.pid, 'p1')}</td><td class="num">${op(r.pid, 'p2')}</td><td class="num">${op(r.pid, 'p3')}</td>` : ''}
        ${hasMiss ? `<td class="num">${r.avgMiss != null ? r.avgMiss.toFixed(2) : ''}</td>` : ''}
        <td class="num">${r.wins ? fmtWins(r.wins) : ''}</td>
        ${B ? `<td class="num muted">${r.before ?? ''}</td>` : ''}
        ${st.weeks.map(w => { const b = r.byWeek[w]; return `<td class="num wk ${b?.won ? 'won' : ''} ${b && !b.final ? 'open' : ''}" ${b?.won ? 'title="Won the week"' : ''}>${b ? b.correct : ''}</td>`; }).join('')}
      </tr>`).join('')}</tbody>
    </table></div>
    <p class="muted small">Tap a column to sort. Green = won that week; grey italics = week not finished.</p>
    ${paste}
    ${analystsHtml(st.analysts || {})}
  </section>`;
}

const fmtDay = iso => (iso ? new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '?');

function standingsPasteHtml(st) {
  return `<details class="stimport"${st.snap ? '' : ' open'}><summary>${st.snap ? "Update from the pool's season standings" : "Add the pool's season standings"}</summary>
    <p class="small">On footballfrenzyonline.com, open <b>Regular Season Correct Picks Standings</b>, select the whole table (from <b>Rank</b> to the last player), copy, and paste here. Do this once; after that every week you import is added on. Paste again any time to re-sync with the pool's numbers.</p>
    <textarea id="stPaste" rows="6" placeholder="Paste the standings table here"></textarea>
    <div class="actions"><button id="stRead" class="primary">Read standings</button></div>
    <div id="stMsg"></div>
  </details>`;
}

function wireSeason(v) {
  v.querySelectorAll('th[data-sort]').forEach(h => h.onclick = () => {
    const k = h.dataset.sort, cur = S.seasonSort;
    const firstDir = k === 'rank' || k === 'name' || k === 'miss' ? 1 : -1;
    S.seasonSort = cur.key === k ? { key: k, dir: -cur.dir } : { key: k, dir: firstDir };
    v.innerHTML = seasonHtml(S.seasonData); wireSeason(v);
  });
  const read = v.querySelector('#stRead');
  if (read) read.onclick = () => readStandings($('#stPaste').value);
}

/** Reads a pasted standings table, shows what it found, and saves it as the season's starting point. */
async function readStandings(text) {
  const msg = $('#stMsg');
  const { rows, errors } = parseStandings(text);
  if (!rows.length) { msg.innerHTML = `<p class="err">${errors.map(esc).join('<br>')}</p>`; return; }
  // Which week it was pasted in, and which of that week's games were already final (the pool counts them).
  const W = S.currentWeek;
  let board;
  try { board = W === S.week && S.board ? S.board : await fetchScoreboard(S.season, W); } catch (e) { msg.innerHTML = `<p class="err">Could not reach the score feed: ${esc(e.message)}</p>`; return; }
  const finals = board.events.filter(e => e.state === 'post').map(e => e.id);
  const unmatched = rows.filter(r => !S.roster.some(p => p.key === r.key || (p.aliases || []).includes(r.key)));
  const savedW = (S.index?.weeks?.[S.season] || []).includes(W);
  const data = { season: S.season, week: W, pastedAt: new Date().toISOString(), includedGames: finals, rows };
  const what = finals.length === 0 ? `weeks 1–${W - 1}`
    : finals.length === board.events.length ? `weeks 1–${W}` : `weeks 1–${W - 1} plus the ${finals.length} finished game${finals.length === 1 ? '' : 's'} of week ${W}`;
  msg.innerHTML = `<p class="${errors.length || unmatched.length ? 'warn' : 'ok'}">Read ${rows.length} players (leader: ${esc(rows[0].name)}, ${rows[0].total}). Counts ${what}.
      ${unmatched.length ? `<br>Not in the player list yet, shown as written: ${unmatched.map(r => esc(r.name)).join(', ')}.` : ''}
      ${errors.length ? `<br>${errors.map(esc).join('<br>')}` : ''}
      ${finals.length && !savedW ? `<br>Week ${W}'s grid isn't saved here, so its finished games stay counted as the pool had them. Import week ${W} to see it week by week.` : ''}</p>
    <div class="actions"><button id="stSave" class="primary">Save standings</button></div>`;
  $('#stSave').onclick = async () => {
    if (needsToken()) { msg.insertAdjacentHTML('beforeend', '<p class="err">This browser isn\'t set up to save yet. Add your GitHub token on the Import tab, then come back and save.</p>'); return; }
    const btn = $('#stSave'); btn.disabled = true; btn.textContent = 'Saving…';
    let res;
    try { res = await saveFiles([{ path: `data/${S.season}/standings.json`, data }], { config: S.config, message: `Season standings from the pool: ${rows.length} players, ${what}` }); }
    catch (e) { btn.disabled = false; btn.textContent = 'Save standings'; msg.insertAdjacentHTML('beforeend', `<p class="err">Not saved: ${esc(e.message)}</p>`); return; }
    msg.innerHTML = `<p class="ok">${res.how === 'downloaded' ? 'Downloaded standings.json: put it in the data folder.' : 'Saved. The season table now starts from the pool\'s standings.'}</p>`;
    S.seasonData = null;
    renderSeason($('#view'));
  };
}

// ---------- Import ----------
function renderImport(v) {
  if (S.pending) return renderConfirm(v);
  v.innerHTML = `
    <div class="section-title"><h2>Import picks</h2><span class="muted small">Week ${S.week}</span></div>
    <section class="import">
      <p>On footballfrenzyonline.com, select the whole picks grid (from <b>Player Name</b> to the last row), copy, and paste here.</p>
      <textarea id="paste" rows="10" placeholder="Paste the picks grid here"></textarea>
      <div class="actions"><button id="parseBtn" class="primary">Read grid</button></div>
      <div id="importMsg"></div>
    </section>
    ${isLocal() ? '' : '<section class="ghsetup" id="ghSetup"></section>'}`;
  $('#parseBtn').onclick = () => startImport($('#paste').value);
  if (!isLocal()) renderGitHubSetup();
}

// GitHub saving setup (hosted page only). The token is typed by the user and kept on this device.
async function renderGitHubSetup(checkNow = true) {
  const box = $('#ghSetup');
  if (!box) return;
  const repo = repoInfo(S.config);
  if (!repo) { box.innerHTML = '<p class="muted small">Saving is off: this address is not a GitHub Pages site and data/config.json has no "github" entry.</p>'; return; }
  const token = getToken();
  const name = `${repo.owner}/${repo.repo}`;
  if (token) {
    box.innerHTML = `<h3>Saving to GitHub</h3><p class="muted small" id="ghState">Checking the token for ${esc(name)}…</p>
      <div class="actions left"><button id="ghForget">Remove token from this device</button></div>`;
    $('#ghForget').onclick = () => { setToken(null); renderGitHubSetup(); };
    if (!checkNow) return;
    const c = await checkGitHub(repo, token);
    const st = $('#ghState');
    if (st) st.outerHTML = c.ok
      ? `<p class="ok small" id="ghState">Ready: imports save to ${esc(name)} as ${esc(c.login)}.</p>`
      : `<p class="err small" id="ghState">${esc(c.error)}</p>`;
    return;
  }
  const newTokenUrl = 'https://github.com/settings/personal-access-tokens/new';
  box.innerHTML = `<h3>Set up saving (once per device)</h3>
    <ol class="small">
      <li>Open <a href="${newTokenUrl}" target="_blank" rel="noopener">GitHub → new fine-grained token</a>.</li>
      <li>Name it "pick'em", pick an expiration, and under <b>Repository access</b> choose <b>Only select repositories</b> → <b>${esc(repo.repo)}</b>.</li>
      <li>Under <b>Permissions → Repository permissions</b>, set <b>Contents</b> to <b>Read and write</b>. Nothing else.</li>
      <li>Generate it, copy it, and paste it here.</li>
    </ol>
    <div class="tokenrow"><input id="ghToken" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_…" aria-label="GitHub token">
      <button id="ghSave" class="primary">Save token</button></div>
    <p class="muted small">The token stays in this browser only. It can change files in ${esc(name)} and nothing else.</p>
    <div id="ghMsg"></div>`;
  $('#ghSave').onclick = async () => {
    const t = $('#ghToken').value.trim();
    if (!t) return;
    $('#ghMsg').innerHTML = '<p class="muted small">Checking…</p>';
    const c = await checkGitHub(repo, t);
    if (!c.ok) { $('#ghMsg').innerHTML = `<p class="err small">${esc(c.error)}</p>`; return; }
    setToken(t);
    renderGitHubSetup(false);
    $('#ghState').outerHTML = `<p class="ok small" id="ghState">Ready: imports save to ${esc(name)} as ${esc(c.login)}.</p>`;
  };
}

async function boardForWeek(w) {
  if (w === S.week && S.board) return S.board;
  return fetchScoreboard(S.season, w);
}

async function startImport(text) {
  const msg = $('#importMsg');
  msg.innerHTML = '<p class="muted">Reading…</p>';
  const grid = parseGrid(text);
  if (!grid.rows.length) { msg.innerHTML = `<p class="err">${grid.errors.map(esc).join('<br>')}</p>`; return; }
  // Find which week this grid belongs to: the selected week, then neighbors, then ESPN's current week.
  let best = null;
  for (const w of [...new Set([S.week, S.currentWeek, S.week - 1, S.week + 1, S.currentWeek - 1, S.currentWeek + 1])].filter(w => w >= 1 && w <= 18)) {
    try {
      const board = await boardForWeek(w);
      const sched = matchSchedule(grid.matchups, board.events);
      if (!best || sched.games.length > best.sched.games.length) best = { week: w, board, sched };
      if (!sched.unmatched.length) break;
    } catch { /* try next */ }
  }
  if (!best) { msg.innerHTML = '<p class="err">Could not reach the score feed to match games.</p>'; return; }
  const existing = await loadJSON(`data/${S.season}/week-${best.week}.json`, null);
  const matches = matchNames(grid.rows, S.roster);
  S.pending = { text, grid, ...best, existing, matches, decisions: defaultDecisions(matches) };
  render();
}

function previewWeek() {
  const P = S.pending;
  const { players, playerIdByKey } = applyDecisions(S.roster, P.matches, P.decisions);
  const lines = Object.fromEntries(P.board.events.filter(e => e.line).map(e => [e.id, e.line]));
  const { week, diff } = buildWeek({ existing: P.existing, season: S.season, week: P.week, games: P.sched.games, rows: P.grid.rows, playerIdByKey, lines });
  return { players, week, diff };
}

function renderConfirm(v) {
  const P = S.pending;
  const { players, week, diff } = previewWeek();
  const nameOf = id => players.find(p => p.id === id)?.name || id;
  const errors = [...P.grid.errors];
  if (P.sched.unmatched.length) errors.push(`Games not found in week ${P.week}: ${P.sched.unmatched.map(m => `${m.away} at ${m.home}`).join(', ')}`);
  const warnings = [...P.grid.warnings, ...P.sched.warnings];
  const evs = new Map(P.board.events.map(e => [e.id, e]));
  const now = Date.now();

  const gameRows = week.games.map(g => {
    const revealed = Object.values(week.picks).filter(p => isTeam(p[g.id])).length;
    const hidden = Object.values(week.picks).filter(p => p[g.id] === HIDDEN).length;
    const none = Object.values(week.picks).filter(p => p[g.id] === NONE).length;
    const lock = lockTime(g);
    const e = evs.get(g.id);
    return `<tr><td>${g.order + 1}</td><td>${esc(g.awayName)} at ${esc(g.homeName)}${g.id === week.tiebreakGameId ? ' <span class="tag">TB</span>' : ''}</td>
      <td>${fmtTime(g.kickoff)}</td><td class="${now >= lock ? '' : 'muted'}">${now >= lock ? 'locked' : 'locks ' + fmtTime(new Date(lock).toISOString())}</td>
      <td class="num">${revealed}</td><td class="num muted">${hidden}</td><td class="num muted">${none}</td>
      <td class="muted">${e?.state === 'post' ? esc(`${e.away.abbr} ${e.away.score}-${e.home.score} ${e.home.abbr}`) : esc(e?.line?.details || '')}</td></tr>`;
  }).join('');

  const nonExact = P.matches.filter(m => m.status !== 'matched');
  const firstImport = !S.roster.length;
  const opts = sel => `<option value="new" ${sel === 'new' ? 'selected' : ''}>New player</option>` +
    S.roster.map(p => `<option value="${esc(p.id)}" ${sel === p.id ? 'selected' : ''}>Same as ${esc(p.name)}</option>`).join('');
  const namesHtml = firstImport
    ? `<p>First import: <b>${nonExact.length} players</b> will be added to the roster. You are matched as <b>${esc(players.find(p => p.key === S.config.me)?.name || 'NOT FOUND, check config.me')}</b>.</p>`
    : nonExact.length
      ? `<table class="list">${nonExact.map(m => `<tr><td>${esc(m.name)}</td><td>${m.status === 'suggest' ? '<span class="tag warn">close match</span>' : '<span class="tag">not in roster</span>'}</td>
          <td><select data-key="${esc(m.key)}">${opts(P.decisions[m.key])}</select></td></tr>`).join('')}</table>`
      : `<p>All ${P.matches.length} names match the roster.</p>`;

  const ch = [];
  if (P.existing) {
    ch.push(`<li>${diff.revealed} newly revealed picks</li>`);
    if (diff.latePicks.length) ch.push(`<li>${diff.latePicks.length} picks entered since the last paste (were NO PICK)</li>`);
    diff.changed.forEach(c => ch.push(`<li class="warnline">Changed: ${esc(nameOf(c.pid))}, ${esc(gameLabel(week, c.gameId))}: ${esc(c.from)} → ${esc(c.to)}</li>`));
    diff.removed.forEach(c => ch.push(`<li class="warnline">Pick removed: ${esc(nameOf(c.pid))}, ${esc(gameLabel(week, c.gameId))}: ${esc(c.from)} → ${esc(c.to === NONE ? 'NO PICK' : c.to)}</li>`));
    diff.missingPlayers.forEach(pid => ch.push(`<li class="warnline">${esc(nameOf(pid))} is saved for this week but not in this paste (kept)</li>`));
    diff.newPlayers.forEach(pid => ch.push(`<li>New this week: ${esc(nameOf(pid))}</li>`));
  }

  const me = players.find(p => p.key === S.config.me)?.id;
  const rows = Object.keys(week.picks)
    .map(pid => ({ pid, label: nameOf(pid), isMe: pid === me, cells: [...week.games].sort((a, b) => a.order - b.order).map(g => ({ value: week.picks[pid][g.id] ?? NONE, state: '' })) }))
    .sort((a, b) => (b.isMe - a.isMe) || a.label.localeCompare(b.label));

  v.innerHTML = `
    <section class="confirm">
      <h2>Check before saving: week ${P.week}, ${S.season}</h2>
      <p>${P.grid.rows.length} players · ${week.games.length} of ${P.grid.matchups.length} games matched${P.existing ? ' · <b>replaces the saved week</b> (merged; see changes)' : ' · new week'}</p>
      ${errors.length ? `<div class="err"><b>Fix before saving:</b><ul>${errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      ${warnings.length ? `<div class="warn"><ul>${warnings.map(e => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
      <h3>Games</h3>
      <div class="tablewrap"><table class="list"><thead><tr><th>#</th><th>Game</th><th>Kickoff</th><th>Pick lock</th><th class="num">Picks</th><th class="num">Hidden</th><th class="num">No pick</th><th></th></tr></thead><tbody>${gameRows}</tbody></table></div>
      <h3>Names</h3>${namesHtml}
      ${ch.length ? `<h3>Changes vs saved</h3><ul>${ch.join('')}</ul>` : ''}
      <h3>Picks as read</h3>
      ${picksTable(week, rows)}
      <div class="actions sticky">
        <button id="cancelBtn">Cancel</button>
        <button id="saveBtn" class="primary" ${errors.length ? 'disabled' : ''}>Save week ${P.week}</button>
      </div>
      <div id="saveMsg"></div>
    </section>
    ${needsToken() ? '<section class="ghsetup" id="ghSetup"></section>' : ''}`;
  if (needsToken()) renderGitHubSetup();
  v.querySelectorAll('select[data-key]').forEach(s => s.onchange = () => { P.decisions[s.dataset.key] = s.value; renderConfirm(v); });
  $('#cancelBtn').onclick = () => { S.pending = null; render(); };
  $('#saveBtn').onclick = () => saveImport();
}

function gameLabel(week, id) { const g = week.games.find(x => x.id === id); return g ? `${g.away}@${g.home}` : id; }

/** Hosted page in a browser that has no GitHub token yet: Save would only download the files. */
const needsToken = () => !isLocal() && !!repoInfo(S.config) && !getToken();

async function saveImport() {
  const P = S.pending;
  if (needsToken()) {
    $('#saveMsg').innerHTML = `<p class="err">This browser isn't set up to save yet. Paste your GitHub token under <b>Set up saving</b> below, then click Save again. Your import stays here.</p>`;
    $('#ghSetup')?.scrollIntoView({ behavior: 'smooth' });
    return;
  }
  const btn = $('#saveBtn'); btn.disabled = true; btn.textContent = 'Saving…';
  const { players, week } = previewWeek();
  // Fill in any missing pre-game lines from the game summary (kept there after kickoff).
  await Promise.all(week.games.filter(g => !week.lines[g.id]).map(async g => {
    try { const l = await fetchLine(g.id); if (l) week.lines[g.id] = l; } catch { /* leave missing */ }
  }));
  const weeks = { ...(S.index?.weeks || {}) };
  weeks[S.season] = [...new Set([...(weeks[S.season] || []), P.week])].sort((a, b) => a - b);
  const files = [
    { path: `data/${S.season}/week-${P.week}.json`, data: week },
    { path: 'data/players.json', data: { players } },
    { path: 'data/index.json', data: { ...S.index, weeks } },   // keep other keys (mypicks)
  ];
  const revealed = Object.values(week.picks).reduce((n, p) => n + Object.values(p).filter(isTeam).length, 0);
  let res;
  try {
    res = await saveFiles(files, { config: S.config, message: `Week ${P.week} picks: ${Object.keys(week.picks).length} players, ${revealed} picks revealed` });
  } catch (e) {
    btn.disabled = false; btn.textContent = `Save week ${P.week}`;
    $('#saveMsg').innerHTML = `<p class="err">Not saved: ${esc(e.message)}. Nothing was lost; fix it and click Save again${e.status === 401 || e.status === 403 || e.status === 404 ? ' (check the GitHub token on the Import tab)' : ''}.</p>`;
    return;
  }
  S.roster = S.savedRoster = players; S.index = { ...S.index, weeks };
  S.pastWeeks.delete(P.week);
  S.pending = null;
  const summary = `week ${P.week}: ${week.games.length} games, ${Object.keys(week.picks).length} players`;
  $('#view').innerHTML = `<p class="${res.how === 'downloaded' ? 'warn' : 'ok'}">${
    res.how === 'downloaded' ? (isLocal()
      ? 'No local server to save to, so the files were downloaded instead. Put them in the data folder.'
      : 'GitHub saving is not set up on this device, so the files were downloaded instead. Set it up on the Import tab, or put the files in the data folder and push.')
    : res.how === 'github' ? `Saved ${summary} to GitHub. The site updates for everyone in a minute or two.`
    : `Saved ${summary}.`}</p>`;
  buildWeekSelect();
  if (res.how !== 'downloaded') setTimeout(() => { S.tab = 'picks'; loadWeek(P.week); }, 1200);
}

init();
