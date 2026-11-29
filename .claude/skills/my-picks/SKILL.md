---
name: my-picks
description: Make my weekly NFL pick'em picks. Four independent analyst agents (Scheme & Personnel, Situational & Trends, Injury & Availability, Market) each pick every open game, a consensus script combines them, and the result is saved for the site and pushed. Run as /my-picks [week]; no week = ESPN's current week.
---

# /my-picks: four analysts, one consensus pick per game

Arguments: an optional week number (`/my-picks 13`). No number means ESPN's current week. Work in the project root.

## 1. Get the games

Run both (PowerShell):

```
powershell -NoProfile -ExecutionPolicy Bypass -File tools\week-games.ps1 [-Week N]
powershell -NoProfile -ExecutionPolicy Bypass -File tools\week-games.ps1 [-Week N] -Lines
```

Note `season` and `week` from the output. Keep only games with `"open": true` (not started yet). If none are open, say so and stop. If `data/<season>/mypicks/week-<N>.json` already exists, this is a re-run: open games get fresh verdicts, games already started keep the pick made before kickoff (the consensus script handles that).

## 2. Run the four analysts in parallel, independently

In **one message**, start four agents with the Agent tool: `analyst-scheme`, `analyst-situational`, `analyst-injury`, `analyst-market`. (If those agent types aren't available in this session, use `general-purpose` and paste the matching `.claude/agents/analyst-*.md` body, everything below its frontmatter, at the top of the prompt.)

Each prompt contains only: today's date, the season and week, and the open games as JSON. Give the **market** analyst the `-Lines` output; give the other three the output **without** lines, so they judge the game before seeing what the market thinks. Never pass one analyst's output, or a summary of it, to another.

## 3. Check each answer

From each reply take the final fenced JSON block. Check that every open game's `id` is present exactly once, `pick` is that game's `away` or `home` abbreviation, `confidence` is a number from 50 to 99, and `why` is short. If something is missing or wrong, send that same agent a follow-up naming exactly what to fix (never show it other analysts' picks) and use its corrected block.

## 4. Save and combine

Write each analyst's games to `data/<season>/mypicks/raw/week-<N>-<agent>.new.json`, where `<agent>` is `scheme`, `situational`, `injury` or `market`:

```json
{ "agent": "scheme", "generatedAt": "<ISO time now>", "games": [ { "id": "...", "pick": "CIN", "confidence": 72, "why": "..." } ] }
```

Then run:

```
powershell -NoProfile -ExecutionPolicy Bypass -File tools\consensus.ps1 -Season <season> -Week <N>
```

It merges the verdicts into the log (`raw/week-<N>-<agent>.json`), writes `data/<season>/mypicks/week-<N>.json`, adds the week to `data/index.json`, and prints one line per game.

## 5. Report and publish

Show me a table, in kickoff order: game, my pick, confidence, how many analysts agree, and the four analysts' picks. Under it, list the games where the analysts split, with each side's one-line reason. Mention the analysts' season records from `seasonRecord` in the week file once any games have been graded.

Then commit `data/` with the message `My picks: week <N>` (ending with the co-author line this session uses) and push to `origin main`, so the site shows the picks. Running /my-picks is the go-ahead for that commit and push, unless I said not to push. Pull with `--rebase` first if the push is rejected.

## Notes

- Picks lock at kickoff for Thursday, Friday and Saturday games and at noon Central (1 PM ET) Sunday for Sunday and Monday games. Run before then: once on Wednesday or Thursday for the whole week, and again Saturday night or Sunday morning for the latest injury news if you like.
- Analyst weights come from their season record (see `tools/consensus.ps1`). The site's Season tab shows each analyst's record.
