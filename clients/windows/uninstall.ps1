#Requires -Version 5.1
[CmdletBinding()]
param(
    [switch]$RemoveData,
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Thyra')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
$installedExe = Join-Path $InstallDir 'Thyra.exe'
if (Test-Path -LiteralPath $InstallDir) {
    $existing = Get-Item -LiteralPath $InstallDir -Force
    if (-not $existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        -not (Test-Path -LiteralPath $installedExe -PathType Leaf)) {
        throw "Thyra.exe was not found in a regular installation directory at $InstallDir."
    }

    Get-Process -Name Thyra -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $installedExe } |
        ForEach-Object {
            Stop-Process -InputObject $_ -ErrorAction Stop
            $_.WaitForExit()
        }
    Remove-Item -LiteralPath $InstallDir -Recurse -Force
}

$shell = New-Object -ComObject WScript.Shell
$shortcuts = @(
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Thyra.lnk'),
    (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Thyra.lnk')
)
foreach ($path in $shortcuts) {
    if ((Test-Path -LiteralPath $path -PathType Leaf) -and
        $shell.CreateShortcut($path).TargetPath -eq $installedExe) {
        Remove-Item -LiteralPath $path -Force
    }
}

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$startup = Get-ItemProperty -LiteralPath $runKey -Name ThyraWindows -ErrorAction SilentlyContinue
if ($null -ne $startup -and $startup.ThyraWindows -eq ('"' + $installedExe + '"')) {
    Remove-ItemProperty -LiteralPath $runKey -Name ThyraWindows
}

if ($RemoveData) {
    $dataDir = Join-Path $env:LOCALAPPDATA 'ThyraWindows'
    if (Test-Path -LiteralPath $dataDir) {
        Remove-Item -LiteralPath $dataDir -Recurse -Force
    }
}

Write-Output 'Uninstalled Thyra.'
