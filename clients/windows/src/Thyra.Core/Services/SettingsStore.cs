using System.Text.Json;
using Thyra.Core.Models;

namespace Thyra.Core.Services;

public class SettingsStore
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = true,
    };

    public static string DefaultAppDataDir =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ThyraWindows");
    public static string DefaultSettingsPath => Path.Combine(DefaultAppDataDir, "settings.json");
    public static string DefaultWebViewDataDir => Path.Combine(DefaultAppDataDir, "WebView2");

    public SettingsStore(string? settingsPath = null) =>
        SettingsPath = Path.GetFullPath(settingsPath ?? DefaultSettingsPath);

    public string SettingsPath { get; }

    public AppSettings Load()
    {
        try
        {
            using var stream = new FileStream(SettingsPath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            var settings = JsonSerializer.Deserialize<AppSettings>(stream, JsonOptions);
            if (settings is null)
                return AppSettings.CreateDefault();

            Normalize(settings);
            return settings;
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
        {
            return AppSettings.CreateDefault();
        }
    }

    public void Save(AppSettings settings)
    {
        var directory = Path.GetDirectoryName(SettingsPath)!;
        Directory.CreateDirectory(directory);
        var temporaryPath = Path.Combine(directory, $".thyra-settings-{Guid.NewGuid():N}.tmp");

        try
        {
            using (var stream = new FileStream(temporaryPath, FileMode.CreateNew, FileAccess.Write))
            {
                JsonSerializer.Serialize(stream, settings, JsonOptions);
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporaryPath, SettingsPath, overwrite: true);
        }
        finally
        {
            File.Delete(temporaryPath);
        }
    }

    private static void Normalize(AppSettings settings)
    {
        settings.Servers ??= [];
        settings.Servers.RemoveAll(server => server is null || !NormalizeServer(server));
        if (settings.Servers.Count == 0)
            settings.Servers = AppSettings.CreateDefault().Servers;
        settings.ActiveServerId = settings.GetDefaultServer().Id;

        settings.OpenTabs ??= [];
        settings.OpenTabs.RemoveAll(tab => tab is null);
        settings.ActiveTabIndex = Math.Clamp(settings.ActiveTabIndex, 0, Math.Max(0, settings.OpenTabs.Count - 1));
        settings.Window ??= new();
        if (string.IsNullOrWhiteSpace(settings.TerminalFontFamily))
            settings.TerminalFontFamily = "Cascadia Code";
        if (string.IsNullOrWhiteSpace(settings.TerminalThemeId))
            settings.TerminalThemeId = "auto";

        settings.TerminalFontSize = Clamp(settings.TerminalFontSize, 8, 36, 14);
        settings.TerminalLineHeight = Clamp(settings.TerminalLineHeight, 1, 2, 1.25);
        settings.TerminalBackgroundOpacity = Clamp(settings.TerminalBackgroundOpacity, 0.4, 1, 0.92);
        if (!Enum.IsDefined(settings.TerminalRenderMode))
            settings.TerminalRenderMode = TerminalRenderMode.Auto;
        settings.SidebarWidth = Clamp(settings.SidebarWidth, 200, 440, 280);
    }

    private static double Clamp(double value, double min, double max, double fallback) =>
        double.IsNaN(value) ? fallback : Math.Clamp(value, min, max);

    private static bool NormalizeServer(ServerProfile server)
    {
        if (!UrlRouting.TryNormalizeServerUrl(server.Url, out var url, out _))
            return false;

        server.Url = url;
        if (string.IsNullOrWhiteSpace(server.Id))
            server.Id = Guid.NewGuid().ToString("N");
        if (string.IsNullOrWhiteSpace(server.Name))
            server.Name = UrlRouting.GetDisplayHost(url);
        return true;
    }
}
