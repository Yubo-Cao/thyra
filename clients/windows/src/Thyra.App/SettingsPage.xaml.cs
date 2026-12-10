using System.Diagnostics;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Animation;
using Microsoft.Web.WebView2.Core;
using Thyra.App.Dialogs;
using Thyra.App.Services;
using Thyra.Core.Models;
using Thyra.Core.Services;

namespace Thyra.App;

public sealed partial class SettingsPage : UserControl
{
    private MainWindow _window = null!;
    private readonly List<Action> _sync = [];
    private CancellationTokenSource? _serverProbes;
    private bool _syncing;
    private bool _active;
    private bool _editOpen;
    private Storyboard? _openingAnimation;
    private AppSettings Settings => _window.Settings;

    public SettingsPage() => InitializeComponent();

    internal void Attach(MainWindow window)
    {
        _window = window;

        AddChoice(AppearanceCards, "\uE790", "App theme", "Choose light, dark, or follow Windows.",
            ["Follow Windows", "Light", "Dark"], () => (int)Settings.Theme,
            value => Settings.Theme = (AppThemePreference)value);
        AddChoice(AppearanceCards, "\uE91B", "Window material", "Choose the backdrop for the window frame.",
            ["Mica Alt", "Mica", "Acrylic", "Solid"], () => (int)Settings.Backdrop,
            value => Settings.Backdrop = (BackdropPreference)value);
        AddToggle(AppearanceCards, "\uE7EF", "Fluent web styling", "Use Fluent fonts, controls, and scrollbars in Thyra.",
            () => Settings.EnableFluentWebTheme, value => Settings.EnableFluentWebTheme = value);
        AddToggle(AppearanceCards, "\uE790", "Sync Windows accent color", "Use the current Windows accent in Thyra.",
            () => Settings.SyncWindowsAccentColor, value => Settings.SyncWindowsAccentColor = value);
        AddToggle(AppearanceCards, "\uE91B", "Compact title bar", "Reduce the height of the window toolbar.",
            () => Settings.CompactTitleBar, value => Settings.CompactTitleBar = value);
        AddToggle(AppearanceCards, "\uE718", "Always on top", "Keep Thyra above other windows.",
            () => Settings.AlwaysOnTop, value => Settings.AlwaysOnTop = value);

        AddToggle(DesktopCards, "\uE765", "Full keyboard capture", "Send shortcuts like Ctrl+W and Ctrl+Tab to the terminal.",
            () => Settings.FullKeyboardCapture, value => Settings.FullKeyboardCapture = value);
        AddToggle(DesktopCards, "\uEA8F", "Native notifications", "Show Thyra notifications in Windows.",
            () => Settings.EnableNativeNotifications, value => Settings.EnableNativeNotifications = value);
        AddToggle(DesktopCards, "\uE921", "Minimize to tray on close", "Keep sessions running in the notification area.",
            () => Settings.MinimizeToTray, value => Settings.MinimizeToTray = value);
        AddToggle(DesktopCards, "\uE7C4", "Restore open tabs", "Reopen tabs and restore their order when Thyra starts.",
            () => Settings.RestoreTabsOnStartup, value => Settings.RestoreTabsOnStartup = value);
        AddToggle(DesktopCards, "\uE8A7", "Launch at Windows sign-in", "Start Thyra after signing in to Windows.",
            () => Settings.LaunchAtLogon, value =>
            {
                StartupRegistryService.SetEnabled(value);
                Settings.LaunchAtLogon = value;
            });

        AddAction("\uE943", "Developer tools", "Inspect the current web tab (F12).", "Open",
            () => { _window.CurrentTab?.OpenDevTools(); return Task.CompletedTask; });
        AddAction("\uE72C", "Reload tabs", "Reconnect all tabs across open Thyra windows.", "Reload all",
            () => { _window.Host.ReloadAllTabs(); return Task.CompletedTask; });
        AddAction("\uE74D", "WebView2 cache", "Clear cached web resources while keeping sign-in data.", "Clear cache",
            ClearCacheAsync);
        AddAction("\uE8B7", "Application data", @"Open %LOCALAPPDATA%\ThyraWindows.", "Open folder",
            () =>
            {
                Directory.CreateDirectory(SettingsStore.DefaultAppDataDir);
                Process.Start(new ProcessStartInfo(SettingsStore.DefaultAppDataDir) { UseShellExecute = true });
                return Task.CompletedTask;
            });
        DiagnosticCards.Children.Add(MakeCard("\uE946", $"Thyra {App.Version}", RuntimeDescription(), null));
        SyncControls();
    }

    internal void Open()
    {
        _active = true;
        SettingsScroll.ChangeView(null, 0, null, disableAnimation: true);
        SyncControls();
        RefreshServers();
        if (new Windows.UI.ViewManagement.UISettings().AnimationsEnabled)
        {
            var slide = new DoubleAnimation
            {
                From = 40,
                To = 0,
                Duration = new Duration(TimeSpan.FromMilliseconds(180)),
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
            };
            Storyboard.SetTarget(slide, SlideOffset);
            Storyboard.SetTargetProperty(slide, "X");
            _openingAnimation = new Storyboard();
            _openingAnimation.Children.Add(slide);
            _openingAnimation.Begin();
        }
        DispatcherQueue.TryEnqueue(() =>
        {
            if (_active)
                BackButton.Focus(FocusState.Programmatic);
        });
    }

    internal void Dismiss()
    {
        _active = false;
        _openingAnimation?.Stop();
        _openingAnimation = null;
        CancelProbes();
    }

    internal void SyncControls()
    {
        _syncing = true;
        try
        {
            foreach (var sync in _sync)
                sync();
        }
        finally
        {
            _syncing = false;
        }
    }

    internal void RefreshServers()
    {
        CancelProbes();
        _serverProbes = new CancellationTokenSource();
        var cancellation = _serverProbes.Token;
        ServerCards.Children.Clear();

        foreach (var server in Settings.Servers)
        {
            var status = new TextBlock { Text = server.IsDefault ? "Default server" : "" };
            status.TextWrapping = TextWrapping.Wrap;
            AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
            var test = new Button { Content = "Test" };
            AutomationProperties.SetName(test, $"Test {server.Name}");
            test.Click += async (_, _) => await TestServerAsync(server, test, status, cancellation);

            var actions = new DropDownButton { Content = "Actions" };
            AutomationProperties.SetName(actions, $"Manage {server.Name}");
            var menu = new MenuFlyout();
            AddMenuItem(menu, "Open in new tab", () =>
            {
                _window.HideSettings(restoreTabFocus: false);
                _window.OpenTab(server.Url, server.Id);
            });
            if (!server.IsDefault)
                AddMenuItem(menu, "Set default", () =>
                {
                    foreach (var profile in Settings.Servers)
                        profile.IsDefault = profile.Id == server.Id;
                    _window.Host.ServerProfilesChanged();
                });
            var edit = new MenuFlyoutItem { Text = "Edit" };
            edit.Click += async (_, _) => await EditServerAsync(server);
            menu.Items.Add(edit);
            var remove = new MenuFlyoutItem { Text = "Remove", IsEnabled = Settings.Servers.Count > 1 };
            remove.Click += (_, _) => RemoveServer(server);
            menu.Items.Add(remove);
            actions.Flyout = menu;

            var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
            buttons.Children.Add(test);
            buttons.Children.Add(actions);

            var row = MakeCard("\uE968", server.Name, server.Url, buttons);
            var grid = (Grid)row.Child;
            Grid.SetColumn(status, 1);
            Grid.SetRow(status, 1);
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.Children.Add(status);
            ServerCards.Children.Add(row);
        }
    }

    private void CancelProbes()
    {
        _serverProbes?.Cancel();
        _serverProbes?.Dispose();
        _serverProbes = null;
    }

    private static async Task TestServerAsync(ServerProfile server, Button button, TextBlock status, CancellationToken cancellation)
    {
        button.IsEnabled = false;
        status.Text = "Checking connection...";
        try
        {
            var result = await ServerHealthProbe.ProbeAsync(server.Url, cancellation);
            if (!cancellation.IsCancellationRequested)
            {
                string summary = result.Reachable ? $"Server reached in {result.LatencyMs} ms" : result.Summary;
                status.Text = server.IsDefault ? $"Default server | {summary}" : summary;
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            if (!cancellation.IsCancellationRequested)
                status.Text = "Could not test this server.";
        }
        finally
        {
            if (!cancellation.IsCancellationRequested)
                button.IsEnabled = true;
        }
    }

    private async void AddServerClicked(object sender, RoutedEventArgs args) => await EditServerAsync(null);

    private async Task EditServerAsync(ServerProfile? profile)
    {
        if (_editOpen)
            return;
        _editOpen = true;
        try
        {
            var dialog = new ServerEditorDialog(profile, Settings.Servers.Count == 0 ||
                (profile?.IsDefault == true && Settings.Servers.Count == 1)) { XamlRoot = XamlRoot };
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || dialog.Result is not { } result)
                return;

            var index = profile is null ? -1 : Settings.Servers.FindIndex(server => server.Id == profile.Id);
            if (profile is not null && index < 0)
                return;
            if (index < 0)
                Settings.Servers.Add(result);
            else
                Settings.Servers[index] = result;
            if (result.IsDefault)
            {
                foreach (var server in Settings.Servers)
                    server.IsDefault = server.Id == result.Id;
            }
            else if (!Settings.Servers.Any(server => server.IsDefault))
            {
                (Settings.Servers.FirstOrDefault(server => server.Id != result.Id) ?? result).IsDefault = true;
            }
            _window.Host.ServerProfilesChanged();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            _window.ReportStatus("Could not edit the server.", InfoBarSeverity.Warning);
        }
        finally
        {
            _editOpen = false;
        }
    }

    private void RemoveServer(ServerProfile profile)
    {
        if (Settings.Servers.Count < 2)
            return;

        Settings.Servers.RemoveAll(server => server.Id == profile.Id);
        if (!Settings.Servers.Any(server => server.IsDefault))
            Settings.Servers[0].IsDefault = true;
        if (Settings.ActiveServerId == profile.Id)
            Settings.ActiveServerId = Settings.Servers.First(server => server.IsDefault).Id;
        _window.Host.ServerProfilesChanged();
    }

    private void AddToggle(Panel section, string glyph, string title, string details, Func<bool> get, Action<bool> set)
    {
        var toggle = new ToggleSwitch { OnContent = null, OffContent = null, MinWidth = 0 };
        AutomationProperties.SetName(toggle, title);
        _sync.Add(() => toggle.IsOn = get());
        toggle.Toggled += (_, _) =>
        {
            if (!_syncing)
                ChangeSetting(() => set(toggle.IsOn));
        };
        section.Children.Add(MakeCard(glyph, title, details, toggle));
    }

    private void AddChoice(Panel section, string glyph, string title, string details,
        string[] choices, Func<int> get, Action<int> set)
    {
        var combo = new ComboBox { ItemsSource = choices, MinWidth = 125 };
        AutomationProperties.SetName(combo, title);
        _sync.Add(() => combo.SelectedIndex = get());
        combo.SelectionChanged += (_, _) =>
        {
            if (!_syncing && combo.SelectedIndex >= 0)
                ChangeSetting(() => set(combo.SelectedIndex));
        };
        section.Children.Add(MakeCard(glyph, title, details, combo));
    }

    private void ChangeSetting(Action change)
    {
        try
        {
            change();
            _window.Host.SettingsChanged();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            SyncControls();
            _window.ReportStatus("Could not apply this setting.", InfoBarSeverity.Warning);
        }
    }

    private void AddAction(string glyph, string title, string details, string label, Func<Task> execute)
    {
        var button = new Button { Content = label };
        AutomationProperties.SetName(button, title);
        button.Click += async (_, _) =>
        {
            button.IsEnabled = false;
            try
            {
                await execute();
            }
            catch (Exception exception)
            {
                Debug.WriteLine(exception);
                _window.ReportStatus($"Could not complete {title.ToLowerInvariant()}.", InfoBarSeverity.Warning);
            }
            finally
            {
                button.IsEnabled = true;
            }
        };
        DiagnosticCards.Children.Add(MakeCard(glyph, title, details, button));
    }

    private async Task ClearCacheAsync()
    {
        if (await _window.Host.ClearWebViewCacheAsync())
            _window.ReportStatus("WebView2 cache cleared.", InfoBarSeverity.Success);
        else
            _window.ReportStatus("Connect to a server before clearing the WebView2 cache.");
    }

    private static Border MakeCard(string glyph, string title, string details, FrameworkElement? control)
    {
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(new FontIcon { Glyph = glyph, FontSize = 18, VerticalAlignment = VerticalAlignment.Center });
        var copy = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
        copy.Children.Add(new TextBlock { Text = title, FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        copy.Children.Add(new TextBlock
        {
            Text = details,
            Style = (Style)Application.Current.Resources["SecondaryTextStyle"],
        });
        Grid.SetColumn(copy, 1);
        grid.Children.Add(copy);
        if (control is not null)
        {
            Grid.SetColumn(control, 2);
            grid.Children.Add(control);
        }

        return new Border
        {
            Style = (Style)Application.Current.Resources["SettingsCardBorderStyle"],
            Child = grid,
        };
    }

    private static void AddMenuItem(MenuFlyout menu, string text, Action action)
    {
        var item = new MenuFlyoutItem { Text = text };
        item.Click += (_, _) => action();
        menu.Items.Add(item);
    }

    private static string RuntimeDescription()
    {
        try
        {
            return $"WebView2 Runtime {CoreWebView2Environment.GetAvailableBrowserVersionString()}";
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            return "WebView2 Runtime unavailable";
        }
    }

    private void BackClicked(object sender, RoutedEventArgs args) => _window.HideSettings();
}
