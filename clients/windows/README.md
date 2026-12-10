# Thyra for Windows

Thyra for Windows is a native Windows 11 x64 client. WinUI 3 provides the window, Mica sidebar, workspace and pane navigation, and settings. The Rust Alacritty terminal engine interprets ANSI streams. Direct2D and DirectWrite render the terminal grid and text on the GPU. Terminal settings include seven built-in palettes and an Auto setting that follows the Windows light or dark appearance.

The client connects directly to a running Thyra server over `/ws` for JSON-RPC and terminal streaming. The initial server profile points to `https://dev.yubo.fun`. Add a server profile with an HTTPS URL or use `http://127.0.0.1:8787` for a local bridge. For a server that requires a session cookie, enter the complete `name=value` cookie in the profile's auth cookie field.

## Requirements

- Windows 11 x64 and PowerShell 5.1 or later
- .NET 10 SDK and Windows SDK 10.0.26100.0 or newer
- Visual Studio 2022 or later, or Visual Studio Build Tools, with the Desktop development with C++ workload and x64 MSVC tools
- Rust and Cargo with the `x86_64-pc-windows-msvc` toolchain

NuGet restores the Windows App SDK dependencies.

## Build and test

Open an x64 Native Tools Command Prompt and start PowerShell from it. Run these commands from `clients/windows`.

```powershell
Set-Location .\native\thyra-alacritty
cargo build --release
Set-Location ..\..
New-Item -ItemType Directory -Path .\src\Thyra.App\native\bin\x64 -Force
Copy-Item .\native\thyra-alacritty\target\release\thyra_alacritty.dll .\src\Thyra.App\native\bin\x64\
dotnet build .\ThyraWindows.sln -c Release -p:Platform=x64
dotnet test .\tests\Thyra.Tests\Thyra.Tests.csproj -c Release
```

The Core and test projects also run on other platforms with the .NET 10 SDK.

## Install

Run the installer from a PowerShell prompt in `clients/windows`.

```powershell
.\install.ps1
```

The installer locates the x64 MSVC tools, builds and stages `thyra_alacritty.dll`, then publishes a self-contained x64 app. It verifies the executable, DLL, and icon before copying the app to `%LOCALAPPDATA%\Programs\Thyra`. It creates Start Menu and desktop shortcuts and launches Thyra. Run the same command to update the app.

- `-SkipNativeBuild` uses an x64 DLL already staged in `src\Thyra.App\native\bin\x64` or copies the existing Cargo release output there.
- `-NoLaunch` skips launching the app after installation.
- `-CreateDesktopShortcut:$false` skips creating the desktop shortcut.
- `-InstallDir` selects a dedicated installation directory.

## Uninstall

```powershell
.\uninstall.ps1
```

Pass the same `-InstallDir` if you chose a custom install path. Settings and server profiles are preserved in `%LOCALAPPDATA%\ThyraWindows`. Use `-RemoveData` to delete them.
