# Lists a week's games from the ESPN feed as JSON, for the /my-picks command.
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File tools\week-games.ps1 [-Season 2026] [-Week 13] [-Lines]
#   No -Week: ESPN's current week.  -Lines: include the betting line (only the Market analyst gets it).
# Output: { season, week, games: [{ id, away, home, awayName, homeName, kickoff, state, open, line?, overUnder? }] }
#   open = the game hasn't started, so it still needs a pick.
param([int]$Season = 0, [int]$Week = 0, [switch]$Lines)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$u = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard'
if ($Week -gt 0) {
  if ($Season -le 0) { $Season = (Invoke-RestMethod $u).season.year }
  $u += "?dates=$Season&seasontype=2&week=$Week"
}
$j = Invoke-RestMethod $u

$games = foreach ($e in $j.events) {
  $c = $e.competitions[0]
  $aw = $c.competitors | Where-Object { $_.homeAway -eq 'away' }
  $hm = $c.competitors | Where-Object { $_.homeAway -eq 'home' }
  $g = [ordered]@{
    id = $e.id; away = $aw.team.abbreviation; home = $hm.team.abbreviation
    awayName = $aw.team.displayName; homeName = $hm.team.displayName
    awayRecord = "$($aw.records[0].summary)"; homeRecord = "$($hm.records[0].summary)"
    kickoff = $e.date; state = $c.status.type.state; open = ($c.status.type.state -eq 'pre')
    neutral = [bool]$c.neutralSite; venue = "$($c.venue.fullName)"
  }
  if ($Lines -and $c.odds) { $g.line = "$($c.odds[0].details)"; $g.overUnder = $c.odds[0].overUnder }
  [pscustomobject]$g
}
[ordered]@{ season = $j.season.year; week = $j.week.number; games = @($games) } | ConvertTo-Json -Depth 5
