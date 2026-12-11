using System.Text.Json;
using Thyra.Core.Models;
using Thyra.Core.Services;

namespace Thyra.Tests;

public sealed class SettingsStoreTests : IDisposable
{
    private readonly string _directory = Path.Combine(Path.GetTempPath(), $"thyra-tests-{Guid.NewGuid():N}");

    private SettingsStore Store => new(Path.Combine(_directory, "profile", "settings.json"));

    [Fact]
    public void MissingFileUsesFreshDefaults()
    {
        var settings = Store.Load();

        Assert.Equal("dev-yubo", settings.ActiveServerId);
        Assert.Equal(AppThemePreference.System, settings.Theme);
        Assert.Equal(BackdropPreference.MicaAlt, settings.Backdrop);
        Assert.True(settings.FullKeyboardCapture);
        Assert.Equal("Cascadia Code", settings.TerminalFontFamily);
        Assert.Equal(14, settings.TerminalFontSize);
        Assert.Equal(1.25, settings.TerminalLineHeight);
        Assert.Equal("auto", settings.TerminalThemeId);
        Assert.Equal(0.92, settings.TerminalBackgroundOpacity);
        Assert.True(settings.TerminalEnableLigatures);
        Assert.True(settings.TerminalClearType);
        Assert.Equal(TerminalRenderMode.Auto, settings.TerminalRenderMode);
        Assert.True(settings.SidebarOpen);
        Assert.Equal(280, settings.SidebarWidth);
        Assert.False(settings.ShowQuickPromptBar);
        Assert.Null(settings.LastConnectionId);
        Assert.Null(settings.LastPaneId);
        Assert.Collection(settings.Servers,
            server =>
            {
                Assert.Equal("dev-yubo", server.Id);
                Assert.Equal("Thyra (dev.yubo.fun)", server.Name);
                Assert.Equal("https://dev.yubo.fun", server.Url);
                Assert.True(server.IsDefault);
            },
            server =>
            {
                Assert.Equal("thyra-public", server.Id);
                Assert.Equal("Thyra (thyra.yubo.fun)", server.Name);
                Assert.Equal("https://thyra.yubo.fun", server.Url);
                Assert.False(server.IsDefault);
            },
            server =>
            {
                Assert.Equal("local", server.Id);
                Assert.Equal("Local Thyra", server.Name);
                Assert.Equal("http://127.0.0.1:8787", server.Url);
                Assert.False(server.IsDefault);
            });
        settings.Servers.Clear();
        Assert.Equal("dev-yubo", settings.GetDefaultServer().Id);
        Assert.Equal(3, Store.Load().Servers.Count);
        Assert.False(File.Exists(Store.SettingsPath));
    }

    [Fact]
    public void RoundTripsPreferencesProfilesTabsAndWindowPlacement()
    {
        var settings = AppSettings.CreateDefault();
        settings.Theme = AppThemePreference.Dark;
        settings.Backdrop = BackdropPreference.Acrylic;
        settings.FullKeyboardCapture = false;
        settings.LaunchAtLogon = true;
        settings.ActiveServerId = "local";
        settings.GetDefaultServer().AccentHex = "#123456";
        settings.GetDefaultServer().AuthCookie = "thyra_session=example";
        settings.TerminalFontFamily = "Consolas";
        settings.TerminalFontSize = 18.5;
        settings.TerminalLineHeight = 1.4;
        settings.TerminalThemeId = "github-light";
        settings.TerminalBackgroundOpacity = 0.75;
        settings.TerminalEnableLigatures = false;
        settings.TerminalClearType = false;
        settings.TerminalRenderMode = TerminalRenderMode.Gpu;
        settings.SidebarOpen = false;
        settings.SidebarWidth = 340;
        settings.ShowQuickPromptBar = true;
        settings.LastConnectionId = "remote";
        settings.LastPaneId = "pane-1";
        settings.OpenTabs = [new(), new() { Title = "Pinned", Url = "http://127.0.0.1:8787/pane", ServerId = "local", IsPinned = true }];
        settings.ActiveTabIndex = 1;
        settings.Window = new() { X = -420, Y = 90, Width = 1600, Height = 950, HasSavedPosition = true, IsMaximized = true };

        Store.Save(settings);
        var actual = Store.Load();

        Assert.Equal(JsonSerializer.Serialize(settings), JsonSerializer.Serialize(actual));
        Assert.Equal("local", actual.GetDefaultServer().Id);
    }

    [Fact]
    public void SaveReplacesExistingFileAndCleansUpTemporaryFile()
    {
        var original = AppSettings.CreateDefault();
        Store.Save(original);

        original.Theme = AppThemePreference.Dark;
        Store.Save(original);

        Assert.Equal(AppThemePreference.Dark, Store.Load().Theme);
        Assert.Equal(Store.SettingsPath, Assert.Single(Directory.GetFiles(Path.GetDirectoryName(Store.SettingsPath)!)));
    }

    [Fact]
    public void FailedRenameCleansUpTemporaryFile()
    {
        Directory.CreateDirectory(Store.SettingsPath);

        var failure = Record.Exception(() => Store.Save(AppSettings.CreateDefault()));

        Assert.True(failure is IOException or UnauthorizedAccessException);
        Assert.True(Directory.Exists(Store.SettingsPath));
        Assert.Empty(Directory.GetFiles(Path.GetDirectoryName(Store.SettingsPath)!));
    }

    [Theory]
    [InlineData("{ broken")]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("{\"theme\":\"unexpected\"}")]
    public void CorruptSettingsRecoverDefaults(string json)
    {
        WriteSettings(json);

        Assert.Equal("dev-yubo", Store.Load().ActiveServerId);
        Assert.Equal(3, Store.Load().Servers.Count);
    }

    [Fact]
    public void NormalizesServerListAndTabIndex()
    {
        WriteSettings("""
            {
              "servers": [null, {"id":"bad","url":"file:///tmp/bad"},
                {"id":"good","name":" ","url":" localhost:8787/ ","isDefault":true}],
              "activeServerId":"bad",
              "openTabs":[{},null,{}],
              "activeTabIndex":99,
              "window":null
            }
            """);

        var settings = Store.Load();
        var server = Assert.Single(settings.Servers);
        Assert.Equal("http://localhost:8787", server.Url);
        Assert.Equal("localhost:8787", server.Name);
        Assert.Equal("good", settings.ActiveServerId);
        Assert.Equal(2, settings.OpenTabs.Count);
        Assert.Equal(1, settings.ActiveTabIndex);
        Assert.Equal(1400, settings.Window.Width);
    }

    [Theory]
    [InlineData("[]")]
    [InlineData("null")]
    [InlineData("[{\"url\":\"data:text/plain,no\"}]")]
    public void EmptyOrInvalidServerListUsesBuiltInProfiles(string servers)
    {
        WriteSettings($$"""{"servers":{{servers}},"activeTabIndex":-1,"openTabs":null}""");

        var settings = Store.Load();
        Assert.Equal(3, settings.Servers.Count);
        Assert.Equal("dev-yubo", settings.ActiveServerId);
        Assert.Equal(0, settings.ActiveTabIndex);
        Assert.Empty(settings.OpenTabs);
    }

    [Theory]
    [InlineData("-20", 8, 1, 0.4, 200)]
    [InlineData("1000", 36, 2, 1, 440)]
    [InlineData("1e300", 36, 2, 1, 440)]
    public void ClampsTerminalAndSidebarBounds(
        string input, double fontSize, double lineHeight, double opacity, double sidebarWidth)
    {
        WriteSettings($$"""
            {"terminalFontSize":{{input}},"terminalLineHeight":{{input}},
             "terminalBackgroundOpacity":{{input}},"sidebarWidth":{{input}}}
            """);

        var settings = Store.Load();

        Assert.Equal(fontSize, settings.TerminalFontSize);
        Assert.Equal(lineHeight, settings.TerminalLineHeight);
        Assert.Equal(opacity, settings.TerminalBackgroundOpacity);
        Assert.Equal(sidebarWidth, settings.SidebarWidth);
    }

    [Fact]
    public void ExistingSettingsUseDefaultsForMissingNativePreferences()
    {
        WriteSettings("""
            {"theme":2,"fullKeyboardCapture":false,
             "terminalFontFamily":"Cascadia Mono","terminalBackgroundOpacity":0.88}
            """);

        var settings = Store.Load();

        Assert.Equal(AppThemePreference.Dark, settings.Theme);
        Assert.False(settings.FullKeyboardCapture);
        Assert.Equal("Cascadia Mono", settings.TerminalFontFamily);
        Assert.Equal(0.88, settings.TerminalBackgroundOpacity);
        Assert.True(settings.TerminalEnableLigatures);
        Assert.True(settings.TerminalClearType);
        Assert.Equal(TerminalRenderMode.Auto, settings.TerminalRenderMode);
        Assert.Equal("auto", settings.TerminalThemeId);
        Assert.True(settings.SidebarOpen);
    }

    [Theory]
    [InlineData(2, TerminalRenderMode.Cpu)]
    [InlineData(-1, TerminalRenderMode.Auto)]
    [InlineData(99, TerminalRenderMode.Auto)]
    public void NormalizesInvalidRenderModesWithoutDroppingOtherPreferences(int mode, TerminalRenderMode expected)
    {
        WriteSettings($$"""
            {"terminalRenderMode":{{mode}},"terminalEnableLigatures":false,"terminalClearType":false}
            """);

        var settings = Store.Load();

        Assert.Equal(expected, settings.TerminalRenderMode);
        Assert.False(settings.TerminalEnableLigatures);
        Assert.False(settings.TerminalClearType);
    }

    private void WriteSettings(string json)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Store.SettingsPath)!);
        File.WriteAllText(Store.SettingsPath, json);
    }

    public void Dispose()
    {
        if (Directory.Exists(_directory))
            Directory.Delete(_directory, recursive: true);
    }
}
