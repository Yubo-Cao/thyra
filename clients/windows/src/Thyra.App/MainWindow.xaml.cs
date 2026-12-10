using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Thyra.App.Controls;
using Thyra.Core.Models;
using Thyra.Core.Services;
using Windows.Graphics;
using Windows.System;
using Windows.UI.Core;

namespace Thyra.App;

public sealed partial class MainWindow : Window
{
    private readonly App _app;
    private readonly Dictionary<TabViewItem, ThyraTabSession> _sessions = [];
    private readonly IntPtr _hwnd;
    private RectInt32 _restoreBounds;
    private string? _switcherServerId;
    private BackdropPreference? _backdrop;
    private bool _initializing = true;
    private bool _forceClose;
    private bool _hidden;
    private bool _active;
    private bool _closed;
    private bool _settingsOpen;

    internal AppSettings Settings => _app.Settings;
    internal App Host => _app;
    internal bool IsActive => _active;
    internal bool CanUseWebContent => _active && !_settingsOpen;
    internal CoreWebView2Profile? WebViewProfile =>
        _sessions.Values.Select(tab => tab.WebViewProfile).FirstOrDefault(profile => profile is not null);
    internal ThyraTabSession? CurrentTab => Tabs.SelectedItem is TabViewItem item &&
        _sessions.TryGetValue(item, out var tab) ? tab : null;

    internal MainWindow(App app)
    {
        _app = app;
        InitializeComponent();

        Title = "Thyra";
        _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "Thyra.ico"));
        if (AppWindowTitleBar.IsCustomizationSupported())
        {
            ExtendsContentIntoTitleBar = true;
            CustomDragRegion.Loaded += (_, _) => SetTitleBar(CustomDragRegion);
            AppWindow.TitleBar.PreferredHeightOption = TitleBarHeightOption.Standard;
        }

        SettingsPanel.Attach(this);
        Shell.Loaded += (_, _) => UpdateLayoutMetrics();
        Shell.SizeChanged += (_, _) => UpdateLayoutMetrics();
        Shell.ActualThemeChanged += (_, _) => UpdateCaptionColors();
        AppWindow.Changed += WindowChanged;
        AppWindow.Closing += WindowClosing;
        Activated += WindowActivated;
        Closed += WindowClosed;
        ApplySettings();
    }

    internal void InitializeTabs(string? url, bool restore)
    {
        ApplyPlacement(restore ? Settings.Window : null);
        if (restore && Settings.RestoreTabsOnStartup)
        {
            foreach (var tab in Settings.OpenTabs)
                OpenTab(tab.Url, tab.ServerId, tab.Title, tab.IsPinned, select: false);
            if (Tabs.TabItems.Count > 0)
                Tabs.SelectedIndex = Math.Clamp(Settings.ActiveTabIndex, 0, Tabs.TabItems.Count - 1);
        }
        if (url is not null)
            OpenTab(url);
        if (_sessions.Count == 0)
        {
            var server = DefaultServer();
            OpenTab(server?.Url, server?.Id);
        }
        _initializing = false;
        RefreshServers();
    }

    internal ThyraTabSession OpenTab(string? url = null, string? serverId = null,
        string? title = null, bool pinned = false, bool select = true)
    {
        var session = new ThyraTabSession(this, url, serverId, title, pinned);
        _sessions.Add(session.Item, session);
        Tabs.TabItems.Add(session.Item);
        if (select)
            Tabs.SelectedItem = session.Item;
        SessionChanged();
        return session;
    }

    private ServerProfile? DefaultServer() =>
        Settings.Servers.FirstOrDefault(server => server.IsDefault)
        ?? (Settings.Servers.Count > 0 ? Settings.GetDefaultServer() : null);

    internal void SessionChanged()
    {
        if (_initializing || _closed)
            return;
        if (CurrentTab?.ServerId is { } id && Settings.Servers.Any(server => server.Id == id))
            Settings.ActiveServerId = id;
        if (CurrentTab?.ServerId != _switcherServerId || ServerSwitcher.Flyout is null)
            UpdateServerSwitcher();
        _app.QueueSave();
    }

    private void CloseTab(TabViewItem item)
    {
        if (!item.IsClosable || !_sessions.Remove(item, out var tab))
            return;
        Tabs.TabItems.Remove(item);
        tab.Dispose();
        if (_sessions.Count == 0)
            OpenTab();
        SessionChanged();
    }

    internal void RefreshServers()
    {
        UpdateServerSwitcher();
        foreach (var tab in _sessions.Values)
            tab.RefreshServers();
        if (_settingsOpen)
            SettingsPanel.RefreshServers();
    }

    private void UpdateServerSwitcher()
    {
        _switcherServerId = CurrentTab?.ServerId;
        var selected = Settings.Servers.FirstOrDefault(server => server.Id == _switcherServerId);
        ServerSwitcher.Content = selected?.Name ?? "Servers";
        var menu = new MenuFlyout();
        foreach (var server in Settings.Servers)
        {
            var item = new MenuFlyoutItem { Text = server.Name };
            if (server.Id == selected?.Id)
                item.Icon = new FontIcon { Glyph = "\uE73E" };
            item.Click += (_, _) =>
            {
                if (CurrentTab is { } tab)
                    tab.Connect(server.Url, server.Id);
                else
                    OpenTab(server.Url, server.Id);
            };
            menu.Items.Add(item);
        }
        if (menu.Items.Count > 0)
            menu.Items.Add(new MenuFlyoutSeparator());

        var manage = new MenuFlyoutItem { Text = "Manage Servers..." };
        manage.Click += (_, _) => ShowSettings();
        menu.Items.Add(manage);
        var newWindow = new MenuFlyoutItem { Text = "New Window" };
        newWindow.Click += (_, _) => _app.CreateWindow();
        menu.Items.Add(newWindow);
        ServerSwitcher.Flyout = menu;
    }

    internal void ApplySettings()
    {
        Shell.RequestedTheme = _app.ThemeWatcher.GetRequestedTheme(Settings.Theme);
        SolidBackground.Visibility = Settings.Backdrop == BackdropPreference.None ? Visibility.Visible : Visibility.Collapsed;
        if (_backdrop != Settings.Backdrop)
        {
            SystemBackdrop = Settings.Backdrop switch
            {
                BackdropPreference.MicaAlt => new MicaBackdrop { Kind = MicaKind.BaseAlt },
                BackdropPreference.Mica => new MicaBackdrop { Kind = MicaKind.Base },
                BackdropPreference.Acrylic => new DesktopAcrylicBackdrop(),
                _ => null,
            };
            _backdrop = Settings.Backdrop;
        }

        TitleBarFooter.Height = Settings.CompactTitleBar ? 34 : 40;
        SettingsLayer.Margin = new Thickness(0, TitleBarFooter.Height, 0, 0);
        CaptureButton.IsChecked = Settings.FullKeyboardCapture;
        ToolTipService.SetToolTip(CaptureButton, Settings.FullKeyboardCapture
            ? "Full keyboard capture is active" : "Full keyboard capture is paused");
        PinButton.IsChecked = Settings.AlwaysOnTop;
        if (AppWindow.Presenter is OverlappedPresenter presenter)
            presenter.IsAlwaysOnTop = Settings.AlwaysOnTop;

        UpdateCaptionColors();
        foreach (var tab in _sessions.Values)
        {
            tab.ApplyKeyboardCapture();
            _ = tab.ApplyThemeAsync(_app.ThemeWatcher.GetTokens(Settings, tab.ServerAccent));
        }
        if (_settingsOpen)
            SettingsPanel.SyncControls();
    }

    private void UpdateCaptionColors()
    {
        if (!AppWindowTitleBar.IsCustomizationSupported())
            return;
        bool dark = Settings.Theme == AppThemePreference.Dark ||
            (Settings.Theme == AppThemePreference.System && _app.ThemeWatcher.IsDark);
        var titleBar = AppWindow.TitleBar;
        if (new Windows.UI.ViewManagement.AccessibilitySettings().HighContrast)
        {
            titleBar.ButtonBackgroundColor = null;
            titleBar.ButtonInactiveBackgroundColor = null;
            titleBar.ButtonForegroundColor = null;
            titleBar.ButtonInactiveForegroundColor = null;
            titleBar.ButtonHoverBackgroundColor = null;
            titleBar.ButtonHoverForegroundColor = null;
            titleBar.ButtonPressedBackgroundColor = null;
            titleBar.ButtonPressedForegroundColor = null;
            return;
        }
        var foreground = dark ? Colors.White : Colors.Black;
        titleBar.ButtonBackgroundColor = Colors.Transparent;
        titleBar.ButtonInactiveBackgroundColor = Colors.Transparent;
        titleBar.ButtonForegroundColor = foreground;
        titleBar.ButtonHoverForegroundColor = foreground;
        titleBar.ButtonPressedForegroundColor = foreground;
        titleBar.ButtonInactiveForegroundColor = dark ? Colors.LightGray : Colors.DimGray;
        titleBar.ButtonHoverBackgroundColor = Windows.UI.Color.FromArgb(24, foreground.R, foreground.G, foreground.B);
        titleBar.ButtonPressedBackgroundColor = Windows.UI.Color.FromArgb(36, foreground.R, foreground.G, foreground.B);
    }

    private void UpdateLayoutMetrics()
    {
        double scale = Shell.XamlRoot?.RasterizationScale ?? 1;
        double inset = AppWindowTitleBar.IsCustomizationSupported() &&
            AppWindow.Presenter.Kind != AppWindowPresenterKind.FullScreen ? AppWindow.TitleBar.RightInset / scale : 0;
        CaptionInset.Width = new GridLength(inset);
        if (SettingsPanel.Parent is Border border)
            border.Width = Math.Min(720, Shell.ActualWidth);
    }

    internal void ShowSettings()
    {
        if (_settingsOpen)
            return;
        _settingsOpen = true;
        Tabs.IsHitTestVisible = false;
        SettingsLayer.Visibility = Visibility.Visible;
        SettingsPanel.Open();
    }

    internal void HideSettings(bool restoreTabFocus = true)
    {
        if (!_settingsOpen)
            return;
        _settingsOpen = false;
        SettingsPanel.Dismiss();
        SettingsLayer.Visibility = Visibility.Collapsed;
        Tabs.IsHitTestVisible = true;
        if (restoreTabFocus)
            DispatcherQueue.TryEnqueue(() => CurrentTab?.FocusContent());
        else
            SettingsButton.Focus(FocusState.Programmatic);
    }

    internal void ReportStatus(string message, InfoBarSeverity severity = InfoBarSeverity.Informational)
    {
        ShellStatus.Message = message;
        ShellStatus.Severity = severity;
        ShellStatus.IsOpen = true;
    }

    internal void BringToFront()
    {
        _hidden = false;
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter)
            presenter.Restore();
        if (!AppWindow.IsVisible)
            AppWindow.Show();
        Activate();
        SetForegroundWindow(_hwnd);
    }

    private void WindowActivated(object sender, Microsoft.UI.Xaml.WindowActivatedEventArgs args)
    {
        bool wasActive = _active;
        _active = args.WindowActivationState != WindowActivationState.Deactivated;
        if (_active)
        {
            _app.MarkActive(this);
            if (!wasActive && !_hidden)
                _ = CurrentTab?.DispatchResumeAsync();
        }
    }

    private void WindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (_forceClose || !Settings.MinimizeToTray || !_app.Tray.EnsureIcon())
            return;
        args.Cancel = true;
        _hidden = true;
        _active = false;
        AppWindow.Hide();
        _app.QueueSave();
    }

    private void WindowClosed(object sender, WindowEventArgs args)
    {
        _closed = true;
        SettingsPanel.Dismiss();
        _app.WindowClosed(this);
        foreach (var tab in _sessions.Values)
            tab.Dispose();
        _sessions.Clear();
    }

    internal void CloseForExit()
    {
        _forceClose = true;
        Close();
    }

    private void ApplyPlacement(WindowPlacementState? placement)
    {
        var area = DisplayArea.Primary;
        if (placement is { HasSavedPosition: true })
        {
            var desired = new RectInt32(placement.X, placement.Y, placement.Width, placement.Height);
            area = DisplayArea.GetFromRect(desired, DisplayAreaFallback.Nearest) ?? area;
        }

        var work = area.WorkArea;
        int width = Math.Clamp(placement is { Width: > 0 } ? placement.Width : 1200, Math.Min(640, work.Width), work.Width);
        int height = Math.Clamp(placement is { Height: > 0 } ? placement.Height : 800, Math.Min(480, work.Height), work.Height);
        int x = placement is { HasSavedPosition: true }
            ? Math.Clamp(placement.X, work.X, work.X + work.Width - width) : work.X + (work.Width - width) / 2;
        int y = placement is { HasSavedPosition: true }
            ? Math.Clamp(placement.Y, work.Y, work.Y + work.Height - height) : work.Y + (work.Height - height) / 2;
        _restoreBounds = new RectInt32(x, y, width, height);
        AppWindow.MoveAndResize(_restoreBounds);
        if (placement is { IsMaximized: true } && AppWindow.Presenter is OverlappedPresenter presenter)
            presenter.Maximize();
    }

    private bool _wasMaximized;

    private void WindowChanged(AppWindow sender, AppWindowChangedEventArgs args)
    {
        if (args.DidSizeChange || args.DidPresenterChange)
            UpdateLayoutMetrics();
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            if (presenter.State == OverlappedPresenterState.Maximized)
                _wasMaximized = true;
            if (presenter.State == OverlappedPresenterState.Restored && (args.DidSizeChange || args.DidPositionChange))
            {
                _wasMaximized = false;
                _restoreBounds = new RectInt32(sender.Position.X, sender.Position.Y, sender.Size.Width, sender.Size.Height);
            }
        }
        if (!_initializing && (args.DidSizeChange || args.DidPositionChange || args.DidPresenterChange))
            _app.QueueSave();
    }

    internal void SaveSession()
    {
        Settings.OpenTabs = Tabs.TabItems.OfType<TabViewItem>()
            .Where(_sessions.ContainsKey).Select(item => _sessions[item].GetState()).ToList();
        Settings.ActiveTabIndex = Math.Max(0, Tabs.SelectedIndex);
        Settings.Window = new WindowPlacementState
        {
            X = _restoreBounds.X,
            Y = _restoreBounds.Y,
            Width = _restoreBounds.Width,
            Height = _restoreBounds.Height,
            IsMaximized = _wasMaximized,
            HasSavedPosition = true,
        };
    }

    internal void ReloadTabs()
    {
        foreach (var tab in _sessions.Values)
            tab.Reload();
    }

    private void ToggleFullscreen()
    {
        AppWindow.SetPresenter(AppWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen
            ? AppWindowPresenterKind.Overlapped : AppWindowPresenterKind.FullScreen);
        ApplySettings();
    }

    private void OnPreviewKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key == VirtualKey.Escape && _settingsOpen)
        {
            HideSettings();
            args.Handled = true;
            return;
        }

        static bool Down(VirtualKey key) =>
            (InputKeyboardSource.GetKeyStateForCurrentThread(key) & CoreVirtualKeyStates.Down) != 0;

        var gesture = new KeyGesture((int)args.Key, Down(VirtualKey.Control), Down(VirtualKey.Shift), Down(VirtualKey.Menu));
        var action = KeyboardCapturePolicy.Decide(gesture, Settings.FullKeyboardCapture);
        if (action == ShortcutAction.PassToWeb)
            return;
        args.Handled = true;
        if (args.KeyStatus.WasKeyDown && action is not (ShortcutAction.NativeNextTab or ShortcutAction.NativePrevTab))
            return;

        switch (action)
        {
            case ShortcutAction.NativeNewTab: HideSettings(false); OpenTab(); break;
            case ShortcutAction.NativeCloseTab: if (CurrentTab is { } tab) CloseTab(tab.Item); break;
            case ShortcutAction.NativeNextTab: ChangeTab(1); break;
            case ShortcutAction.NativePrevTab: ChangeTab(-1); break;
            case ShortcutAction.NativeReload: CurrentTab?.Reload(); break;
            case ShortcutAction.NativeOpenSettings: if (_settingsOpen) HideSettings(); else ShowSettings(); break;
            case ShortcutAction.NativeToggleFullscreen: ToggleFullscreen(); break;
            case ShortcutAction.NativeToggleDevTools: CurrentTab?.OpenDevTools(); break;
            case ShortcutAction.NativeFocusAddress: HideSettings(false); CurrentTab?.FocusAddress(); break;
            case ShortcutAction.NativeQuit: _app.ExitApplication(); break;
        }
    }

    private void ChangeTab(int offset)
    {
        int count = Tabs.TabItems.Count;
        if (count > 0)
            Tabs.SelectedIndex = (Tabs.SelectedIndex + offset + count) % count;
    }

    internal static bool TryOpenExternal(string? url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("https" or "http") || !string.IsNullOrEmpty(uri.UserInfo))
            return false;
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
            return true;
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            return false;
        }
    }

    private void AddTabClicked(TabView sender, object args) => OpenTab();
    private void TabCloseRequested(TabView sender, TabViewTabCloseRequestedEventArgs args) => CloseTab(args.Tab);
    private void TabSelectionChanged(object sender, SelectionChangedEventArgs args)
    {
        SessionChanged();
        if (!_settingsOpen)
            DispatcherQueue.TryEnqueue(() =>
            {
                if (!_closed && !_settingsOpen && CurrentTab is { } tab)
                {
                    tab.FocusContent();
                    _ = tab.DispatchResumeAsync();
                }
            });
    }
    private void TabDragCompleted(TabView sender, TabViewTabDragCompletedEventArgs args) => SessionChanged();
    private void CaptureClicked(object sender, RoutedEventArgs args)
    {
        Settings.FullKeyboardCapture = CaptureButton.IsChecked == true;
        _app.SettingsChanged();
    }
    private void PinClicked(object sender, RoutedEventArgs args)
    {
        Settings.AlwaysOnTop = PinButton.IsChecked == true;
        _app.SettingsChanged();
    }
    private void ReloadClicked(object sender, RoutedEventArgs args) => CurrentTab?.Reload();
    private void FullscreenClicked(object sender, RoutedEventArgs args) => ToggleFullscreen();
    private void SettingsClicked(object sender, RoutedEventArgs args) => ShowSettings();

    [DllImport("user32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr window);
}
