using System.Diagnostics;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Animation;
using Thyra.App.Dialogs;
using Thyra.App.Services;
using Thyra.Core.Models;
using Thyra.Core.Services;
using Thyra.Core.Themes;

namespace Thyra.App;

public sealed partial class SettingsPage : UserControl
{
    private MainWindow _window = null!;
    private readonly List<Action> _sync = [];
    private CancellationTokenSource? _serverProbes;
    private bool _syncing;
    private bool _active;
    private Storyboard? _openingAnimation;
    private readonly DispatcherTimer _diagnosticsTimer = new() { Interval = TimeSpan.FromSeconds(1) };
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
        AddChoice(AppearanceCards, "\uE790", "Terminal color scheme", "Choose the palette used in the terminal.",
            ["Follow Windows (Auto)", .. TerminalThemePresets.All.Select(palette => palette.Name)],
            () => Array.FindIndex(TerminalThemePresets.All.ToArray(), palette => palette.Id == Settings.TerminalThemeId) + 1,
            value => Settings.TerminalThemeId = value == 0 ? "auto" : TerminalThemePresets.All[value - 1].Id);
        AddSlider(AppearanceCards, "\uE890", "Terminal background opacity", "Adjust how much window material shows through.",
            40, 100, 1, () => Settings.TerminalBackgroundOpacity * 100,
            value => Settings.TerminalBackgroundOpacity = value / 100, value => $"{value:0}%");

        AddChoice(TerminalCards, "\uE7F4", "Rendering engine", "Choose how the terminal draws text and graphics.",
            ["Auto (GPU + CPU fallback)", "GPU (Direct2D)", "CPU (Power Saver)"],
            () => (int)Settings.TerminalRenderMode, value => Settings.TerminalRenderMode = (TerminalRenderMode)value);
        var font = new ComboBox
        {
            IsEditable = true,
            MinWidth = 160,
            ItemsSource = new[] { "Cascadia Code", "Cascadia Mono", "JetBrains Mono", "Fira Code", "Consolas", "Sarasa Mono SC" },
        };
        AutomationProperties.SetName(font, "Terminal font family");
        _sync.Add(() =>
        {
            if (font.Text != Settings.TerminalFontFamily)
                font.Text = Settings.TerminalFontFamily;
        });
        font.SelectionChanged += (_, _) =>
        {
            if (!_syncing && font.SelectedItem is string family)
                ChangeSetting(() => Settings.TerminalFontFamily = family);
        };
        font.TextSubmitted += (_, args) =>
        {
            if (_syncing || string.IsNullOrWhiteSpace(args.Text))
                return;
            args.Handled = true;
            ChangeSetting(() => Settings.TerminalFontFamily = args.Text.Trim());
        };
        TerminalCards.Children.Add(MakeCard("\uE8D2", "Font family", "Choose a font or enter an installed family name.", font));
        AddSlider(TerminalCards, "\uE8E9", "Font size", "Set the terminal text size.",
            10, 24, 1, () => Settings.TerminalFontSize, value => Settings.TerminalFontSize = value, value => $"{value:0} px");
        AddSlider(TerminalCards, "\uE8E4", "Line height", "Set the spacing between lines.",
            1, 1.6, 0.05, () => Settings.TerminalLineHeight, value => Settings.TerminalLineHeight = value, value => $"{value:0.00}");
        AddToggle(TerminalCards, "\uE8A1", "Programming ligatures", "Use the font's combined glyphs for programming operators.",
            () => Settings.TerminalEnableLigatures, value => Settings.TerminalEnableLigatures = value);
        AddToggle(TerminalCards, "\uE790", "ClearType text rendering", "Use ClearType on opaque backgrounds and grayscale over Mica.",
            () => Settings.TerminalClearType, value => Settings.TerminalClearType = value);
        AddToggle(TerminalCards, "\uE8BD", "Show quick prompt bar", "Send text to the selected pane from below the terminal.",
            () => Settings.ShowQuickPromptBar, value => Settings.ShowQuickPromptBar = value);
        AddToggle(TerminalCards, "\uE7B3", "Open terminals in View mode", "Follow the current size until you take control. You can still type.",
            () => Settings.ViewTerminalsByDefault, value => Settings.ViewTerminalsByDefault = value);

        AddToggle(DesktopCards, "\uE718", "Always on top", "Keep Thyra above other windows.",
            () => Settings.AlwaysOnTop, value => Settings.AlwaysOnTop = value);
        AddToggle(DesktopCards, "\uEA8F", "Native notifications", "Show agent status notifications in Windows.",
            () => Settings.EnableNativeNotifications, value => Settings.EnableNativeNotifications = value);
        AddToggle(DesktopCards, "\uE921", "Minimize to tray on close", "Keep sessions running in the notification area.",
            () => Settings.MinimizeToTray, value => Settings.MinimizeToTray = value);
        AddToggle(DesktopCards, "\uE8A7", "Launch at Windows sign-in", "Start Thyra after signing in to Windows.",
            () => Settings.LaunchAtLogon, value =>
            {
                StartupRegistryService.SetEnabled(value);
                Settings.LaunchAtLogon = value;
            });

        AddAction("\uE72C", "Reconnect", "Reconnect to the current Thyra server.", "Reconnect",
            _window.ReconnectAsync);
        AddAction("\uE8B7", "Application data", @"Open %LOCALAPPDATA%\ThyraWindows.", "Open folder",
            () =>
            {
                Directory.CreateDirectory(SettingsStore.DefaultAppDataDir);
                Process.Start(new ProcessStartInfo(SettingsStore.DefaultAppDataDir) { UseShellExecute = true });
                return Task.CompletedTask;
            });
        DiagnosticCards.Children.Add(MakeCard("\uE946", $"Thyra {App.Version}", "Windows desktop client", null));
        _diagnosticsTimer.Tick += (_, _) => RefreshDiagnostics();
        SyncControls();
    }

    internal void Open()
    {
        _active = true;
        RefreshDiagnostics();
        _diagnosticsTimer.Start();
        StopOpeningAnimation();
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
                FillBehavior = FillBehavior.Stop,
            };
            Storyboard.SetTarget(slide, SlideOffset);
            Storyboard.SetTargetProperty(slide, "X");
            _openingAnimation = new Storyboard();
            _openingAnimation.Children.Add(slide);
            _openingAnimation.Completed += OpeningAnimationCompleted;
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
        _diagnosticsTimer.Stop();
        StopOpeningAnimation();
        CancelProbes();
    }

    private void OpeningAnimationCompleted(object? sender, object args) => StopOpeningAnimation();

    private void StopOpeningAnimation()
    {
        if (_openingAnimation is { } animation)
        {
            animation.Completed -= OpeningAnimationCompleted;
            animation.Stop();
            _openingAnimation = null;
        }
        SlideOffset.X = 0;
    }

    internal void RefreshDiagnostics()
    {
        if (!_active)
            return;
        var summary = _window.TerminalDiagnostics;
        var memory = $"Working set: {Environment.WorkingSet / (1024 * 1024)} MB";
        var network = _window.NetworkDiagnostics;
        if (RendererDiagnostics.Text != summary)
            RendererDiagnostics.Text = summary;
        if (MemoryDiagnostics.Text != memory)
            MemoryDiagnostics.Text = memory;
        if (NetworkDiagnostics.Text != network)
            NetworkDiagnostics.Text = network;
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
            var connect = new MenuFlyoutItem { Text = "Connect now" };
            connect.Click += async (_, _) =>
            {
                _window.HideSettings(restoreTerminalFocus: false);
                await _window.ConnectProfileAsync(server);
            };
            menu.Items.Add(connect);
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

            ServerCards.Children.Add(MakeCard("\uE968", server.Name, server.Url, buttons, status));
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
        if (!_active)
            return;
        try
        {
            var dialog = new ServerEditorDialog(profile, Settings.Servers.Count == 0 ||
                (profile?.IsDefault == true && Settings.Servers.Count == 1));
            if (!await _window.ShowDialogAsync(dialog) || dialog.Result is not { } result)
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
        if (_window.IsUsingServer(profile.Id))
            _ = _window.ConnectProfileAsync(Settings.GetDefaultServer());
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

    private void AddSlider(Panel section, string glyph, string title, string details,
        double minimum, double maximum, double step, Func<double> get, Action<double> set, Func<double, string> format)
    {
        var slider = new Slider { Minimum = minimum, Maximum = maximum, StepFrequency = step, Width = 120 };
        var value = new TextBlock { VerticalAlignment = VerticalAlignment.Center, MinWidth = 46 };
        var controls = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        controls.Children.Add(slider);
        controls.Children.Add(value);
        AutomationProperties.SetName(slider, title);
        _sync.Add(() =>
        {
            slider.Value = get();
            value.Text = format(slider.Value);
        });
        slider.ValueChanged += (_, args) =>
        {
            value.Text = format(args.NewValue);
            if (!_syncing)
                ChangeSetting(() => set(args.NewValue));
        };
        section.Children.Add(MakeCard(glyph, title, details, controls));
    }

    private static Border MakeCard(string glyph, string title, string details, FrameworkElement? control, TextBlock? status = null)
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
        if (status is not null)
            copy.Children.Add(status);
        Grid.SetColumn(copy, 1);
        grid.Children.Add(copy);
        if (control is not null)
        {
            Grid.SetColumn(control, 2);
            grid.Children.Add(control);
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            grid.SizeChanged += (_, args) =>
            {
                bool stacked = args.NewSize.Width < 420;
                int row = stacked ? 1 : 0;
                if (Grid.GetRow(control) == row)
                    return;
                Grid.SetRow(control, row);
                Grid.SetColumn(control, stacked ? 1 : 2);
                grid.RowSpacing = stacked ? 8 : 0;
            };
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

    private void BackClicked(object sender, RoutedEventArgs args) => _window.HideSettings();
}
