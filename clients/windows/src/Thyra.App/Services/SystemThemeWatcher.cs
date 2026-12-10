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

    private static bool IsDarkColor(Color value) => (5 * value.G + 2 * value.R + value.B) < 1024;

    private void OnColorValuesChanged(UISettings sender, object args) => Changed?.Invoke(this, EventArgs.Empty);

    public void Dispose() => _settings.ColorValuesChanged -= OnColorValuesChanged;
}
