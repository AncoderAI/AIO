#requires -Version 5.1
# Close AIO first. Supply a trusted module and its independently obtained SHA-256.
# Rollback restores the previous module and leaves the backup available.
[CmdletBinding(DefaultParameterSetName = 'Upgrade')]
param(
    [Parameter(Mandatory)][string]$SidecarDirectory,
    [Parameter(Mandatory, ParameterSetName = 'Upgrade')][string]$ModulePath,
    [Parameter(Mandatory, ParameterSetName = 'Upgrade')]
    [ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$Sha256,
    [Parameter(Mandatory, ParameterSetName = 'Rollback')][switch]$Rollback
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-LocalPath([string]$Path, [string]$Name) {
    # Exclude device paths, UNC shares, alternate streams and Win32 aliases.
    $withoutDrive = $Path -replace '^[a-z]:(?=[\\/])', ''
    if ($withoutDrive -match '^[\\/]{2}|:' -or
        ($withoutDrive -split '[\\/]' | Where-Object { $_ -notin '.', '..' -and $_ -match '[. ]$' })) {
        throw "Invalid local path: $Path"
    }
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path).TrimEnd('\')
    if ($full -notmatch '^[a-z]:\\' -or [IO.Path]::GetFileName($full) -ne $Name) {
        throw "Expected a local path ending in $Name"
    }
    return $full
}

function Assert-PlainPath([string]$Path, [bool]$Directory = $false, [bool]$Optional = $false) {
    $parent = [IO.Path]::GetDirectoryName($Path)
    if ($parent) { Assert-PlainPath $parent $true }
    try {
        $attributes = [IO.File]::GetAttributes($Path)
    } catch [IO.FileNotFoundException] {
        if ($Optional) { return }
        throw
    }
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -or
        [bool]($attributes -band [IO.FileAttributes]::Directory) -ne $Directory) {
        throw "Expected a plain path without links: $Path"
    }
    if (!$Directory -and (Get-Item -LiteralPath $Path -Force).LinkType) {
        throw "Linked file: $Path"
    }
}

function Assert-ModuleHeader([IO.Stream]$Stream) {
    $header = [Text.StringBuilder]::new()
    while (($byte = $Stream.ReadByte()) -ne -1 -and $byte -ne 10) {
        if ($byte -gt 127 -or $header.Length -ge 128) { throw 'Invalid ASCII module header' }
        [void]$header.Append([char]$byte)
    }
    if ($header.ToString() -cnotmatch '\A// AIO project-memory API 1 version [0-9]+\.[0-9]+\.[0-9]+\r?\z') {
        throw 'Expected project-memory API 1 and a numeric major.minor.patch version'
    }
    $Stream.Position = 0
}

$root = Get-LocalPath $SidecarDirectory 'probe-sidecar'
$target = [IO.Path]::Combine($root, 'project-memory.cjs')
$backup = "$target.bak"
Assert-PlainPath ([IO.Path]::Combine($root, 'workbench-service.cjs'))
Assert-PlainPath $target
Assert-PlainPath $backup $false $true
if ($Rollback) {
    $source = $backup
    $saveAs = [System.Management.Automation.Language.NullString]::Value
} else {
    $source = Get-LocalPath $ModulePath 'project-memory.cjs'
    if ($source -eq $target) { throw 'Supply a separate module file' }
    # The previous version must be usable by the rollback path.
    $installed = [IO.File]::OpenRead($target)
    try { Assert-ModuleHeader $installed } finally { $installed.Dispose() }
    $saveAs = $backup
}
Assert-PlainPath $source

$temp = [IO.Path]::Combine($root, [IO.Path]::GetRandomFileName())
$created = $false
try {
    $inputFile = [IO.File]::OpenRead($source)
    try {
        Assert-ModuleHeader $inputFile
        if (!$Rollback -and (Get-FileHash -InputStream $inputFile -Algorithm SHA256).Hash -ne $Sha256) {
            throw 'SHA-256 mismatch'
        }
        $inputFile.Position = 0
        $outputFile = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
        $created = $true
        try {
            $inputFile.CopyTo($outputFile)
            $outputFile.Flush($true)
        } finally { $outputFile.Dispose() }
    } finally { $inputFile.Dispose() }

    # ReplaceFile creates the backup as part of the same filesystem operation.
    [IO.File]::Replace($temp, $target, $saveAs)
    $created = $false
} finally {
    if ($created) { [IO.File]::Delete($temp) }
}
