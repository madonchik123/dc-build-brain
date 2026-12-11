# Push bot refresh tokens and proxy lists to GitHub Actions secrets.
# GitHub caps one secret at 48 KB, so each list is packed into as few
# STEAM_REFRESH_TOKENS_1..N / STEAM_PROXIES_1..N secrets as the cap allows, and
# salts.js merges them back. Run from the repo root:
#
#   pwsh tools/set_steam_secrets.ps1 -DryRun
#   pwsh tools/set_steam_secrets.ps1
#   pwsh tools/set_steam_secrets.ps1 -Proxies bot\.proxies_checked.txt -Prune
#   pwsh tools/set_steam_secrets.ps1 -Repo madonchik123/dc-build-brain
#
# Tokens the audit marked as banned are skipped. Requires the GitHub CLI
# (`gh auth login`) unless -DryRun is passed.
#
# -Prune deletes numbered shards left over from a bigger previous push. It matters for
# proxies: salts.js merges every STEAM_PROXIES_N it can see, so pushing a 2000-line
# list (3 shards) and then a verified 80-line list (1 shard) would otherwise still
# load 1900 dead proxies from shards 2 and 3.
param(
    [string]$Tokens = (Join-Path $PSScriptRoot '..\bot\.refresh_tokens'),
    [string]$AuditFile = (Join-Path $PSScriptRoot '..\bot\_token_audit.jsonl'),
    [string]$Proxies = '',
    [int]$ChunkBytes = 44000,
    [string]$Repo = '',
    [switch]$NoAuditFilter,
    [switch]$Prune,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
if (-not $DryRun -and -not (Get-Command gh -ErrorAction SilentlyContinue)) {
    throw 'gh CLI not found; install it and run gh auth login (or pass -DryRun)'
}

function Read-Lines($path) {
    if (-not (Test-Path $path)) { throw "missing file: $path" }
    return @(Get-Content -LiteralPath $path | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

# Drop tokens the audit marked as banned, so CI does not spend logins on them.
function Get-BadIndices($path) {
    $bad = New-Object 'System.Collections.Generic.HashSet[int]'
    if ($NoAuditFilter -or -not (Test-Path $path)) { return $bad }
    foreach ($line in Get-Content -LiteralPath $path) {
        if (-not $line.Trim()) { continue }
        try {
            $row = $line | ConvertFrom-Json
            if ($row.status -ne 'good') { [void]$bad.Add([int]$row.index) }
        } catch { }
    }
    return $bad
}

# Shard numbers already on GitHub for a prefix, so a smaller push can clean up after
# a bigger one. `gh secret list` prints "NAME<TAB>UPDATED".
function Get-ShardNumbers([string]$prefix) {
    $repoArg = if ($Repo) { @('-R', $Repo) } else { @() }
    $lines = @()
    try { $lines = @(gh secret list @repoArg 2>$null) } catch { return @() }
    $nums = New-Object 'System.Collections.Generic.List[int]'
    foreach ($line in $lines) {
        if ($line -match ('^' + [regex]::Escape($prefix) + '_(\d+)\b')) {
            [void]$nums.Add([int]$Matches[1])
        }
    }
    return $nums
}

function Remove-StaleShards([string]$prefix, [int]$keep) {
    $stale = @(Get-ShardNumbers $prefix | Where-Object { $_ -gt $keep } | Sort-Object)
    if (-not $stale.Count) { return }
    if (-not $Prune) {
        Write-Host ("  note: {0} stale shard(s) still on GitHub ({1}) - re-run with -Prune to delete them" -f `
            $stale.Count, (($stale | ForEach-Object { "$prefix`_$_" }) -join ', '))
        return
    }
    $repoArg = if ($Repo) { @('-R', $Repo) } else { @() }
    foreach ($n in $stale) {
        if ($DryRun) { Write-Host "  would delete $prefix`_$n"; continue }
        gh secret delete "$prefix`_$n" @repoArg
        Write-Host "  deleted stale $prefix`_$n"
    }
}

function Set-SecretFromText([string]$name, [string[]]$lines) {
    $text = ($lines -join "`n") + "`n"
    $bytes = [Text.Encoding]::UTF8.GetByteCount($text)
    if ($bytes -gt 48000) { throw "$name would be $bytes bytes, over GitHub's 48 KB limit; lower -ChunkBytes" }
    Write-Host ("  {0}: {1} lines, {2} bytes" -f $name, $lines.Count, $bytes)
    if ($DryRun) { return }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("secret_" + [guid]::NewGuid().ToString('N') + '.txt')
    [IO.File]::WriteAllText($tmp, $text, (New-Object Text.UTF8Encoding($false)))
    try {
        $repoArg = if ($Repo) { "-R `"$Repo`"" } else { '' }
        cmd /c "gh secret set $name $repoArg < `"$tmp`""
        if ($LASTEXITCODE -ne 0) { throw "gh secret set $name failed" }
    } finally {
        Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
    }
}

# Pack lines into as few secrets as the byte cap allows. 2000 proxies do not fit in
# one 48 KB secret, but they fit in two or three, which is the whole point.
function Split-Shards([string[]]$lines, [int]$maxBytes) {
    $shards = New-Object 'System.Collections.Generic.List[object]'
    $cur = New-Object 'System.Collections.Generic.List[string]'
    $bytes = 0
    foreach ($line in $lines) {
        $lineBytes = [Text.Encoding]::UTF8.GetByteCount($line) + 1
        if ($cur.Count -gt 0 -and ($bytes + $lineBytes) -gt $maxBytes) {
            $shards.Add($cur.ToArray())
            $cur = New-Object 'System.Collections.Generic.List[string]'
            $bytes = 0
        }
        $cur.Add($line)
        $bytes += $lineBytes
    }
    if ($cur.Count -gt 0) { $shards.Add($cur.ToArray()) }
    # The leading comma stops PowerShell from unrolling a one-shard result into
    # its lines, which would otherwise make a 3-line list look like 3 secrets.
    return ,$shards.ToArray()
}

$allLines = Read-Lines $Tokens
$bad = Get-BadIndices $AuditFile
# NOT $tokens: PowerShell variable names are case-insensitive, so $tokens would
# collide with the [string]$Tokens parameter and coerce this list into one string.
$tokenList = @()
for ($i = 0; $i -lt $allLines.Count; $i++) {
    if (-not $bad.Contains($i)) { $tokenList += $allLines[$i] }
}
Write-Host ("tokens: {0} read, {1} banned skipped, {2} to push" -f $allLines.Count, $bad.Count, $tokenList.Count)

$chunks = Split-Shards $tokenList $ChunkBytes
for ($i = 0; $i -lt $chunks.Count; $i++) {
    Set-SecretFromText ('STEAM_REFRESH_TOKENS_' + ($i + 1)) $chunks[$i]
}
Remove-StaleShards 'STEAM_REFRESH_TOKENS' $chunks.Count
if ($chunks.Count -gt 10) {
    Write-Host ("  WARNING: {0} token shards, but the workflow only passes _1.._10; raise that list." -f $chunks.Count)
}

$pchunks = $null
if ($Proxies) {
    $proxyLines = Read-Lines $Proxies
    if ($proxyLines.Count) {
        Write-Host "proxies: $($proxyLines.Count) from $Proxies"
        $pchunks = Split-Shards $proxyLines $ChunkBytes
        for ($i = 0; $i -lt $pchunks.Count; $i++) {
            Set-SecretFromText ('STEAM_PROXIES_' + ($i + 1)) $pchunks[$i]
        }
        Remove-StaleShards 'STEAM_PROXIES' $pchunks.Count
        if ($pchunks.Count -gt 12) {
            Write-Host ("  WARNING: {0} proxy shards, but the workflow only passes _1.._12; raise that list." -f $pchunks.Count)
        }
    }
}

Write-Host ''
if ($DryRun) {
    Write-Host ("dry run: nothing sent to GitHub ({0} token secret(s){1})" -f `
        $chunks.Count, $(if ($pchunks) { ", $($pchunks.Count) proxy secret(s)" } else { '' }))
} else {
    Write-Host "done: $($chunks.Count) token secret(s). The old STEAM_REFRESH_TOKENS can stay; salts.js merges and dedupes it."
    if (-not $Prune) {
        Write-Host 'Anything left over from a bigger previous push is listed above; -Prune deletes it.'
    }
    gh secret list $(if ($Repo) { "-R `"$Repo`"" }) 2>$null | Where-Object { $_ -match 'STEAM_' }
}
