[CmdletBinding()]
param([string]$Installer)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'AIO Windows packaging requires Windows.' }

$sevenZip = (Get-Command 7z.exe -CommandType Application).Source
if (-not $Installer) {
    Push-Location -LiteralPath $PSScriptRoot
    try {
        & node.exe prepare-workbench.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the AIO workbench.' }
        & npm.cmd exec --yes --package=@tauri-apps/cli@2.12.6 -- tauri build --bundles nsis -- --locked
        if ($LASTEXITCODE -ne 0) { throw 'Could not build the AIO installer.' }
    } finally {
        Pop-Location
    }
    $config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json
    $bundle = Join-Path $PSScriptRoot 'src-tauri/target/release/bundle/nsis'
    $installers = @(Get-ChildItem -LiteralPath $bundle -Filter "$($config.productName)_$($config.version)_*-setup.exe" -File)
    if ($installers.Count -ne 1) { throw 'Expected one AIO installer. Pass -Installer to choose the file.' }
    $Installer = $installers[0].FullName
}

$setup = Get-Item -LiteralPath $Installer
if ($setup.PSIsContainer -or $setup.Name -notlike '*-setup.exe') { throw 'Expected an AIO *-setup.exe installer.' }
$makensis = (Get-Command makensis.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $makensis) { $makensis = Join-Path $env:LOCALAPPDATA 'tauri/NSIS/makensis.exe' }
if (-not (Test-Path -LiteralPath $makensis -PathType Leaf)) { throw 'Could not find makensis.exe in PATH or the Tauri cache.' }

$portableName = $setup.Name -replace '-setup\.exe$', '-portable.exe'
$portablePath = Join-Path $setup.DirectoryName $portableName
$buildId = [guid]::NewGuid().ToString('N')
$stagingName = '.aio-portable-' + $buildId
$staging = New-Item -ItemType Directory -Path (Join-Path $setup.DirectoryName $stagingName)
try {
    $payload = Join-Path $staging.FullName 'payload'
    & $sevenZip x $setup.FullName 'ancoder-tauri-spike.exe' 'probe-sidecar\*' "-o$payload" -y
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract the AIO application from the installer.' }
    foreach ($file in @('ancoder-tauri-spike.exe', 'probe-sidecar/aio-terminal-host.exe', 'probe-sidecar/node.exe', 'probe-sidecar/workbench-service.cjs', 'probe-sidecar/node_modules/node-pty/package.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $payload $file) -PathType Leaf)) { throw "Missing portable payload file $file." }
    }
    $temporaryExe = Join-Path $staging.FullName $portableName
    $icon = Join-Path $PSScriptRoot 'src-tauri/icons/icon.ico'
    & $makensis "/DAIO_PAYLOAD=$payload" "/DAIO_OUTPUT=$temporaryExe" "/DAIO_ICON=$icon" (Join-Path $PSScriptRoot 'portable-windows.nsi')
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $temporaryExe -PathType Leaf)) { throw 'Could not build the portable AIO executable.' }
    if (Test-Path -LiteralPath $portablePath -PathType Leaf) {
        try {
            [IO.File]::Replace($temporaryExe, $portablePath, (Join-Path $staging.FullName 'previous-portable.exe'))
        } catch [IO.IOException], [UnauthorizedAccessException] {
            # Windows can lock the existing portable executable while it runs.
            $alternateName = $portableName -replace '-portable\.exe$', ('-' + $buildId.Substring(0, 8) + '-portable.exe')
            $portablePath = Join-Path $setup.DirectoryName $alternateName
            Move-Item -LiteralPath $temporaryExe -Destination $portablePath
        }
    } else {
        Move-Item -LiteralPath $temporaryExe -Destination $portablePath
    }
} finally {
    $resolvedStaging = Resolve-Path -LiteralPath $staging.FullName
    if ($resolvedStaging.Path -eq (Join-Path $setup.DirectoryName $stagingName)) {
        Remove-Item -LiteralPath $resolvedStaging.Path -Recurse -Force
    }
}

Write-Output $setup.FullName
Write-Output $portablePath
