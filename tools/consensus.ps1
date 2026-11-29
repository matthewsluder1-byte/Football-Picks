# Combines the four analysts' verdicts into my pick for each game (Phase 4, run by /my-picks).
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File tools\consensus.ps1 -Season 2026 -Week 12
#
# Reads   data/<season>/mypicks/raw/week-<N>-<agent>.new.json   (this run's verdicts, written by /my-picks)
# Merges  them into raw/week-<N>-<agent>.json (the log: every verdict ever made, newest per game wins)
# Writes  data/<season>/mypicks/week-<N>.json (what the site shows) and adds the week to data/index.json.
#
# Consensus: each verdict becomes a home-win probability (confidence 50-99 for the picked side). The
# probabilities are averaged on the log-odds scale, weighted by each analyst's season record: weight 1
# until it has 16 graded picks, then 0.25 + 7.5 x (hit rate - 0.5), kept between 0.25 and 2
# (50% -> 0.25, 60% -> 1.0, 70% -> 1.75). Games already started keep the pick made before kickoff.
param([Parameter(Mandatory)][int]$Season, [Parameter(Mandatory)][int]$Week)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$AGENTS = @('scheme', 'situational', 'injury', 'market')
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dir = Join-Path $root "data\$Season\mypicks"
$raw = Join-Path $dir 'raw'
New-Item -ItemType Directory -Force $raw | Out-Null
$utf8 = New-Object Text.UTF8Encoding($false)
function Read-Json($p) { if (Test-Path $p) { [IO.File]::ReadAllText($p, $utf8) | ConvertFrom-Json } else { $null } }
function Write-Json($p, $o) { [IO.File]::WriteAllText($p, ($o | ConvertTo-Json -Depth 8) + "`n", $utf8) }
function Get-Board($w) { Invoke-RestMethod "https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=$Season&seasontype=2&week=$w" }
function Get-Winner($c) {
  if ($c.status.type.state -ne 'post' -or -not $c.status.type.completed) { return $null }
  $w = $c.competitors | Where-Object { $_.winner }
  if ($w) { $w.team.abbreviation } else { 'TIE' }
}

# 1. Merge this run's verdicts into the log.
foreach ($a in $AGENTS) {
  $newP = Join-Path $raw "week-$Week-$a.new.json"
  $logP = Join-Path $raw "week-$Week-$a.json"
  if (-not (Test-Path $newP)) { continue }
  $new = Read-Json $newP
  $byId = [ordered]@{}
  $old = Read-Json $logP
  if ($old) { foreach ($v in $old.games) { $byId[$v.id] = $v } }
  foreach ($v in $new.games) { $byId[$v.id] = $v }
  Write-Json $logP ([ordered]@{ agent = $a; season = $Season; week = $Week; updatedAt = $new.generatedAt; games = @($byId.Values) })
  Remove-Item $newP
}

# 2. Season record per analyst (and the consensus) from earlier weeks, graded against final scores.
$record = [ordered]@{}
foreach ($a in $AGENTS + 'consensus') { $record[$a] = [ordered]@{ right = 0; graded = 0 } }
Get-ChildItem $dir -Filter 'week-*.json' | ForEach-Object {
  $w = [int]($_.BaseName -replace '\D', '')
  if ($w -ge $Week) { return }
  $mine = Read-Json $_.FullName
  $winner = @{}
  foreach ($e in (Get-Board $w).events) { $r = Get-Winner $e.competitions[0]; if ($r -and $r -ne 'TIE') { $winner[$e.id] = $r } }
  foreach ($g in $mine.games) {
    if (-not $winner.ContainsKey($g.id)) { continue }
    foreach ($a in $AGENTS) {
      $v = $g.verdicts.$a
      if ($v) { $record[$a].graded++; if ($v.pick -eq $winner[$g.id]) { $record[$a].right++ } }
    }
    $record.consensus.graded++; if ($g.pick -eq $winner[$g.id]) { $record.consensus.right++ }
  }
}
$weights = [ordered]@{}
foreach ($a in $AGENTS) {
  $r = $record[$a]
  $weights[$a] = if ($r.graded -lt 16) { 1.0 } else { [math]::Round([math]::Min(2, [math]::Max(0.25, 0.25 + 7.5 * ($r.right / $r.graded - 0.5))), 2) }
}

# 3. Consensus per game.
$games = (powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'week-games.ps1') -Season $Season -Week $Week -Lines | Out-String | ConvertFrom-Json).games
$logs = @{}
foreach ($a in $AGENTS) { $l = Read-Json (Join-Path $raw "week-$Week-$a.json"); if ($l) { $logs[$a] = @{}; foreach ($v in $l.games) { $logs[$a][$v.id] = $v } } }
$prevP = Join-Path $dir "week-$Week.json"
$prev = @{}
$p0 = Read-Json $prevP
if ($p0) { foreach ($g in $p0.games) { $prev[$g.id] = $g } }

$out = foreach ($g in $games) {
  if (-not $g.open -and $prev.ContainsKey($g.id)) { $prev[$g.id]; continue }   # pick frozen at kickoff
  $verdicts = [ordered]@{}; $num = 0.0; $den = 0.0
  foreach ($a in $AGENTS) {
    if (-not $logs[$a] -or -not $logs[$a].ContainsKey($g.id)) { continue }
    $v = $logs[$a][$g.id]
    if ($v.pick -ne $g.home -and $v.pick -ne $g.away) { continue }
    $conf = [math]::Min(99, [math]::Max(50, [double]$v.confidence))
    $verdicts[$a] = [ordered]@{ pick = $v.pick; confidence = [int]$conf; why = "$($v.why)" }
    $p = if ($v.pick -eq $g.home) { $conf / 100 } else { 1 - $conf / 100 }
    $num += $weights[$a] * [math]::Log($p / (1 - $p)); $den += $weights[$a]
  }
  if (-not $verdicts.Count) { continue }
  $pHome = 1 / (1 + [math]::Exp(-($num / $den)))
  $pick = if ($pHome -gt 0.5) { $g.home } elseif ($pHome -lt 0.5) { $g.away } elseif ("$($g.line)" -like "$($g.away) *") { $g.away } else { $g.home }
  $agree = @($verdicts.Values | Where-Object { $_.pick -eq $pick }).Count
  [ordered]@{
    id = $g.id; away = $g.away; home = $g.home; kickoff = $g.kickoff; line = "$($g.line)"
    pick = $pick; confidence = [int][math]::Round(100 * [math]::Max($pHome, 1 - $pHome)); pHome = [math]::Round($pHome, 3)
    agree = $agree; of = $verdicts.Count; verdicts = $verdicts
  }
}
# Keep entries for games no longer on the feed's list (shouldn't happen, but never drop a logged pick).
$ids = @($out | ForEach-Object { $_.id })
$out = @($out) + @($prev.Values | Where-Object { $ids -notcontains $_.id })

Write-Json $prevP ([ordered]@{
  season = $Season; week = $Week; generatedAt = (Get-Date).ToUniversalTime().ToString('o')
  agents = $AGENTS; weights = $weights; seasonRecord = $record; games = @($out)
})

# 4. List the week in data/index.json (other keys left as they are).
$idxP = Join-Path $root 'data\index.json'
$idx = Read-Json $idxP
if (-not $idx) { $idx = [pscustomobject]@{ weeks = [pscustomobject]@{} } }
if (-not $idx.mypicks) { $idx | Add-Member -NotePropertyName mypicks -NotePropertyValue ([pscustomobject]@{}) }
$list = @($idx.mypicks."$Season") + $Week | Where-Object { $_ } | Sort-Object -Unique
$idx.mypicks | Add-Member -NotePropertyName "$Season" -NotePropertyValue @($list | ForEach-Object { [int]$_ }) -Force
Write-Json $idxP $idx

# 5. Summary for the person running it.
Write-Host "Week $Week picks written to data\$Season\mypicks\week-$Week.json"
Write-Host ("Weights: " + (($AGENTS | ForEach-Object { "$_ $($weights[$_])" }) -join ', '))
function Get-Verdicts($v) { if ($v -is [Collections.IDictionary]) { $v.Values } else { $v.PSObject.Properties | ForEach-Object { $_.Value } } }
$out | Sort-Object { $_.kickoff } | ForEach-Object {
  $split = (Get-Verdicts $_.verdicts | ForEach-Object { $_.pick }) -join ' '
  Write-Host ("{0,-4} at {1,-4} -> {2,-4} {3,3}%  {4}/{5} agree   [{6}]" -f $_.away, $_.home, $_.pick, $_.confidence, $_.agree, $_.of, $split)
}
