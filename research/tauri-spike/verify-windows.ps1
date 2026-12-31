[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$NodeSha256,
    [Parameter(Mandatory)][ValidateNotNullOrEmpty()][string]$OmpModel,
    [string]$NodeExecutable = 'node.exe',
    [string]$OmpExecutable = 'omp.exe',
    [ValidateScript({ Test-Path -LiteralPath $_ -PathType Leaf })][string]$Installer,
    [switch]$WorkflowOnly
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'This verifier requires Windows and WebView2.' }

# PowerShell 5.1 parses BOM-less scripts as ANSI, so build the Unicode name from code points.
$unicodePrefix = -join ([char]0x9A8C, [char]0x8BC1)
$runRoot = Join-Path $PSScriptRoot ('src-tauri/target/verification/' + [guid]::NewGuid().ToString('N'))
$appRoot = Join-Path $runRoot ($unicodePrefix + ' package')
$sessionRoot = Join-Path $runRoot ($unicodePrefix + ' OMP')
New-Item -ItemType Directory -Path $appRoot, $sessionRoot -Force | Out-Null
$reportPath = Join-Path $runRoot 'verification.json'
$report = [ordered]@{
    schemaVersion = 1
    platform = 'windows'
    qualification = 'nsis-debug-extraction-prototype'
    untested = @('clean-install', 'code-signing', 'updater', 'browser-automation-parity',
        'production-terminal-lifecycle', 'authenticated-omp-turns', 'existing-data-migration', 'macos', 'linux')
    architecture = $env:PROCESSOR_ARCHITECTURE
    startedUtc = [DateTime]::UtcNow.ToString('o')
    status = 'failed'
    stage = 'prerequisites'
    checks = [ordered]@{}
}

function Invoke-AppProbe {
    param([string]$Name, [string[]]$ProbeArguments)
    $stdout = Join-Path $runRoot "$Name.stdout.log"
    $stderr = Join-Path $runRoot "$Name.stderr.log"
    # All arguments are switches or Windows file paths, which cannot contain quotes.
    $quoted = ($ProbeArguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo.FileName = $app
    $process.StartInfo.Arguments = $quoted
    $process.StartInfo.WorkingDirectory = $appRoot
    $process.StartInfo.UseShellExecute = $false
    $process.StartInfo.CreateNoWindow = $true
    $process.StartInfo.RedirectStandardOutput = $true
    $process.StartInfo.RedirectStandardError = $true
    try {
        if (-not $process.Start()) { throw "$Name did not start." }
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        $timedOut = -not $process.WaitForExit(90000)
        if ($timedOut -and -not $process.HasExited) {
            & $taskkill /PID $process.Id /T /F *> (Join-Path $runRoot "$Name.cleanup.log")
            if (-not $process.WaitForExit(5000)) {
                $process.Kill()
                if (-not $process.WaitForExit(5000)) {
                    throw "$Name timed out and its app process did not exit after cleanup."
                }
                throw "$Name timed out and process-tree cleanup did not stop the app. See $Name.cleanup.log."
            }
            if ($LASTEXITCODE -ne 0) {
                throw "$Name timed out and process-tree cleanup failed. See $Name.cleanup.log."
            }
        }
        if ([Threading.Tasks.Task]::WaitAll(@($output, $errors), 5000)) {
            $output.Result | Set-Content -LiteralPath $stdout -Encoding UTF8
            $errors.Result | Set-Content -LiteralPath $stderr -Encoding UTF8
        } else {
            throw "$Name did not close its output pipes."
        }
        if ($timedOut) {
            throw "$Name timed out after 90 seconds."
        }
        if ($process.ExitCode -ne 0) {
            throw "$Name exited with code $($process.ExitCode). See $stderr."
        }
        Get-Content -LiteralPath $stdout
    } finally {
        $process.Dispose()
    }
}

function Assert-NoBundledNode {
    if (@(Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $bundledNode }).Count) {
        throw 'Bundled Node processes remain after the probe.'
    }
}

function Invoke-LoggedNative {
    param([string]$Executable, [string[]]$Arguments, [string]$Log)
    # Windows PowerShell can turn native stderr into ErrorRecords even on exit 0.
    $ErrorActionPreference = 'Continue'
    & $Executable @Arguments *> $Log
    if ($LASTEXITCODE -ne 0) { throw "$($report.stage) failed with exit code $LASTEXITCODE. See $Log." }
}

$initialPath = $env:Path
$initialModel = $env:ANCODER_OMP_PROBE_MODEL
$initialResourceCompiler = $env:RC
$initialWindowsVerification = $env:AIO_WINDOWS_VERIFICATION
$lock = $null
try {
    $node = (Get-Command $NodeExecutable -CommandType Application | Select-Object -First 1).Path
    $omp = (Get-Command $OmpExecutable -CommandType Application | Select-Object -First 1).Path
    $npm = (Get-Command npm.cmd -CommandType Application | Select-Object -First 1).Path
    $git = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Path
    $sevenZip = (Get-Command 7z.exe -CommandType Application | Select-Object -First 1).Path
    $taskkill = Join-Path $env:SystemRoot 'System32/taskkill.exe'
    if (-not $env:RC -and -not (Get-Command rc.exe -CommandType Application -ErrorAction SilentlyContinue)) {
        $sdk = (Get-ItemProperty 'HKLM:/SOFTWARE/Microsoft/Windows Kits/Installed Roots' -ErrorAction SilentlyContinue).KitsRoot10
        if ($sdk) {
            $sdkArchitecture = switch ($env:PROCESSOR_ARCHITECTURE) {
                'ARM64' { 'arm64' }
                'x86' { 'x86' }
                default { 'x64' }
            }
            $resourceCompiler = Get-ChildItem -LiteralPath (Join-Path $sdk 'bin') -Directory |
                Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
                Sort-Object { [version]$_.Name } -Descending |
                ForEach-Object { Join-Path $_.FullName "$sdkArchitecture/rc.exe" } |
                Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
                Select-Object -First 1
            if ($resourceCompiler) { $env:RC = $resourceCompiler }
        }
    }
    if ($OmpModel -notmatch '^[^\s/]+/[^\s]+$' -or $OmpModel.Length -gt 512) {
        throw 'OmpModel must be a provider/model selector.'
    }

    if ($WorkflowOnly) {
        $report.qualification = 'workflow-restart-only'
        $report.untested += @('coding-cli-tests', 'plugin-lifecycle', 'general-workbench', 'omp-rpc')
    }
    if ($Installer) {
        $report.qualification = 'specified-release-installer-workflow-restart'
        $report.verifiedInstaller = (Resolve-Path -LiteralPath $Installer).Path
    } else {
        $report.stage = 'lock'
        $lock = [IO.File]::Open((Join-Path (Split-Path -Parent $runRoot) 'build.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
        $report.stage = 'stage-node'
        Invoke-LoggedNative $node @((Join-Path $PSScriptRoot 'stage-node.mjs'), $node, $NodeSha256) (Join-Path $runRoot 'stage-node.log')
        $report.stage = 'build-workbench'
    }
    if (-not $WorkflowOnly -and -not $Installer) {
        Invoke-LoggedNative $node @((Join-Path $PSScriptRoot 'verification/verify-coding.mjs')) (Join-Path $runRoot 'verify-coding.log')
        $report.checks.codingCliTests = $true
    }
    if (-not $Installer) {
        Invoke-LoggedNative $node @((Join-Path $PSScriptRoot 'prepare-workbench.mjs')) (Join-Path $runRoot 'build-workbench.log')

        $report.stage = 'build'
        Push-Location -LiteralPath $PSScriptRoot
        try {
            Invoke-LoggedNative $npm @('exec', '--yes', '--package=@tauri-apps/cli@2.12.6', '--', 'tauri', 'build', '--debug', '--bundles', 'nsis', '--', '--locked') (Join-Path $runRoot 'build.log')
        } finally {
            Pop-Location
        }
    }

    $report.stage = 'extract'
    if ($Installer) {
        $bundle = Get-Item -LiteralPath $Installer
    } else {
        $tauriConfig = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json
        $bundleFilter = "$($tauriConfig.productName)_$($tauriConfig.version)_*-setup.exe"
        $bundles = @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'src-tauri/target/debug/bundle/nsis') -Filter $bundleFilter -File)
        if ($bundles.Count -ne 1) { throw "Expected one NSIS setup executable. Found $($bundles.Count)." }
        $bundle = $bundles[0]
    }
    $verifiedBundle = Join-Path $runRoot $bundle.Name
    Copy-Item -LiteralPath $bundle.FullName -Destination $verifiedBundle
    $report.bundle = [ordered]@{
        bytes = $bundle.Length
        path = $verifiedBundle
        sha256 = (Get-FileHash -LiteralPath $verifiedBundle -Algorithm SHA256).Hash
    }
    Invoke-LoggedNative $sevenZip @('x', $verifiedBundle, "-o$appRoot", '-y') (Join-Path $runRoot 'extract.log')
    $app = Join-Path $appRoot 'ancoder-tauri-spike.exe'
    $terminalHost = Join-Path $appRoot 'probe-sidecar/aio-terminal-host.exe'
    $bundledNode = Join-Path $appRoot 'probe-sidecar/node.exe'
    if (-not (Test-Path -LiteralPath $app -PathType Leaf)) { throw 'App executable is missing from the bundle.' }
    if (-not (Test-Path -LiteralPath $terminalHost -PathType Leaf)) { throw 'Terminal process host is missing from the bundle.' }
    if ((Get-FileHash -LiteralPath $bundledNode -Algorithm SHA256).Hash -ne $NodeSha256) {
        throw 'Bundled Node hash does not match the staged executable.'
    }
    $report.bundledNodeSha256 = $NodeSha256.ToUpperInvariant()
    Invoke-LoggedNative $node @((Join-Path $PSScriptRoot 'stage-node.mjs'), '--verify-windows-pty', (Join-Path $appRoot 'probe-sidecar/node_modules/node-pty')) (Join-Path $runRoot 'verify-resources.log')
    Invoke-LoggedNative $bundledNode @((Join-Path $PSScriptRoot 'verification/verify-omp-metadata-worker.mjs'), (Join-Path $appRoot 'probe-sidecar/omp-metadata-worker.cjs'), (Join-Path $runRoot 'omp-worker-fixture.jsonl')) (Join-Path $runRoot 'verify-omp-worker.log')
    if (-not $WorkflowOnly) {
        Invoke-LoggedNative $bundledNode @(
            (Join-Path $PSScriptRoot 'verification/verify-cli-plugins.mjs'),
            $bundledNode,
            (Join-Path $appRoot 'probe-sidecar/workbench-service.cjs'),
            (Join-Path $appRoot 'probe-sidecar')
        ) (Join-Path $runRoot 'verify-cli-plugins.log')
        $report.checks.codingCliPlugins = $true
    }
    $report.checks.ompMetadataWorker = $true
    $report.checks.bundle = $true
    $report.checks.terminalProcessHost = $true

    $report.stage = 'desktop-smoke'
    $env:Path = Join-Path $env:SystemRoot 'System32'
    if (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue) {
        throw 'System Node remains discoverable on the isolated PATH.'
    }
    if ($Installer -and $WorkflowOnly) {
        $report.checks.releaseBundleResources = $true
    } else {
    $desktop = @(Invoke-AppProbe -Name 'desktop' -ProbeArguments @('--smoke'))
    $nodeLine = @($desktop | Where-Object { $_ -like 'Bundled sidecar:*' })
    if ($nodeLine.Count -ne 1) { throw 'Expected one Node handshake receipt.' }
    $nodeReceipt = $nodeLine[0].Substring('Bundled sidecar: '.Length) | ConvertFrom-Json
    if ($nodeReceipt.id -ne 1 -or $nodeReceipt.protocol -ne 1 -or $nodeReceipt.node -notmatch '^v\d+\.\d+\.\d+') {
        throw 'Invalid Node handshake receipt.'
    }
    $report.checks.bundledNode = $nodeReceipt
    if ($desktop -cnotcontains 'Child WebView loaded the fixture and survived hide/show') {
        throw 'WebView did not confirm a fixture load and hide/show.'
    }
    $report.checks.webviewFixture = $true
    if ($desktop -cnotcontains 'Windows node-pty input, output, resize and exit verified') {
        throw 'PTY did not confirm input, output, resize and exit.'
    }
    $report.checks.pty = $true
    Assert-NoBundledNode
    }

    $report.stage = 'workbench-ui'
    # Keep system Node off PATH while allowing the managed worktree to invoke Git.
    $env:Path = (Split-Path -Parent $git) + ';' + (Join-Path $env:SystemRoot 'System32')
    if (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue) {
        throw 'System Node must remain hidden during workflow verification.'
    }
    $uiProfile = Join-Path $runRoot ($unicodePrefix + ' UI profile')
    $explorerProject = Join-Path $runRoot ($unicodePrefix + ' Explorer Project')
    New-Item -ItemType Directory -Path $explorerProject -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $explorerProject 'README.md') -Value '# AIO workflow smoke fixture' -Encoding UTF8
    Invoke-LoggedNative $git @('init', '--initial-branch=smoke', $explorerProject) (Join-Path $runRoot 'git-init.log')
    Invoke-LoggedNative $git @('-C', $explorerProject, 'config', 'user.name', 'AIO Smoke') (Join-Path $runRoot 'git-config-name.log')
    Invoke-LoggedNative $git @('-C', $explorerProject, 'config', 'user.email', 'aio-smoke@invalid.local') (Join-Path $runRoot 'git-config-email.log')
    Invoke-LoggedNative $git @('-C', $explorerProject, 'add', 'README.md') (Join-Path $runRoot 'git-add.log')
    Invoke-LoggedNative $git @('-C', $explorerProject, 'commit', '-m', 'Initialize workflow smoke fixture') (Join-Path $runRoot 'git-commit.log')
    $report.checks.workflowGitFixture = $true
    if ($WorkflowOnly) {
        $report.stage = 'workflow-restart'
        $env:AIO_WINDOWS_VERIFICATION = 'workflow08'
        $arguments = @('--smoke-workflow', $uiProfile, '--open-folder', $explorerProject)
        $first = @(Invoke-AppProbe -Name 'workflow-start' -ProbeArguments $arguments)
        if ($first -cnotcontains 'AIO workflow checkpoint visible') { throw 'Workflow checkpoint missing.' }
        Assert-NoBundledNode
        $second = @(Invoke-AppProbe -Name 'workflow-resume' -ProbeArguments $arguments)
        if ($second -cnotcontains 'AIO workflow checkpoint restored and all four stages completed exactly once') { throw 'Workflow resume failed.' }
        Assert-NoBundledNode
        $invocationPath = Join-Path $uiProfile 'workflow-smoke-invocations.jsonl'
        $invocations = @(Get-Content -LiteralPath $invocationPath | ForEach-Object { $_ | ConvertFrom-Json })
        $expectedStages = @('plan', 'develop', 'test', 'review')
        if ($invocations.Count -ne 4 -or
            (@($invocations | Select-Object -ExpandProperty stage) -join ',') -cne ($expectedStages -join ',') -or
            @($invocations | Select-Object -ExpandProperty invocationId -Unique).Count -ne 4 -or
            @($invocations | Where-Object { $_.pid -eq $_.parentPid -or $_.pid -le 0 }).Count -ne 0) {
            throw 'Workflow child-process invocation evidence did not prove four unique stage executions.'
        }
        $report.checks.workflowChildProcessInvocations = $invocations
        $report.checks.workflowCheckpointResumeAfterRestart = $true
        $report.checks.workflowManagedWorktree = $true
        $report.checks.workflowFourStagesExactlyOnce = $true
        $report.status = 'passed'
        $report.stage = 'complete'
        return
    }
    $ui = @(Invoke-AppProbe -Name 'workbench-ui' -ProbeArguments @('--smoke-ui', $uiProfile, '--open-folder', $explorerProject))
    if ($ui -cnotcontains 'AIO React workbench and desktop bridge verified') {
        throw 'The installed workbench renderer did not initialize with its desktop bridge.'
    }
    if (Select-String -LiteralPath (Join-Path $runRoot 'workbench-ui.stderr.log') -SimpleMatch 'AttachConsole failed' -Quiet) {
        throw 'Closing the workbench terminal caused a ConPTY cleanup error.'
    }
    $report.checks.workbenchUi = $true
    $report.checks.recentProjectsAndTerminalRestoreBridge = $true
    $report.checks.explorerFolderOpened = $true
    $report.checks.dualWorkspaceLayout = $true
    $report.checks.independentWorkspaceCollapse = $true
    $report.checks.rightTerminalLaunch = $true
    $report.checks.toolbarNewTerminal = $true
    $report.checks.terminalSurfaceSurvivesFold = $true
    $report.checks.ompHeadlessAndBot = $true
    $report.checks.claudeHeadlessAndBot = $true
    $report.checks.codexHeadlessAndBot = $true
    Assert-NoBundledNode

    $report.stage = 'workbench-ui-restore'
    $restoredUi = @(Invoke-AppProbe -Name 'workbench-ui-restore' -ProbeArguments @('--smoke-ui', $uiProfile, '--open-folder', $explorerProject))
    if ($restoredUi -cnotcontains 'AIO React workbench and desktop bridge verified' -or
        $restoredUi -cnotcontains 'AIO isolated terminal restore metadata verified' -or
        $restoredUi -cnotcontains 'AIO workflow checkpoint restored and all four stages completed exactly once') {
        throw 'Restarting the workbench did not preserve terminal restore metadata and the workflow checkpoint.'
    }
    $report.checks.isolatedTerminalRestoreAfterRestart = $true
    $report.checks.workflowCheckpointResumeAfterRestart = $true
    $report.checks.workflowManagedWorktree = $true
    $report.checks.workflowFourStagesExactlyOnce = $true
    Assert-NoBundledNode

    $report.stage = 'folder-drop'
    $dropProfile = Join-Path $runRoot ($unicodePrefix + ' Drop profile')
    $dropProject = Join-Path $runRoot ($unicodePrefix + ' Dropped Project')
    $dropFile = Join-Path $runRoot 'drop-fixture.txt'
    New-Item -ItemType Directory -Path $dropProject -Force | Out-Null
    # Keep managed headless worktrees inside the fixture, even when the verifier runs in a Git checkout.
    Invoke-LoggedNative $git @('init', '--initial-branch=smoke', $dropProject) (Join-Path $runRoot 'drop-init.log')
    Invoke-LoggedNative $git @('-C', $dropProject, '-c', 'user.name=AIO Smoke', '-c', 'user.email=aio-smoke@invalid.local',
        'commit', '--allow-empty', '-m', 'Initialize drop fixture') (Join-Path $runRoot 'drop-commit.log')
    Set-Content -LiteralPath $dropFile -Value 'A regular file must not become a project.'
    $drop = @(Invoke-AppProbe -Name 'folder-drop' -ProbeArguments @('--smoke-ui', $dropProfile, '--drop-folder', $dropFile, $dropProject))
    if ($drop -cnotcontains 'AIO React workbench and desktop bridge verified') {
        throw 'Dropping a folder did not switch the workbench to that project.'
    }
    $report.checks.droppedFolderOpened = $true
    Assert-NoBundledNode

    $report.stage = 'omp-smoke'
    $env:ANCODER_OMP_PROBE_MODEL = $OmpModel
    $rpc = (Invoke-AppProbe -Name 'omp' -ProbeArguments @('--smoke-omp', $omp, $sessionRoot)) | ConvertFrom-Json
    if ($rpc.id -ne 1 -or $rpc.protocol -ne 1 -or $rpc.omp.protocol -ne 2 -or
        $rpc.omp.ready -ne $true -or $rpc.omp.state -ne $true -or $rpc.omp.ephemeral -ne $true -or
        $rpc.omp.pid -isnot [int] -or $rpc.omp.pid -le 0) {
        throw 'Invalid OMP RPC v2 receipt.'
    }
    $report.checks.omp = $rpc.omp
    $sessions = Join-Path $sessionRoot 'sessions'
    if (-not (Test-Path -LiteralPath $sessions -PathType Container) -or
        @(Get-ChildItem -LiteralPath $sessions -Recurse -File -Force).Count -ne 0) {
        throw 'OMP session directory was absent or contained persistent session files.'
    }
    $report.checks.noPersistedOmpSession = $true
    $ompProcessName = [IO.Path]::GetFileNameWithoutExtension($omp)
    if (Get-Process -Id $rpc.omp.pid -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq $ompProcessName }) {
        throw "Owned OMP process $($rpc.omp.pid) remains after the probe."
    }
    $report.checks.noOrphanOmp = $true
    Assert-NoBundledNode
    $report.checks.noOrphanBundledNode = $true
    $report.status = 'passed'
    $report.stage = 'complete'
} catch {
    $report.error = $_.Exception.Message
    throw
} finally {
    if ($lock) { $lock.Dispose() }
    $env:Path = $initialPath
    $env:ANCODER_OMP_PROBE_MODEL = $initialModel
    $env:RC = $initialResourceCompiler
    $env:AIO_WINDOWS_VERIFICATION = $initialWindowsVerification
    $report.finishedUtc = [DateTime]::UtcNow.ToString('o')
    $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportPath -Encoding UTF8
    Write-Host "Verification $($report.status). Evidence: $reportPath"
}
