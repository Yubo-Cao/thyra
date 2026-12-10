using System.Diagnostics;
using System.Reflection;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using Thyra.App.Services;
using Thyra.Core.Models;
using Thyra.Core.Services;

namespace Thyra.App;

public sealed partial class App : Application
{
    private readonly string[] _arguments;
    private readonly List<MainWindow> _windows = [];
    private readonly SettingsStore _store = new();
    private DispatcherQueueTimer? _saveTimer;
    private Task<CoreWebView2Environment>? _webViewEnvironment;
    private MainWindow? _lastActive;
    private bool _exiting;

    internal AppSettings Settings { get; }
    internal SystemThemeWatcher ThemeWatcher { get; } = new();
    internal TrayIconService Tray { get; private set; } = null!;
    internal ToastNotificationService Toasts { get; private set; } = null!;
    internal static string Version { get; } =
        typeof(App).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
            .Split('+')[0] ?? "1.0.0";

    internal App(string[] arguments)
    {
        _arguments = arguments;
        Settings = _store.Load();
        InitializeComponent();
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        var dispatcher = DispatcherQueue.GetForCurrentThread();
        _saveTimer = dispatcher.CreateTimer();
        _saveTimer.Interval = TimeSpan.FromMilliseconds(500);
        _saveTimer.IsRepeating = false;
        _saveTimer.Tick += (_, _) => SaveNow();

        ThemeWatcher.Changed += (_, _) => dispatcher.TryEnqueue(ApplySettings);
        Tray = new TrayIconService(dispatcher);
        Tray.OpenRequested += () => GetWindow().BringToFront();
        Tray.NewWindowRequested += () => CreateWindow();
        Tray.SettingsRequested += () =>
        {
            var window = GetWindow();
            window.BringToFront();
            window.ShowSettings();
        };
        Tray.ExitRequested += ExitApplication;

        Toasts = new ToastNotificationService(dispatcher, Tray, () => GetWindow().BringToFront());
        Toasts.Register();

        try
        {
            Settings.LaunchAtLogon = StartupRegistryService.IsEnabled();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }

        CreateWindow(Program.ReadUrl(_arguments), restore: true);
        Program.ReceiveActivations(dispatcher, activation =>
        {
            if (_exiting)
                return;
            var window = GetWindow();
            if (Program.ReadUrl(activation) is { } url)
                window.OpenTab(url);
            window.BringToFront();
        });
    }

    internal Task<CoreWebView2Environment> GetWebViewEnvironmentAsync()
    {
        if (_webViewEnvironment is null || _webViewEnvironment.IsFaulted || _webViewEnvironment.IsCanceled)
            _webViewEnvironment = CreateWebViewEnvironmentAsync();
        return _webViewEnvironment;
    }

    private static async Task<CoreWebView2Environment> CreateWebViewEnvironmentAsync()
    {
        Directory.CreateDirectory(SettingsStore.DefaultWebViewDataDir);
        return await CoreWebView2Environment.CreateWithOptionsAsync(
            "", SettingsStore.DefaultWebViewDataDir, new CoreWebView2EnvironmentOptions());
    }

    internal MainWindow CreateWindow(string? url = null, bool restore = false)
    {
        var window = new MainWindow(this);
        _windows.Add(window);
        _lastActive = window;
        window.InitializeTabs(url, restore);
        window.BringToFront();
        return window;
    }

    private MainWindow GetWindow() => _lastActive ?? CreateWindow();

    internal void MarkActive(MainWindow window) => _lastActive = window;

    internal void WindowClosed(MainWindow window)
    {
        if (!_exiting && _lastActive == window)
            SaveNow();
        _windows.Remove(window);
        if (_lastActive == window)
            _lastActive = _windows.LastOrDefault();

        if (_windows.Count == 0 && !_exiting)
            ExitApplication();
    }

    internal void SettingsChanged()
    {
        ApplySettings();
        QueueSave();
    }

    private void ApplySettings()
    {
        foreach (var window in _windows)
            window.ApplySettings();
    }

    internal void ServerProfilesChanged()
    {
        SettingsChanged();
        foreach (var window in _windows)
            window.RefreshServers();
    }

    internal void ReloadAllTabs()
    {
        foreach (var window in _windows)
            window.ReloadTabs();
    }

    internal async Task<bool> ClearWebViewCacheAsync()
    {
        var profile = _windows.Select(window => window.WebViewProfile).FirstOrDefault(profile => profile is not null);
        if (profile is null)
            return false;
        await profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache | CoreWebView2BrowsingDataKinds.CacheStorage);
        return true;
    }

    internal void QueueSave()
    {
        if (_exiting)
            return;
        _saveTimer?.Stop();
        _saveTimer?.Start();
    }

    private void SaveNow()
    {
        _saveTimer?.Stop();
        _lastActive?.SaveSession();
        try
        {
            _store.Save(Settings);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            _lastActive?.ReportStatus("Could not save settings.", InfoBarSeverity.Warning);
        }
    }

    internal void ExitApplication()
    {
        if (_exiting)
            return;
        _exiting = true;
        SaveNow();
        foreach (var window in _windows.ToArray())
            window.CloseForExit();
        Toasts.Dispose();
        Tray.Dispose();
        ThemeWatcher.Dispose();
        Exit();
    }
}
