using Microsoft.UI.Xaml;
using Thyra.Core.Models;
using Windows.UI;
using Windows.UI.ViewManagement;

namespace Thyra.App.Services;

internal sealed class SystemThemeWatcher : IDisposable
{
    private readonly UISettings _settings = new();

    public event EventHandler? Changed;

    public SystemThemeWatcher() => _settings.ColorValuesChanged += OnColorValuesChanged;

    public bool IsDark => IsDarkColor(_settings.GetColorValue(UIColorType.Background));

    public ElementTheme GetRequestedTheme(AppThemePreference preference) => preference switch
    {
        AppThemePreference.Light => ElementTheme.Light,
        AppThemePreference.Dark => ElementTheme.Dark,
        _ => ElementTheme.Default,
    };

    public WinUiThemeTokens GetTokens(AppSettings settings, string? serverAccent = null)
    {
        bool isDark = settings.Theme switch
        {
            AppThemePreference.Dark => true,
            AppThemePreference.Light => false,
            _ => IsDark,
        };

        var accent = _settings.GetColorValue(UIColorType.Accent);
        var light = _settings.GetColorValue(UIColorType.AccentLight2);
        var dark = _settings.GetColorValue(UIColorType.AccentDark1);

        if (!settings.SyncWindowsAccentColor)
        {
            accent = ParseAccent(serverAccent);
            light = Blend(accent, Microsoft.UI.Colors.White, 0.35);
            dark = Blend(accent, Microsoft.UI.Colors.Black, 0.25);
        }

        return new WinUiThemeTokens(isDark, Hex(accent), Hex(light), Hex(dark),
            settings.EnableFluentWebTheme, settings.SyncWindowsAccentColor, settings.Backdrop.ToString());
    }

    private static Color ParseAccent(string? value)
    {
        if (value is { Length: 7 } && value[0] == '#' &&
            uint.TryParse(value.AsSpan(1), System.Globalization.NumberStyles.AllowHexSpecifier,
                System.Globalization.CultureInfo.InvariantCulture, out uint rgb))
            return Color.FromArgb(255, (byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb);

        return Color.FromArgb(255, 0, 120, 212);
    }

    private static Color Blend(Color color, Color target, double amount) => Color.FromArgb(255,
        (byte)(color.R + (target.R - color.R) * amount),
        (byte)(color.G + (target.G - color.G) * amount),
        (byte)(color.B + (target.B - color.B) * amount));

    private static bool IsDarkColor(Color value) => (5 * value.G + 2 * value.R + value.B) < 1024;

    private static string Hex(Color color) => $"#{color.R:X2}{color.G:X2}{color.B:X2}";

    private void OnColorValuesChanged(UISettings sender, object args) => Changed?.Invoke(this, EventArgs.Empty);

    public void Dispose() => _settings.ColorValuesChanged -= OnColorValuesChanged;
}
