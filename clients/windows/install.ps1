#Requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Debug', 'Release')]
    [string]$Configuration = 'Release',
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\Thyra'),
    [switch]$CreateDesktopShortcut = $true,
    [switch]$NoLaunch,
    [switch]$SkipNativeBuild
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

function Find-VcVars64 {
    $programFilesX86 = [Environment]::GetFolderPath('ProgramFilesX86')
    $vswhere = Join-Path $programFilesX86 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
        $installations = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        foreach ($installation in $installations) {
            $script = Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat'
            if (Test-Path -LiteralPath $script -PathType Leaf) {
                return $script
            }
        }
    }

    foreach ($base in @($env:ProgramFiles, $programFilesX86) | Select-Object -Unique) {
        foreach ($version in @('18', '2026', '2022')) {
            foreach ($edition in @('BuildTools', 'Community', 'Professional', 'Enterprise', 'Preview')) {
                $script = Join-Path $base "Microsoft Visual Studio\$version\$edition\VC\Auxiliary\Build\vcvars64.bat"
                if (Test-Path -LiteralPath $script -PathType Leaf) {
                    return $script
                }
            }
        }
    }

    throw 'Install the Visual Studio Desktop development with C++ workload with x64 MSVC tools, or use -SkipNativeBuild with a prebuilt DLL.'
}

function Build-Alacritty {
    param([string]$NativeDir)

    $originalEnvironment = @{}
    try {
        $link = Get-Command link.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $hasMsvcLinker = $link -and (Test-Path -LiteralPath (Join-Path (Split-Path $link.Source) 'cl.exe') -PathType Leaf)
        if (-not $hasMsvcLinker -or $env:VSCMD_ARG_TGT_ARCH -in @('x86', 'arm64')) {
            $vcvars = Find-VcVars64
            $originalEnvironment['THYRA_VCVARS_PATH'] = $env:THYRA_VCVARS_PATH
            $env:THYRA_VCVARS_PATH = $vcvars
            $vcEnvironment = & cmd.exe /d /c 'call "%THYRA_VCVARS_PATH%" >nul && set'
            if ($LASTEXITCODE -ne 0) {
                throw "Initializing the x64 MSVC environment failed with exit code $LASTEXITCODE."
            }
            foreach ($line in $vcEnvironment) {
                if ($line -match '^([^=]+)=(.*)$') {
                    $name = $Matches[1]
                    $value = $Matches[2]
                    $previousValue = [Environment]::GetEnvironmentVariable($name, 'Process')
                    if ($previousValue -cne $value) {
                        $originalEnvironment[$name] = $previousValue
                        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
                    }
                }
            }
        }

        $rustVersion = & rustc -vV
        if ($LASTEXITCODE -ne 0 -or $rustVersion -notcontains 'host: x86_64-pc-windows-msvc') {
            throw 'Install and select the Rust x86_64-pc-windows-msvc toolchain for the native terminal build.'
        }

        Push-Location -LiteralPath $NativeDir
        try {
            & cargo build --release --target-dir (Join-Path $NativeDir 'target')
            if ($LASTEXITCODE -ne 0) {
                throw "Building the native Alacritty DLL failed with exit code $LASTEXITCODE."
            }
        } finally {
            Pop-Location
        }
    } finally {
        foreach ($name in $originalEnvironment.Keys) {
            [Environment]::SetEnvironmentVariable($name, $originalEnvironment[$name], 'Process')
        }
    }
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
$nativeDir = Join-Path $PSScriptRoot 'native\thyra-alacritty'
$builtDll = Join-Path $nativeDir 'target\release\thyra_alacritty.dll'
$stagedDll = Join-Path $PSScriptRoot 'src\Thyra.App\native\bin\x64\thyra_alacritty.dll'

if (-not $SkipNativeBuild) {
    Build-Alacritty $nativeDir
}
if (-not $SkipNativeBuild -or -not (Test-Path -LiteralPath $stagedDll -PathType Leaf)) {
    if (-not (Test-Path -LiteralPath $builtDll -PathType Leaf)) {
        throw "Native DLL missing at $builtDll. Build the DLL or stage it at $stagedDll."
    }
    New-Item -ItemType Directory -Path (Split-Path -Parent $stagedDll) -Force | Out-Null
    Copy-Item -LiteralPath $builtDll -Destination $stagedDll -Force
}
$publishTemp = Join-Path ([IO.Path]::GetTempPath()) "thyra-publish-$([Guid]::NewGuid().ToString('N'))"
try {
    & dotnet publish $project -c $Configuration -p:Platform=x64 -r win-x64 --self-contained true -o $publishTemp
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish failed with exit code $LASTEXITCODE."
    }
    foreach ($required in @('Thyra.exe', 'thyra_alacritty.dll', 'Assets\Thyra.ico')) {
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
    $startMenuShortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Thyra.lnk'
    New-ThyraShortcut $shell $startMenuShortcut
    if ($CreateDesktopShortcut) {
        New-ThyraShortcut $shell (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Thyra.lnk')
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
