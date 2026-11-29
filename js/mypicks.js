// Phase 4: my picks (made by /my-picks in Claude Code) and how each analyst is doing.
// File: data/<season>/mypicks/week-<N>.json, written by tools/consensus.ps1:
//   { agents: [...], weights, games: [{ id, away, home, pick, confidence, agree, of, verdicts: { agent: { pick, confidence, why } } }] }
import { gameResult } from './scoring.js';

export const AGENT_NAMES = {
  consensus: 'My pick (consensus)', scheme: 'Scheme & Personnel', situational: 'Situational & Trends',
  injury: 'Injury & Availability', market: 'Market',
};

/** Right/graded per source over one or more weeks: [{ mine, events: Map, myPoolPicks? }]. Ties and voided games don't count. */
export function analystRecord(weeks) {
  const rec = {};
  const add = (k, right) => { rec[k] ??= { right: 0, graded: 0 }; rec[k].graded++; if (right) rec[k].right++; };
  for (const { mine, events, myPoolPicks } of weeks) {
    for (const g of mine?.games || []) {
      const res = gameResult(events.get(g.id));
      if (!res || res === 'TIE' || res === 'VOID') continue;
      add('consensus', g.pick === res);
      for (const [a, v] of Object.entries(g.verdicts || {})) add(a, v.pick === res);
      const p = myPoolPicks?.[g.id];
      if (p && p !== 'HIDDEN' && p !== 'NONE') add('you', p === res);
    }
  }
  return rec;
}
