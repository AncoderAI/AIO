$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:LOCALAPPDATA 'tauri\NSIS\makensis.exe'
$root = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP "aio-lock-$([guid]::NewGuid())")).FullName
$runtime = New-Item -ItemType Directory -Path "$root\probe-sidecar"
$node = "$runtime\node.exe"
$hostFile = "$runtime\aio-terminal-host.exe"

# Exercise the actual hooks without invoking Tauri's registry or shortcut writes.
function Test-RuntimeHook($hook, $expected) {
    $process = Start-Process "$root\$hook.exe" -PassThru -WindowStyle Hidden
    if (-not $process.WaitForExit(15000)) { throw "$hook timed out" }
    if ($process.ExitCode -ne $expected) { throw "$hook returned $($process.ExitCode), expected $expected" }
}

try {
    Copy-Item "$PSScriptRoot\..\src-tauri\explorer-menu.nsh" $root
    # Simulate an existing installation without touching the current user's AIO.
    $hooks = Get-Content "$root\explorer-menu.nsh" -Raw
    $hooks.Replace('ReadRegStr $INSTDIR HKCU "Software\ancoder\AIO" ""', 'StrCpy $INSTDIR "$EXEDIR"') |
        Set-Content "$root\explorer-menu.nsh" -Encoding UTF8
    foreach ($hook in 'PREINSTALL', 'PREUNINSTALL') {
        @"
Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "$hook.exe"
!define MAINBINARYNAME "test"
!define PRODUCTNAME "AIO"
!macro CheckIfAppIsRunning path name
!macroend
!include "explorer-menu.nsh"
Section
  StrCpy `$INSTDIR "`$EXEDIR"
  !insertmacro NSIS_HOOK_$hook
SectionEnd
"@ | Set-Content "$root\test.nsi" -Encoding UTF8
        & $compiler /V2 "$root\test.nsi"
        if ($LASTEXITCODE) { throw 'NSIS compilation failed' }
        Test-RuntimeHook $hook 0
    }
    @'
Unicode true
RequestExecutionLevel user
OutFile "previous.exe"
!include "explorer-menu.nsh"
Section
  Quit
SectionEnd
'@ | Set-Content "$root\previous.nsi" -Encoding UTF8
    & $compiler /V2 "$root\previous.nsi"
    if ($LASTEXITCODE) { throw 'Previous installation check compilation failed' }
    Copy-Item (Get-Command node.exe).Source $node
    $hash = (Get-FileHash $node).Hash
    $child = Start-Process $node -ArgumentList '-e "setInterval(()=>{},1000)"' -PassThru -WindowStyle Hidden
    try {
        Test-RuntimeHook PREINSTALL 2
        if ($child.HasExited) { throw 'Running Node was terminated' }
    } finally {
        if (-not $child.HasExited) { $child.Kill(); $child.WaitForExit() }
    }
    $lock = [IO.File]::Open($node, 'Open', 'Read', 'Read')
    try {
        $retry = Start-Process "$root\PREINSTALL.exe" -PassThru -WindowStyle Hidden
        if ($retry.WaitForExit(1000)) { throw 'Installer did not wait for the lock' }
    } finally { $lock.Dispose() }
    if (-not $retry.WaitForExit(15000) -or $retry.ExitCode -ne 0) {
        throw 'Installer did not continue automatically after release'
    }
    if ((Get-FileHash $node).Hash -ne $hash) { throw 'Node was modified' }
    # Sharing writes does not grant FILE_SHARE_DELETE.
    $lock = [IO.File]::Open($node, 'Open', 'Read', 'ReadWrite')
    try {
        Test-RuntimeHook PREINSTALL 0
        Test-RuntimeHook PREUNINSTALL 2
        foreach ($mode in '/P', '/P /UPDATE') {
            $probe = Start-Process "$root\previous.exe" -ArgumentList $mode -PassThru -WindowStyle Hidden
            $expected = if ($mode -eq '/P') { 2 } else { 0 }
            if (-not $probe.WaitForExit(15000) -or $probe.ExitCode -ne $expected) {
                throw "Unexpected previous installation check result for $mode"
            }
        }
    } finally { $lock.Dispose() }
    $lock = [IO.File]::Open($hostFile, 'Create', 'Write', 'None')
    try { Test-RuntimeHook PREUNINSTALL 2 } finally { $lock.Dispose() }
    Test-RuntimeHook PREUNINSTALL 0
    Write-Output 'Runtime lock checks passed'
} finally {
    if ((Resolve-Path -LiteralPath $root).Path -eq $root -and (Split-Path $root) -eq $env:TEMP) {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
