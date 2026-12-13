namespace Thyra.Core.Models;

public enum AppThemePreference { System = 0, Light = 1, Dark = 2 }

public enum TerminalRenderMode { Auto = 0, Gpu = 1, Cpu = 2 }

public enum BackdropPreference { MicaAlt = 0, Mica = 1, Acrylic = 2, None = 3 }

public class ServerProfile
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N");
    public string Name { get; set; } = "Thyra";
    public string Url { get; set; } = "https://dev.yubo.fun";
    public string? AuthCookie { get; set; }
    public string? AccentHex { get; set; }
    public bool IsDefault { get; set; }
}

public class WindowPlacementState
{
    public int X { get; set; } = 120;
    public int Y { get; set; } = 80;
    public int Width { get; set; } = 1400;
    public int Height { get; set; } = 900;
    public bool IsMaximized { get; set; }
    public bool HasSavedPosition { get; set; }
}

public class TabSessionState
{
    public string Title { get; set; } = "Thyra";
    public string Url { get; set; } = "https://dev.yubo.fun";
    public string? ServerId { get; set; }
    public bool IsPinned { get; set; }
}

public class AppSettings
{
    public int SchemaVersion { get; set; } = 1;
    public AppThemePreference Theme { get; set; } = AppThemePreference.System;
    public BackdropPreference Backdrop { get; set; } = BackdropPreference.MicaAlt;
    public bool EnableFluentWebTheme { get; set; } = true;
    public bool SyncWindowsAccentColor { get; set; } = true;
    public bool FullKeyboardCapture { get; set; } = true;
    public bool ViewTerminalsByDefault { get; set; }
    public bool MinimizeToTray { get; set; } = false;
    public bool EnableNativeNotifications { get; set; } = true;
    public bool RestoreTabsOnStartup { get; set; } = true;
    public bool AlwaysOnTop { get; set; } = false;
    public bool CompactTitleBar { get; set; } = false;
    public bool LaunchAtLogon { get; set; } = false;
    public string? ActiveServerId { get; set; }
    public List<ServerProfile> Servers { get; set; } = [];
    public List<TabSessionState> OpenTabs { get; set; } = [];
    public int ActiveTabIndex { get; set; } = 0;
    public WindowPlacementState Window { get; set; } = new();

    public string TerminalFontFamily { get; set; } = "Cascadia Code";
    public double TerminalFontSize { get; set; } = 14.0;
    public double TerminalLineHeight { get; set; } = 1.25;
    public string TerminalThemeId { get; set; } = "auto";
    public double TerminalBackgroundOpacity { get; set; } = 0.92;
    public bool TerminalEnableLigatures { get; set; } = true;
    public bool TerminalClearType { get; set; } = true;
    public TerminalRenderMode TerminalRenderMode { get; set; } = TerminalRenderMode.Auto;
    public bool SidebarOpen { get; set; } = true;
    public double SidebarWidth { get; set; } = 280.0;
    public bool ShowQuickPromptBar { get; set; } = false;
    public string? LastConnectionId { get; set; }
    public string? LastPaneId { get; set; }

    public static AppSettings CreateDefault() => new()
    {
        ActiveServerId = "dev-yubo",
        Servers =
        [
            new() { Id = "dev-yubo", Name = "Thyra (dev.yubo.fun)", IsDefault = true },
            new() { Id = "thyra-public", Name = "Thyra (thyra.yubo.fun)", Url = "https://thyra.yubo.fun" },
            new() { Id = "local", Name = "Local Thyra", Url = "http://127.0.0.1:8787" },
        ],
    };

    public ServerProfile GetDefaultServer() =>
        Servers.Find(server => server.Id == ActiveServerId)
        ?? Servers.Find(server => server.IsDefault)
        ?? Servers.FirstOrDefault()
        ?? CreateDefault().Servers[0];
}
