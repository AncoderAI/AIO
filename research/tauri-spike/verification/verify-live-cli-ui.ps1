[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$VerificationDirectory,
    [Parameter(Mandatory)][ValidateSet('codex', 'claude')][string]$Provider
)
$ErrorActionPreference = 'Stop'
$folder = (Resolve-Path -LiteralPath $VerificationDirectory).Path
$package = Get-Content -LiteralPath (Join-Path $folder 'verification.json') -Encoding UTF8 -Raw | ConvertFrom-Json
if ($package.status -ne 'passed') { throw 'First verify the packaged desktop application.' }
$exe = @(Get-ChildItem -LiteralPath $folder -Directory | ForEach-Object {
    $candidate = Join-Path $_.FullName 'ancoder-tauri-spike.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $candidate }
})
if ($exe.Count -ne 1) { throw 'Expected one extracted AIO executable.' }
$run = (New-Item -ItemType Directory -Path (Join-Path $folder ("live-$Provider-" + [guid]::NewGuid().ToString('N')))).FullName
$profile = Join-Path $run 'profile'
$report = [ordered]@{ provider = $Provider; passed = $false; packageSha256 = $package.bundle.sha256; startedUtc = [datetime]::UtcNow.ToString('o') }
$process = New-Object System.Diagnostics.Process
try {
    $sidecar = Join-Path (Split-Path -Parent $exe[0]) 'probe-sidecar'
    $seed = & (Join-Path $sidecar 'node.exe') (Join-Path $PSScriptRoot 'seed-live-cli-profile.mjs') $profile $sidecar $Provider 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Could not seed the live $Provider profile: $($seed -join ' ')" }
    $report.profileSeed = ($seed -join "`n").Trim()
    $process.StartInfo.FileName = $exe[0]
    $process.StartInfo.Arguments = "--live-$Provider-ui " + '"' + $profile + '"'
    $process.StartInfo.WorkingDirectory = Split-Path -Parent $exe[0]
    $process.StartInfo.UseShellExecute = $false
    $process.StartInfo.RedirectStandardOutput = $true
    $process.StartInfo.RedirectStandardError = $true
    if (-not $process.Start()) { throw 'Could not start the packaged application.' }
    $out = $process.StandardOutput.ReadToEndAsync()
    $err = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(405000)) {
        & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $process.Id /T /F | Out-Null
        throw "Real $Provider UI check timed out."
    }
    $out.Result | Set-Content -LiteralPath (Join-Path $run 'stdout.log') -Encoding UTF8
    $err.Result | Set-Content -LiteralPath (Join-Path $run 'stderr.log') -Encoding UTF8
    if ($process.ExitCode -ne 0 -or $out.Result -notmatch 'AIO React workbench and desktop bridge verified') {
        throw "Real $Provider UI check failed. Inspect stderr.log."
    }
    $sessions = Get-Content -LiteralPath (Join-Path $profile 'coding-sessions.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $session = $sessions[0]
    $messages = @($session.messages)
    if (@($sessions).Count -ne 1 -or $session.provider -ne $Provider -or $session.status -ne 'idle' -or !$session.nativeId -or
        $messages.Count -ne 4 -or $messages[0].role -ne 'user' -or $messages[1].role -ne 'assistant' -or
        $messages[2].role -ne 'user' -or $messages[3].role -ne 'assistant') { throw 'Invalid live session receipt.' }
    $nonce = [regex]::Match($messages[0].text, '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}').Value
    $expected = (1..8 | ForEach-Object { "AIO-$_-$nonce" }) -join [char]10
    if (!$nonce -or $messages[1].text.Trim() -cne $expected) { throw 'Reply did not match this run.' }
    if ($messages[3].text.Trim() -cne $expected.Replace('AIO-', 'WARM-')) { throw 'Follow-up did not recall the prior reply.' }
    $latencies = [regex]::Match($out.Result, 'AIO first visible text ms: (\d+),(\d+)')
    if (!$latencies.Success) { throw 'Missing streaming latency samples.' }
    $report.firstVisibleTextMs = @([int]$latencies.Groups[1].Value, [int]$latencies.Groups[2].Value)
    $report.turns = 2
    $report.visiblePartialBeforeCompletion = $true
    $report.matchedReplyLines = 8
    $report.passed = $true
} finally {
    $report.finishedUtc = [datetime]::UtcNow.ToString('o')
    $process.Dispose()
    $report | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $run 'live-ui.json') -Encoding UTF8
    Write-Host "Live $Provider evidence: $run"
}
