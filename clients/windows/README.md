# Thyra for Windows

The Windows 11 x64 client uses WinUI 3 for its native window and WebView2 to connect to a running Thyra server. The initial server is `https://dev.yubo.fun`. You can change it in the app's settings.

## Build and test

Use Windows 11 x64, the .NET 10 SDK or a newer SDK that can target .NET 10, the Windows SDK 10.0.26100.0, and the Microsoft Edge WebView2 Evergreen Runtime. NuGet restores the Windows App SDK 2.5.1 dependencies.

Run these commands from `clients/windows` in PowerShell.

```powershell
dotnet build .\ThyraWindows.sln -c Release -p:Platform=x64
dotnet test .\tests\Thyra.Tests\Thyra.Tests.csproj -c Release
```

The Core and test projects also run on other platforms with a compatible .NET SDK. The complete solution builds on Windows.

## Install

```powershell
.\install.ps1
```

The installer publishes a self-contained x64 build, installs it under `%LOCALAPPDATA%\Programs\Thyra`, creates Start Menu and desktop shortcuts, and starts Thyra. Run the same command to update it. Use `-NoLaunch` to skip starting it, `-CreateDesktopShortcut:$false` to skip creating a desktop shortcut, or `-InstallDir` to choose a dedicated installation directory.

## Uninstall

```powershell
.\uninstall.ps1
```

Pass the same `-InstallDir` if you used a custom install path. The uninstaller preserves settings, tabs, and WebView2 data in `%LOCALAPPDATA%\ThyraWindows`. To delete that data, run `.\uninstall.ps1 -RemoveData`.
