<#
.SYNOPSIS
  Hard gates before a PromSRC PR branch may be pushed. Refuses to push on any FAIL.
.EXAMPLE
  powershell -File pr-finish.ps1 -Worktree C:\dev\promsrc-pr\my-slug -OpenPrBranches "perf/a,fix/b"
  powershell -File pr-finish.ps1 -NoPush        # dry run: gates only
.NOTES
  Run with workspace_run action:"start" + "wait". Never pass -SkipTsc
  except when the repository owner explicitly waives it; the waiver is printed into the PR body.
  Gates: location, spec, clean tree, up to date with origin/main, forbidden paths, spec scope, size,
  Test line, parity (the PREFLIGHT, a few seconds), then web-ui sync (once, before the tests), test
  passes, CI parity, tsc, open-PR conflicts, PR body.
  Fail fast: when any preflight gate fails, every preflight failure is printed at once and the script
  exits before tsc, web-ui sync or any test starts (it used to run them all first, ~1.5 min per rerun).
  Self-fixing paperwork: a branch behind origin/main with a clean tree is caught up with a plain
  `git merge origin/main` (conflicts abort the merge and FAIL; -NoCatchUp skips it), and changed files
  missing from the spec's Files section are appended to .pr\SPEC.md and reported as WARN.
  Speed: tsc --noEmit runs in the background right after the preflight (incremental, .pr\tsc.tsbuildinfo
  seeded from dist\.tsbuildinfo), overlapping the web-ui and test gates; open-PR conflict helpers run in
  parallel. Writes .pr\PR_BODY.md and .pr\GATES.md (with a TIMING line).
.PARAMETER Live
  Windows local developer convention: defaults to PromSRC under the current user's home.
  Override -Live with the actual live checkout path. The live-checkout exclusion always applies.
#>
param(
  [string]$Worktree = (Get-Location).Path,
  [string]$OpenPrBranches = '',
  [int]$MaxLines = 400,
  [int]$MaxFiles = 8,
  [switch]$NoPush,
  [switch]$SkipTsc,
  [switch]$NoCatchUp,
  [string]$Live = (Join-Path $HOME 'PromSRC')
)
$ErrorActionPreference = 'Continue'
$script:results = New-Object System.Collections.ArrayList
function Gate($name, $status, $detail) {
  [void]$script:results.Add([pscustomobject]@{ Gate = $name; Status = $status; Detail = $detail })
  Write-Output ("[{0}] {1}: {2}" -f $status, $name, $detail)
}
function Section($lines, $header) {
  # lines under "## <header>" until the next "## "
  $out = @(); $on = $false
  foreach ($l in $lines) {
    if ($l -match '^##\s+(.+?)\s*$') { $on = ($Matches[1] -ieq $header); continue }
    if ($on) { $out += $l }
  }
  return $out
}
function Field($lines, $name) {
  foreach ($l in $lines) { if ($l -match ("^\s*" + [regex]::Escape($name) + "\s*:\s*(.*)$")) { return $Matches[1].Trim() } }
  return ''
}
function Run($label, $cmd, $log) {
  Write-Host "  > $cmd"
  $o = cmd /c "$cmd 2>&1"
  $code = $LASTEXITCODE
  if ($log) { $o | Set-Content -Path $log -Encoding UTF8 }
  return @{ Code = $code; Tail = (($o | Select-Object -Last 12) -join "`n") }
}
# Background command (cmd /c, output to a log file so a full pipe can never stall it). Returns the Process.
function StartBg($cmd, $log) {
  Write-Host "  > (background) $cmd"
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = "/d /s /c `"$cmd > `"$log`" 2>&1`""
  $psi.WorkingDirectory = (Get-Location).Path
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  return [System.Diagnostics.Process]::Start($psi)
}
function WaitBg($p, $log) {
  $p.WaitForExit()
  $tail = if (Test-Path $log) { (Get-Content $log -Tail 12) -join "`n" } else { '' }
  return @{ Code = $p.ExitCode; Tail = $tail }
}
# Child process with stdout+stderr read asynchronously (no pipe stall); collect with .P.WaitForExit().
function StartCaptured($file, $argLine) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $file
  $psi.Arguments = $argLine
  $psi.WorkingDirectory = (Get-Location).Path
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  return @{ P = $p; Out = $p.StandardOutput.ReadToEndAsync(); Err = $p.StandardError.ReadToEndAsync() }
}
$script:clock = [Diagnostics.Stopwatch]::StartNew()
$script:timing = [ordered]@{}
function Mark($label, $sw) { $script:timing[$label] = [Math]::Round($sw.Elapsed.TotalSeconds, 1) }
function Get-GateTable { return ($script:results | % { "| $($_.Gate) | $($_.Status) | $(($_.Detail -replace '\|', '/' -replace "`n", ' ').Substring(0, [Math]::Min(160, $_.Detail.Length))) |" }) -join "`n" }

$wt = (Resolve-Path $Worktree).Path.TrimEnd('\')
Set-Location $wt
$prDir = Join-Path $wt '.pr'
New-Item -ItemType Directory -Force -Path $prDir | Out-Null

# ---------- 1. location ----------
$branch = (git branch --show-current).Trim()
if ($wt -ieq $Live.TrimEnd('\')) { Gate 'location' 'FAIL' 'running in the LIVE checkout. PR work only in a configured \promsrc-pr\ directory\<slug>.' }
elseif ($wt -notmatch '\\promsrc-pr\\') { Gate 'location' 'FAIL' "not under a configured \promsrc-pr\ directory: $wt" }
elseif (-not $branch -or $branch -eq 'main') { Gate 'location' 'FAIL' "bad branch '$branch'" }
else { Gate 'location' 'PASS' "$wt on $branch" }
if (-not (Test-Path "$wt\node_modules\typescript")) { Gate 'node_modules' 'FAIL' "missing. Fix: cmd /c mklink /J node_modules $Live\node_modules" }

# ---------- 2. spec ----------
$specPath = Join-Path $prDir 'SPEC.md'
$spec = @()
if (-not (Test-Path $specPath)) { Gate 'spec' 'FAIL' '.pr\SPEC.md missing (pr-start.ps1 creates it; the task owner fills it before code).' }
else {
  $spec = Get-Content $specPath
  # Files is not required here: the scope gate fills it from the diff when it is empty.
  $missing = @('Problem', 'Chosen approach', 'Acceptance') | ? { -not ((Section $spec $_) -join '').Trim() }
  if ($spec -match '<fill') { $missing += 'unfilled <fill> placeholders' }
  if ($missing.Count) { Gate 'spec' 'FAIL' ("incomplete: " + ($missing -join ', ')) } else { Gate 'spec' 'PASS' 'required sections filled' }
}
$surface = (Field $spec 'Surface').ToLower()
$parity = Field $spec 'Parity'
$validSurface = $surface -match '^(both|sibling-check|single:(desktop|mobile|channel)|backend)$'
if (-not $validSurface) { Gate 'surface-tag' 'FAIL' "Surface must be both | sibling-check | single:desktop|mobile|channel | backend (got '$surface')" }
else { Gate 'surface-tag' 'PASS' $surface }

# ---------- 3. clean tree (everything committed, explicit paths) ----------
$dirty = @(git -c core.quotepath=off status --porcelain --untracked-files=no | ? { $_ -notmatch '\s\.pr/' })
$untracked = @(git -c core.quotepath=off ls-files --others --exclude-standard | ? { $_ -notmatch '^\.pr/' -and $_ -notmatch '^node_modules' })
if ($dirty.Count) { Gate 'clean-tree' 'FAIL' ("uncommitted tracked changes: " + (($dirty | Select -First 6) -join '; ') + ". Commit explicit paths or drop them.") }
else { Gate 'clean-tree' 'PASS' 'no uncommitted tracked changes' }
if ($untracked.Count) { Gate 'untracked' 'WARN' ("untracked files not in PR (forgot to add?): " + (($untracked | Select -First 8) -join ', ')) }

# ---------- 4. up to date with origin/main (catches up by itself when the merge is clean) ----------
git fetch origin -q 2>&1 | Out-Null
$fetched = $LASTEXITCODE -eq 0
if ($fetched) { git merge-base --is-ancestor origin/main HEAD }
if (-not $fetched) {
  Gate 'rebased' 'FAIL' 'git fetch origin failed. Retry the fetch to refresh origin/main before running the gates.'
}
elseif ($LASTEXITCODE -ne 0) {
  $behind = (git rev-list --count HEAD..origin/main).Trim()
  $mainShort = (git rev-parse --short origin/main).Trim()
  if ($NoCatchUp) { Gate 'rebased' 'FAIL' "branch is $behind commits behind origin/main. Fix: git merge origin/main (no rebase: force-push is blocked for agents), then rerun." }
  elseif (@($script:results | ? { $_.Gate -eq 'location' -and $_.Status -eq 'FAIL' }).Count) { Gate 'rebased' 'FAIL' "branch is $behind commits behind origin/main; not catching up because the location gate failed (pr-finish only merges inside a PR worktree)." }
  elseif ($dirty.Count) { Gate 'rebased' 'FAIL' "branch is $behind commits behind origin/main; not catching up over uncommitted changes. Commit first, then rerun." }
  else {
    # The fix this gate used to print, done here: a plain merge (agents may not force-push; squash-merge flattens it).
    $mergeOut = @(git merge --no-edit origin/main 2>&1)
    if ($LASTEXITCODE -eq 0) { Gate 'rebased' 'PASS' "caught up: merged $behind commits from origin/main $mainShort" }
    else {
      $conflictFiles = @(git -c core.quotepath=off diff --name-only --diff-filter=U)
      git merge --abort 2>&1 | Out-Null
      $why = if ($conflictFiles.Count) { 'conflicts on: ' + (($conflictFiles | Select -First 8) -join ', ') } else { 'failed: ' + (($mergeOut | Select -Last 3) -join ' ') }
      Gate 'rebased' 'FAIL' "branch is $behind commits behind origin/main and merging it $why. The merge was aborted. Run git merge origin/main, resolve, commit, then rerun."
    }
  }
} else { Gate 'rebased' 'PASS' ('on origin/main ' + (git rev-parse --short origin/main).Trim()) }
$ahead = [int](git rev-list --count origin/main..HEAD).Trim()
if ($ahead -eq 0) { Gate 'commits' 'FAIL' 'no commits ahead of origin/main' }
elseif ($ahead -gt 3) { Gate 'commits' 'WARN' "$ahead commits; squash-merge will flatten, but check none are unrelated" }

# ---------- changed files ----------
$changed = @(git -c core.quotepath=off diff --name-only origin/main...HEAD)
$gen = @($changed | ? { $_ -like 'generated/public-web-ui/*' })
$src = @($changed | ? { $_ -notlike 'generated/public-web-ui/*' })
$webTouched = @($src | ? { $_ -like 'web-ui/*' }).Count -gt 0
$tsTouched = @($src | ? { $_ -match '\.(ts|tsx)$' -or $_ -like 'tsconfig*' -or $_ -eq 'package.json' }).Count -gt 0

$specFiles = @((Section $spec 'Files') | ? { $_ -match '^\s*-\s+`?([^`\s]+)`?' } | % { $Matches[1] })
$scopeNotes = ((Section $spec 'Scope notes') -join "`n")
function InSpec($f) {
  foreach ($p in $specFiles) { if ($f -like $p -or $f -eq $p) { return $true } }
  return $scopeNotes.Contains($f)
}

# ---------- 5. forbidden / generated paths ----------
$forbidden = @($changed | ? { $_ -match '^(dist|node_modules|artifacts|\.cache|captures|videos)/' -or $_ -match '(^|/)\.cache/' -or $_ -match '\.(log|tmp)$' })
$risky = @($changed | ? { ($_ -like 'workspace/*' -or $_ -like 'generated/bundled-skills/*') -and -not (InSpec $_) })
if ($forbidden.Count) { Gate 'forbidden-paths' 'FAIL' ("never commit: " + (($forbidden | Select -First 8) -join ', ')) }
elseif ($risky.Count) { Gate 'forbidden-paths' 'FAIL' ("workspace/ or generated/bundled-skills changes not listed in spec Files: " + (($risky | Select -First 8) -join ', ')) }
else { Gate 'forbidden-paths' 'PASS' 'no dist/cache/artifact/log churn' }
if ($gen.Count -and -not $webTouched) { Gate 'generated-web' 'FAIL' 'generated/public-web-ui changed but no web-ui source change: stray sync churn, drop it' }

# ---------- 6. spec scope (missing paths are added to the spec: WARN, not FAIL) ----------
# Listing files was the most common reason to rerun this script (Nov 25 - Dec 2 2026). The reviewer reads
# the diff either way, so a changed file the spec doesn't list is appended under Files and reported.
# workspace/ and generated/bundled-skills stay a hard FAIL in forbidden-paths above.
$outOfScope = @($src | ? { -not (InSpec $_) -and $_ -notlike 'generated/*' -and $_ -ne 'package.json' -and $_ -notlike 'workspace/*' })
if ($outOfScope.Count -and (Test-Path $specPath)) {
  $add = @($outOfScope | % { '- `' + $_ + '` (auto-added by pr-finish)' })
  $specLines = @(Get-Content $specPath)
  $at = -1
  for ($i = 0; $i -lt $specLines.Count; $i++) { if ($specLines[$i] -match '^##\s+Files\s*$') { $at = $i; break } }
  if ($at -lt 0) { $specLines += @('', '## Files') + $add }
  else {
    $stop = $specLines.Count
    for ($i = $at + 1; $i -lt $specLines.Count; $i++) { if ($specLines[$i] -match '^##\s') { $stop = $i; break } }
    $last = $stop - 1
    while ($last -gt $at -and -not "$($specLines[$last])".Trim()) { $last-- }
    $tail = if ($stop -lt $specLines.Count) { @('') + @($specLines[$stop..($specLines.Count - 1)]) } else { @() }
    $specLines = @($specLines[0..$last]) + $add + $tail
  }
  $specLines | Set-Content -Path $specPath -Encoding UTF8
  $spec = $specLines
  $specFiles = @((Section $spec 'Files') | ? { $_ -match '^\s*-\s+`?([^`\s]+)`?' } | % { $Matches[1] })
  Gate 'scope' 'WARN' ("not in spec Files, added to .pr\SPEC.md (reviewer: confirm they belong): " + (($outOfScope | Select -First 8) -join ', '))
}
elseif ($outOfScope.Count) { Gate 'scope' 'FAIL' ("files not in spec Files: " + (($outOfScope | Select -First 8) -join ', ')) }
else { Gate 'scope' 'PASS' "$($src.Count) source files, all in spec" }

# ---------- 7. size ----------
$lines = 0
git -c core.quotepath=off diff --numstat origin/main...HEAD | % {
  $p = $_ -split "`t"
  if ($p.Count -ge 3 -and $p[2] -notlike 'generated/*' -and $p[0] -ne '-') { $lines += [int]$p[0] + [int]$p[1] }
}
$sizeWhy = Field $spec 'Size justification'
if (($lines -gt $MaxLines -or $src.Count -gt $MaxFiles) -and -not $sizeWhy) { Gate 'size' 'FAIL' "$lines lines / $($src.Count) files exceeds $MaxLines/$MaxFiles. Split the PR or add 'Size justification:' to the spec." }
elseif ($lines -gt $MaxLines -or $src.Count -gt $MaxFiles) { Gate 'size' 'WARN' "$lines lines / $($src.Count) files (justified: $sizeWhy)" }
else { Gate 'size' 'PASS' "$lines lines / $($src.Count) files" }

# ---------- 7c. Test line (the test itself runs in gate 9) ----------
$testCmd = Field $spec 'Test'
$kind = ($branch -split '/')[0]
if (-not $testCmd -or $testCmd -match '^none') {
  if ($kind -in @('docs', 'chore')) { Gate 'test' 'WARN' "no test ($kind branch): $testCmd" }
  else { Gate 'test' 'FAIL' "spec needs 'Test: <command>' that runs a regression test added/extended in this PR (got '$testCmd')" }
} else {
  $testFile = ([regex]::Matches($testCmd, '[\w./-]+\.(regression\.ts|test\.(ts|js|mjs)|mjs|cjs|ts|js)') | % Value | Select -Last 1)
  if ($testFile -and -not ($changed -contains $testFile)) { Gate 'test-in-diff' 'FAIL' "$testFile is not added/changed in this PR. The test must exercise THIS change (both should-fire and should-not-fire)." }
}

# ---------- 7d. parity (spec + diff only, so it runs before anything slow) ----------
$mob = @($src | ? { $_ -like 'web-ui/src/mobile/*' -or $_ -eq 'web-ui/mobile.html' -or $_ -match '^web-ui/src/features/chat/.*mobile-' })
$desk = @($src | ? { ($_ -like 'web-ui/src/pages/*' -or $_ -like 'web-ui/src/features/chat/*' -or $_ -eq 'web-ui/src/desktop-entry.js' -or $_ -eq 'web-ui/index.html') -and $_ -notmatch 'mobile-' })
$oneSided = ($mob.Count -and -not $desk.Count) -or ($desk.Count -and -not $mob.Count)
if ($surface -eq 'both' -and $oneSided) { Gate 'parity' 'FAIL' ("Surface=both but only " + $(if ($mob.Count) { 'mobile' } else { 'desktop' }) + " files changed. Build the other side, or the shared module must be the one both surfaces import (say so in Parity:).") }
if ($oneSided -and -not $parity) { Gate 'parity' 'FAIL' "one-surface UI diff needs 'Parity:' in the spec: 'fixed both: ...' | 'not affected: <file:line evidence>' | 'follow-up #N' | 'single-surface: <reason>'" }
elseif ($surface -eq 'sibling-check' -and $parity -notmatch '^(fixed both|not affected|follow-up)') { Gate 'parity' 'FAIL' "sibling-check needs Parity: fixed both | not affected: <evidence> | follow-up #N (got '$parity')" }
elseif ($surface -eq 'sibling-check' -and $parity -match '^not affected' -and $parity -notmatch '[\w-]+\.(js|ts|css|html):\d+|screenshot|\.png') { Gate 'parity' 'FAIL' "'not affected' needs evidence: a file:line of the other surface's code path or a screenshot path" }
elseif (-not ($results | ? { $_.Gate -eq 'parity' })) { Gate 'parity' 'PASS' $(if ($parity) { $parity } else { "$surface (no one-sided UI diff)" }) }
if ($surface -eq 'both') { Gate 'parity-evidence' 'WARN' 'Surface=both: review requires desktop (?desktop=1) AND mobile (390x844) screenshots before approve' }

# ---------- PREFLIGHT: stop before anything slow when a cheap gate already failed ----------
# Every failure above is reported together, so one fix pass clears them all.
$script:timing['preflight'] = [Math]::Round($script:clock.Elapsed.TotalSeconds, 1)
$preFails = @($results | ? Status -eq 'FAIL')
if ($preFails.Count) {
  $preLine = "TIMING preflight $($script:timing['preflight'])s"
  "# pr-finish $(Get-Date -Format o) on $branch (preflight)`n`n| Gate | Status | Detail |`n|---|---|---|`n$(Get-GateTable)`n`n$preLine" | Set-Content (Join-Path $prDir 'GATES.md') -Encoding UTF8
  Write-Output ''
  Write-Output $preLine
  Write-Output "PREFLIGHT BLOCKED: $($preFails.Count) gate(s) failed before any build or test ran ($((@($preFails | % Gate) | Select -Unique) -join ', ')). Fix them all, then rerun. Nothing was pushed."
  exit 1
}

# ---------- typecheck starts now, in the background ----------
# It reads src/ only and keeps its own .pr\tsc.tsbuildinfo, so it never races a test's build:backend
# (which writes dist/). The result is collected in gate 10 after the web-ui and test gates.
$tscProc = $null
$tscLog = Join-Path $prDir 'tsc.log'
if (-not $SkipTsc -and $tsTouched) {
  # A pr-start warm-up still running owns .pr\tsc.tsbuildinfo: queue the typecheck behind it (inside
  # the background command) so the web-ui and test gates run meanwhile instead of waiting here.
  $waitFor = ''
  $warmPid = Join-Path $prDir 'tsc-warmup.pid'
  if (Test-Path $warmPid) {
    $wp = Get-Process -Id ([int]((Get-Content $warmPid -Raw).Trim())) -ErrorAction SilentlyContinue
    if ($wp -and $wp.ProcessName -in @('cmd', 'node')) {
      $waitFor = "powershell -NoProfile -Command Wait-Process -Id $($wp.Id) -Timeout 180 -ErrorAction SilentlyContinue & "
      Write-Host '  typecheck queued behind the pr-start warm-up (other gates run meanwhile)'
    }
    Remove-Item $warmPid -Force -ErrorAction SilentlyContinue
  }
  # dist\ and .pr\ sit at the same depth, so a copied buildinfo's relative paths stay valid; tsc still
  # rechecks every file whose content hash changed. Use whichever state is newer.
  $tscInfo = Join-Path $prDir 'tsc.tsbuildinfo'
  $distInfo = Join-Path $wt 'dist\.tsbuildinfo'
  if ((Test-Path $distInfo) -and (-not (Test-Path $tscInfo) -or (Get-Item $distInfo).LastWriteTimeUtc -gt (Get-Item $tscInfo).LastWriteTimeUtc)) { Copy-Item $distInfo $tscInfo -Force }
  $tscBin = if (Test-Path "$wt\node_modules\typescript\bin\tsc") { 'node node_modules/typescript/bin/tsc' } else { 'npx tsc' }
  $tscProc = StartBg "$waitFor$tscBin --noEmit -p tsconfig.json --incremental --tsBuildInfoFile .pr/tsc.tsbuildinfo" $tscLog
}

# Open-PR conflict helpers (gate 12) only read git state, so they all start now and run in parallel.
$conflictJobs = @()
$helper = Join-Path $PSScriptRoot 'pr-open-conflicts.ps1'
foreach ($ob in @($OpenPrBranches -split ',' | % { $_.Trim() } | ? { $_ -and $_ -ne $branch })) {
  $argLine = "-NoProfile -ExecutionPolicy Bypass -File `"$helper`" -Branch `"origin/$ob`" -Head HEAD -Base origin/main"
  if ($changed.Count) { $argLine += " -ChangedCsv `"$($changed -join ',')`"" }
  $conflictJobs += @{ Branch = $ob; Job = (StartCaptured 'powershell.exe' $argLine) }
}


# ---------- 8. web-ui: regenerate ONCE, before the tests ----------
# Tests read generated/public-web-ui and sync wipes it first, so it must finish before the test gate.
# sync:web-ui already ends with check:web-ui on current branches; older branches get it run separately.
if ($webTouched) {
  $webSw = [Diagnostics.Stopwatch]::StartNew()
  $syncScript = ''
  try { $syncScript = [string]((Get-Content (Join-Path $wt 'package.json') -Raw | ConvertFrom-Json).scripts.'sync:web-ui') } catch {}
  # The bundle is gitignored build output: regenerate it and make sure nothing under it is tracked again.
  $r2 = Run 'sync:web-ui' 'npm run -s sync:web-ui' (Join-Path $prDir 'webui-sync.log')
  $r = $r2
  if ($r2.Code -eq 0 -and $syncScript -notmatch 'check:web-ui') { $r = Run 'check:web-ui' 'npm run -s check:web-ui' (Join-Path $prDir 'webui.log') }
  if ($r.Code -eq 0) { Gate 'web-ui-sync' 'PASS' 'sync:web-ui + check:web-ui clean (bundle regenerated from source)' }
  else { Gate 'web-ui-sync' 'FAIL' ("sync:web-ui / check:web-ui failed (see .pr\webui-sync.log; generated/public-web-ui is untracked build output). " + $r.Tail) }
  $genDirty = @(git -c core.quotepath=off status --porcelain --untracked-files=all -- generated/public-web-ui)
  if ($r2.Code -ne 0) { Gate 'web-ui-committed' 'FAIL' ("sync:web-ui failed: " + $r2.Tail) }
  elseif ($genDirty.Count) { Gate 'web-ui-committed' 'FAIL' ("$($genDirty.Count) generated/public-web-ui files are tracked again; the bundle is untracked build output. Fix: git rm -r --cached generated/public-web-ui. e.g. " + (($genDirty | Select -First 4) -join '; ')) }
  else { Gate 'web-ui-committed' 'PASS' 'bundle regenerated; untracked build output, nothing to commit' }
  # Deleted paths still count for scope/size gates but cannot be syntax-checked.
  $nodeCheck = @($src | ? { $_ -like 'web-ui/*.js' -and (Test-Path -LiteralPath $_) } | % { node --check $_ 2>&1; if ($LASTEXITCODE) { "BAD $_" } } | ? { $_ -like 'BAD *' })
  if ($nodeCheck.Count) { Gate 'web-ui-syntax' 'FAIL' ($nodeCheck -join ', ') }
  Mark 'web-ui' $webSw
}

# ---------- 9. regression test passes (the Test line was checked in the preflight) ----------
$codeChanged = @($src | ? { $_ -notlike 'workspace/*' -and $_ -notmatch '\.md$' })
$listFile = Join-Path $prDir 'changed-files.txt'
$coveredBy = $null
if ($codeChanged.Count) {
  $codeChanged | Set-Content -Path $listFile -Encoding UTF8
  if (Test-Path 'scripts/ci/gate-plan.mjs') {
    $planJson = node scripts/ci/gate-plan.mjs $listFile "$testCmd"
    if ($LASTEXITCODE -ne 0) { Gate 'test-plan' 'FAIL' 'Could not inspect related checks' }
    else {
      $plan = $planJson | ConvertFrom-Json -ErrorAction Stop
      if ($plan.unregistered) { Gate 'test-coverage' 'WARN' ("No direct CI registration, verify separately: " + ($plan.unregistered -join ', ')) }
      $coveredBy = $plan.covered
    }
  }
}
function Invoke-SpecRegression {
  $testSw = [Diagnostics.Stopwatch]::StartNew()
  $r = Run 'test' $testCmd (Join-Path $prDir 'test.log')
  Mark 'test' $testSw
  if ($r.Code -eq 0) { Gate 'test' 'PASS' "$testCmd" } else { Gate 'test' 'FAIL' ("exit $($r.Code): " + $r.Tail) }
}

if (!$coveredBy -and $testCmd -and $testCmd -notmatch '^none') { Invoke-SpecRegression }

# ---------- 9b. CI parity: what the required GitHub check would catch after the push ----------
# CI runs every entry in scripts/ci/regressions.json. Locally: the source file-size budgets always, plus
# every regression whose test files reference a changed file, so a budget breach or a sibling test
# failure shows up here instead of as a red required 'verify' check (Nov 28 2026: #980 went over the
# session.ts budget and #983 broke the Prom Bot icon test; both passed this script and failed in CI).
$ciSw = [Diagnostics.Stopwatch]::StartNew()
$budget = Run 'check:file-budgets' 'npm run -s check:file-budgets' (Join-Path $prDir 'file-budgets.log')
if ($budget.Code -eq 0) { Gate 'file-budgets' 'PASS' 'check:file-budgets clean' }
else { Gate 'file-budgets' 'FAIL' ("source file-size budgets (see .pr\file-budgets.log): " + $budget.Tail) }
if (-not $codeChanged.Count) { Gate 'ci-related' 'PASS' 'docs-only diff: no CI regression references it' }
elseif (-not (Select-String -Path 'scripts/ci/run-regressions.mjs' -Pattern '--related' -SimpleMatch -Quiet)) { Gate 'ci-related' 'WARN' 'scripts/ci/run-regressions.mjs has no --related on this base (merge origin/main)' }
else {
  $prepared = if (@($results | Where-Object { $_.Gate -eq 'web-ui-sync' -and $_.Status -eq 'PASS' }).Count) { ' --web-ui-ready' } else { '' }
  $r = Run 'ci-related' "node scripts/ci/run-regressions.mjs$prepared --related @`"$listFile`"" (Join-Path $prDir 'ci-related.log')
  $picked = (Get-Content (Join-Path $prDir 'ci-related.log') -ErrorAction SilentlyContinue | Select-String -Pattern '^Regression related' | Select-Object -First 1).Line
  if ($r.Code -eq 0) { Gate 'ci-related' 'PASS' $(if ($picked) { $picked } else { 'related CI regressions pass' }) }
  else { Gate 'ci-related' 'FAIL' ("CI regressions that reference this diff fail (see .pr\ci-related.log): " + $r.Tail) }
}
if ($coveredBy) {
  $ciPassed = @($results | Where-Object { $_.Gate -eq 'ci-related' -and $_.Status -eq 'PASS' }).Count
  $passLine = '^[^a-zA-Z]*PASS ' + [regex]::Escape($coveredBy) + ' \([0-9.]+s\)$'
  if (!$ciPassed) { Gate 'test' 'FAIL' "Related suite did not confirm $testCmd" }
  elseif (Select-String -LiteralPath (Join-Path $prDir 'ci-related.log') -Pattern $passLine -Quiet) {
    Gate 'test' 'PASS' "$testCmd (covered by related suite: $coveredBy)"
  } else {
    # No per-test receipt (for example a cached group). Run the requested check directly.
    Invoke-SpecRegression
  }
}
Mark 'ci parity' $ciSw

# ---------- 10. typecheck (started in the background above) ----------
if ($SkipTsc) { Gate 'tsc' 'WARN' 'SKIPPED by -SkipTsc (only valid with the repository owner''s explicit waiver)' }
elseif ($tscProc) {
  $r = WaitBg $tscProc $tscLog
  $script:timing['tsc (background, overlapped)'] = [Math]::Round(($tscProc.ExitTime - $tscProc.StartTime).TotalSeconds, 1)
  if ($r.Code -eq 0) { Gate 'tsc' 'PASS' 'tsc --noEmit clean (incremental, .pr\tsc.tsbuildinfo)' } else { Gate 'tsc' 'FAIL' ("errors (see .pr\tsc.log): " + $r.Tail) }
} else { Gate 'tsc' 'PASS' 'no .ts/package/tsconfig changes (n/a)' }


# ---------- 12. conflicts with other open PRs ----------
# Delegates to scripts/pr-open-conflicts.ps1 (merge-tree stage records, baseline vs task, regression-tested).
foreach ($cj in $conflictJobs) {
  $ob = $cj.Branch
  $cj.Job.P.WaitForExit()
  $out = @((($cj.Job.Out.Result + "`n" + $cj.Job.Err.Result) -split "`r?`n") | ? { $_ -ne '' })
  $st = [int]$cj.Job.P.ExitCode
  $statuses = @($out | ? { $_ -match '^STATUS:' })
  $status = (($statuses -replace '^STATUS:\s*', '') -join '').Trim()
  $detail = (($out | ? { $_ -match '^(FAIL|WARN): ' }) -replace '^(FAIL|WARN): ', '') -join '; '
  if ($st -notin @(0, 1)) { Gate "vs $ob" 'FAIL' "conflict helper exit $st (not 0 or 1; treated as failure). $detail" }
  elseif ($statuses.Count -ne 1 -or $status -notin @('PASS', 'WARN', 'FAIL')) { Gate "vs $ob" 'FAIL' "conflict helper returned $($statuses.Count) STATUS lines (need exactly one valid); exit $st" }
  elseif ($status -eq 'FAIL' -or $st -eq 1) { if ($status -eq 'FAIL' -and $st -eq 1) { Gate "vs $ob" 'FAIL' $detail } else { Gate "vs $ob" 'FAIL' "helper status/exit mismatch (status $status, exit $st). $detail" } }
  elseif ($status -eq 'WARN') { Gate "vs $ob" 'WARN' $detail }
  else { Gate "vs $ob" 'PASS' 'no conflicts with open PR' }
}


# ---------- 13. PR body ----------
$fails = @($results | ? Status -eq 'FAIL')
$risks = ((Section $spec 'Risks') -join "`n").Trim()
if (-not $risks) { Gate 'risks' 'WARN' 'spec has no Risks section (what could break, how we notice, rollback)' }
$gateTable = ($results | % { "| $($_.Gate) | $($_.Status) | $(($_.Detail -replace '\|', '/' -replace "`n", ' ').Substring(0, [Math]::Min(160, $_.Detail.Length))) |" }) -join "`n"
$body = @"
## Problem
$(((Section $spec 'Problem') -join "`n").Trim())

## Approach
$(((Section $spec 'Chosen approach') -join "`n").Trim())

## Acceptance criteria
$(((Section $spec 'Acceptance') -join "`n").Trim())

## Surfaces
Surface: $surface
PARITY: $(if ($parity) { $parity } else { 'n/a' })

## Risks / rollback
$(if ($risks) { $risks } else { '_not stated_' })

## Validation (pr-finish gates)
| Gate | Status | Detail |
|---|---|---|
$gateTable

Test: ``$testCmd``
"@
$body | Set-Content -Path (Join-Path $prDir 'PR_BODY.md') -Encoding UTF8
$script:timing['total'] = [Math]::Round($script:clock.Elapsed.TotalSeconds, 1)
$timingLine = 'TIMING ' + (($script:timing.GetEnumerator() | % { "$($_.Key) $($_.Value)s" }) -join ' | ')
"# pr-finish $(Get-Date -Format o) on $branch`n`n| Gate | Status | Detail |`n|---|---|---|`n$gateTable`n`n$timingLine" | Set-Content (Join-Path $prDir 'GATES.md') -Encoding UTF8

# ---------- verdict / push ----------
Write-Output ''
Write-Output $timingLine
if ($fails.Count) {
  Write-Output "BLOCKED: $($fails.Count) gate(s) failed. Fix them in this worktree and rerun. Nothing was pushed."
  exit 1
}
if ($NoPush) { Write-Output 'ALL GATES PASS (dry run, -NoPush). PR body: .pr\PR_BODY.md'; exit 0 }
# Plain push only: agents may not force-push. Catch up with `git merge origin/main` (satisfies the 'rebased' gate; squash-merge flattens it).
# If a branch was already rebased locally: `git merge -s ours --no-edit origin/<branch>` makes it fast-forward without changing the tree.
git push -u origin $branch 2>&1 | Select -Last 3
if ($LASTEXITCODE) { Write-Output 'PUSH FAILED'; exit 1 }
Write-Output "PUSHED $branch. Next: connector_github_create_pr {owner:'<repo-owner>', repo:'PromSRC', head:'$branch', base:'main', title:<imperative>, body:<contents of .pr\PR_BODY.md>} then follow the active review contract for this exact head. Opening a PR does not authorize merge or release."
exit 0
