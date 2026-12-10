#Requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Debug', 'Release')]
    [string]$Configuration = 'Release',
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Thyra'),
    [switch]$CreateDesktopShortcut = $true,
    [switch]$NoLaunch
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function New-ThyraShortcut {
    param($Shell, [string]$ShortcutPath)

    $shortcutDir = Split-Path -Parent $ShortcutPath
    New-Item -ItemType Directory -Path $shortcutDir -Force | Out-Null
    $shortcut = $Shell.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $installedExe
    $shortcut.WorkingDirectory = $InstallDir
    $shortcut.IconLocation = "$installedIcon,0"
    $shortcut.Save()
}

$InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
$installedExe = Join-Path $InstallDir 'Thyra.exe'
$installedIcon = Join-Path $InstallDir 'Assets\Thyra.ico'
if (Test-Path -LiteralPath $InstallDir) {
    $existing = Get-Item -LiteralPath $InstallDir -Force
    if (-not $existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "InstallDir must be a regular directory: $InstallDir"
    }
    if (-not (Test-Path -LiteralPath $installedExe -PathType Leaf) -and
        (Get-ChildItem -LiteralPath $InstallDir -Force | Select-Object -First 1)) {
        throw "Choose a dedicated Thyra installation directory: $InstallDir"
    }
}

$project = Join-Path $PSScriptRoot 'src\Thyra.App\Thyra.App.csproj'
$publishTemp = Join-Path ([IO.Path]::GetTempPath()) "thyra-publish-$([Guid]::NewGuid().ToString('N'))"
try {
    & dotnet publish $project -c $Configuration -p:Platform=x64 -r win-x64 --self-contained true -o $publishTemp
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish failed with exit code $LASTEXITCODE."
    }
    foreach ($required in @('Thyra.exe', 'Assets\Thyra.ico')) {
        if (-not (Test-Path -LiteralPath (Join-Path $publishTemp $required) -PathType Leaf)) {
            throw "The publish output is missing $required."
        }
    }

    Get-Process -Name Thyra -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $installedExe } |
        ForEach-Object {
            Stop-Process -InputObject $_ -ErrorAction Stop
            $_.WaitForExit()
        }

    & robocopy.exe $publishTemp $InstallDir /MIR /XJ /R:2 /W:1 /NFL /NDL /NJH /NJS /NP
    if ($LASTEXITCODE -ge 8) {
        throw "Copying Thyra failed with robocopy exit code $LASTEXITCODE."
    }
    # Robocopy uses positive status codes for successful copies as well.
    $global:LASTEXITCODE = 0

    $shell = New-Object -ComObject WScript.Shell
    $startMenuShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Thyra.lnk'
    New-ThyraShortcut $shell $startMenuShortcut
    if ($CreateDesktopShortcut) {
        New-ThyraShortcut $shell (Join-Path $env:USERPROFILE 'Desktop\Thyra.lnk')
    }

    Write-Output "Installed Thyra to $InstallDir"
    if (-not $NoLaunch) {
        Start-Process -FilePath $installedExe -WorkingDirectory $InstallDir
    }
} finally {
    if (Test-Path -LiteralPath $publishTemp) {
        Remove-Item -LiteralPath $publishTemp -Recurse -Force
    }
}
