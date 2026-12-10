using System.Diagnostics;
using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Input;
using Microsoft.Web.WebView2.Core;
using Thyra.App.Services;
using Thyra.Core.Models;
using Thyra.Core.Services;
using Windows.System;

namespace Thyra.App.Controls;

internal sealed class ThyraTabSession : IDisposable
{
    private readonly MainWindow _window;
    private readonly ThyraTabContent _view = new();
    private readonly TextBlock _header = new() { MaxWidth = 180, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly FontIcon _badge = new() { Glyph = "\uEA3B", Visibility = Visibility.Collapsed };
    private readonly SemaphoreSlim _scriptGate = new(1);
    private string? _targetUrl;
    private string? _currentUrl;
    private string? _documentStartId;
    private string? _registeredOrigin;
    private WinUiThemeTokens? _registeredTokens;
    private WebView2 _browser = new();
    private CoreWebView2? _core;
    private Task? _initialization;
    private CancellationTokenSource? _healthProbe;
    private int _connectionVersion;
    private ulong? _navigationId;
    private int _documentVersion;
    private bool _hasLoaded;
    private bool _disposed;
    private bool _addressOpen;
    private bool _loadedDocument;
    private bool _atTrustedDocument;
    private bool _pinned;

    public TabViewItem Item { get; }
    public string? ServerId { get; private set; }
    private ServerProfile? Profile => _window.Settings.Servers.FirstOrDefault(server => server.Id == ServerId);
    public string? ServerAccent => Profile?.AccentHex;
    internal CoreWebView2Profile? WebViewProfile => _core?.Profile;

    public ThyraTabSession(MainWindow window, string? url, string? serverId, string? title, bool pinned)
    {
        _window = window;
        _pinned = pinned;
        var headerPanel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        _badge.Style = (Style)Application.Current.Resources["TabActivityIconStyle"];
        ToolTipService.SetToolTip(_badge, "Tab activity");
        headerPanel.Children.Add(_header);
        headerPanel.Children.Add(_badge);
        Item = new TabViewItem { Header = headerPanel, Content = _view, IsClosable = !pinned };
        Item.IconSource = new FontIconSource { Glyph = pinned ? "\uE718" : "\uE756" };

        var menu = new MenuFlyout();
        var pin = new MenuFlyoutItem { Text = pinned ? "Unpin tab" : "Pin tab" };
        pin.Click += (_, _) =>
        {
            _pinned = !_pinned;
            Item.IsClosable = !_pinned;
            Item.IconSource = new FontIconSource { Glyph = _pinned ? "\uE718" : "\uE756" };
            pin.Text = _pinned ? "Unpin tab" : "Pin tab";
            _window.SessionChanged();
        };
        menu.Items.Add(pin);
        Item.ContextFlyout = menu;

        _view.BrowserSlot.Children.Add(_browser);
        _view.Loaded += ViewLoaded;
        _view.ConnectButton.Click += (_, _) => Connect(_view.Address.Text);
        _view.RetryButton.Click += (_, _) => Reload();
        _view.Address.KeyDown += AddressKeyDown;
        RefreshServers();
        ShowOverlay("Connect to Thyra", "Enter a server address or choose a saved server.", "Ready");
        if (!string.IsNullOrWhiteSpace(url))
            Connect(url, serverId);
        if (!string.IsNullOrWhiteSpace(title))
            SetTitle(title);
        else if (_targetUrl is null)
            SetTitle("New tab");
    }

    private void ViewLoaded(object sender, RoutedEventArgs args)
    {
        if (_hasLoaded || _disposed)
            return;
        _hasLoaded = true;
        if (_targetUrl is not null)
            _ = NavigateAsync();
    }

    public void Connect(string url, string? serverId = null)
    {
        if (!UrlRouting.TryNormalizeServerUrl(url, out var normalized, out var error))
        {
            _view.Address.Text = url;
            _view.AddressError.Message = error ?? "Enter a valid server address.";
            _view.AddressError.IsOpen = true;
            if (_view.ConnectLayer.Visibility == Visibility.Collapsed)
                FocusAddress();
            return;
        }
        _targetUrl = normalized;
        _currentUrl = normalized;
        _atTrustedDocument = false;
        _loadedDocument = false;
        _addressOpen = false;
        ServerId = serverId ?? _window.Settings.Servers.FirstOrDefault(server =>
            SameOrigin(server.Url, normalized))?.Id;
        SetTitle(Profile?.Name ?? UrlRouting.GetDisplayHost(normalized));
        _view.Address.Text = normalized;
        _view.AddressError.IsOpen = false;
        _window.SessionChanged();
        if (_hasLoaded)
            _ = NavigateAsync();
        else
            ShowLoading(normalized);
    }

    private async Task NavigateAsync()
    {
        if (_targetUrl is not { } url)
            return;

        _addressOpen = false;
        _loadedDocument = false;
        _atTrustedDocument = false;
        var version = ++_connectionVersion;
        _navigationId = null;
        ShowLoading(url);
        _healthProbe?.Cancel();
        _healthProbe?.Dispose();
        _healthProbe = new CancellationTokenSource();
        _ = ProbeAsync(url, _healthProbe.Token);

        try
        {
            _initialization ??= InitializeBrowserAsync();
            await _initialization;
            if (_disposed || version != _connectionVersion || _core is not { } core)
                return;
            core.Stop();
            await ConfigureDocumentStartAsync(core, GetTokens());
            if (!_disposed && version == _connectionVersion && _core == core)
                core.Navigate(url);
        }
        catch (Exception exception)
        {
            if (_core is null)
                _initialization = null;
            if (!_disposed && version == _connectionVersion)
            {
                Debug.WriteLine(exception);
                string message = exception.HResult == unchecked((int)0x80070002)
                    ? "Install the Microsoft Edge WebView2 Runtime, then retry."
                    : "WebView2 could not open the server. " + exception.Message;
                ShowOverlay("Could not open Thyra", message, "Connection failed", retry: true);
            }
        }
    }

    private async Task InitializeBrowserAsync()
    {
        var environment = await _window.Host.GetWebViewEnvironmentAsync();
        if (_disposed)
            return;
        await _browser.EnsureCoreWebView2Async(environment);
        if (_disposed)
            return;
        var core = _browser.CoreWebView2 ?? throw new InvalidOperationException("The browser was not initialized.");
        core.Settings.AreDefaultContextMenusEnabled = true;
        core.Settings.AreDevToolsEnabled = true;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsBuiltInErrorPageEnabled = false;
        core.Settings.IsWebMessageEnabled = true;
        core.Settings.AreBrowserAcceleratorKeysEnabled = !_window.Settings.FullKeyboardCapture;
        core.NavigationStarting += NavigationStarting;
        core.ContentLoading += ContentLoading;
        core.NavigationCompleted += NavigationCompleted;
        core.SourceChanged += SourceChanged;
        core.DocumentTitleChanged += DocumentTitleChanged;
        core.NewWindowRequested += NewWindowRequested;
        core.PermissionRequested += PermissionRequested;
        core.WebMessageReceived += WebMessageReceived;
        _browser.CoreProcessFailed += BrowserProcessFailed;
        _core = core;
    }

    private WinUiThemeTokens GetTokens() => _window.Host.ThemeWatcher.GetTokens(_window.Settings, ServerAccent);

    private async Task ConfigureDocumentStartAsync(CoreWebView2 core, WinUiThemeTokens tokens)
    {
        await _scriptGate.WaitAsync();
        try
        {
            if (_disposed || _core != core || _targetUrl is null)
                return;

            string origin = new Uri(_targetUrl).GetComponents(UriComponents.SchemeAndServer, UriFormat.UriEscaped);
            if (_documentStartId is not null && _registeredOrigin == origin && _registeredTokens == tokens)
                return;

            string script = $$"""
                if (window.top === window && location.origin === new URL({{JsonSerializer.Serialize(origin)}}).origin
                    && !Object.hasOwn(window, 'thyraDesktop')) {
                    {{FluentBridgeScriptGenerator.BuildDocumentStartScript(App.Version, tokens)}}
                }
                """;
            string id = await core.AddScriptToExecuteOnDocumentCreatedAsync(script);
            if (_disposed || _core != core)
                return;
            if (_documentStartId is { } prior)
                core.RemoveScriptToExecuteOnDocumentCreated(prior);
            _documentStartId = id;
            _registeredOrigin = origin;
            _registeredTokens = tokens;
        }
        finally
        {
            _scriptGate.Release();
        }
    }

    private void NavigationStarting(CoreWebView2 sender, CoreWebView2NavigationStartingEventArgs args)
    {
        if (!TryHttpUri(args.Uri, out _))
        {
            args.Cancel = true;
            return;
        }

        _navigationId = args.NavigationId;
        _documentVersion++;
        _atTrustedDocument = false;
        _badge.Visibility = Visibility.Collapsed;
    }

    private void ContentLoading(CoreWebView2 sender, CoreWebView2ContentLoadingEventArgs args)
    {
        if (args.NavigationId == _navigationId)
            _atTrustedDocument = !args.IsErrorPage && SameOrigin(_targetUrl, sender.Source);
    }

    private void SourceChanged(CoreWebView2 sender, CoreWebView2SourceChangedEventArgs args)
    {
        if (!args.IsNewDocument && _atTrustedDocument && SameOrigin(_targetUrl, sender.Source))
        {
            _currentUrl = sender.Source;
            _window.SessionChanged();
        }
    }

    private void NavigationCompleted(CoreWebView2 sender, CoreWebView2NavigationCompletedEventArgs args)
    {
        if (args.NavigationId != _navigationId)
            return;
        if (!args.IsSuccess)
        {
            if (args.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
            {
                _atTrustedDocument = false;
                _loadedDocument = false;
                ShowOverlay("Could not connect to Thyra",
                    $"The server at {UrlRouting.GetDisplayHost(_targetUrl ?? "")} could not be reached ({args.WebErrorStatus}).",
                    "Connection failed", retry: true);
            }
            return;
        }

        _loadedDocument = true;
        _atTrustedDocument = SameOrigin(_targetUrl, sender.Source);
        if (_atTrustedDocument)
            _currentUrl = sender.Source;
        if (!_addressOpen)
        {
            bool wasOverlay = _view.ConnectLayer.Visibility == Visibility.Visible;
            HideOverlay();
            if (wasOverlay && _window.CanUseWebContent && _window.CurrentTab == this)
                FocusContent();
        }
        DocumentTitleChanged(sender, null);
        _window.SessionChanged();
        _ = ApplyThemeAsync(GetTokens());
    }

    private void DocumentTitleChanged(CoreWebView2 sender, object? args)
    {
        if (!string.IsNullOrWhiteSpace(sender.DocumentTitle))
            SetTitle(sender.DocumentTitle);
    }

    private void BrowserProcessFailed(WebView2 sender, CoreWebView2ProcessFailedEventArgs args)
    {
        if (args.ProcessFailedKind is not (CoreWebView2ProcessFailedKind.BrowserProcessExited or
            CoreWebView2ProcessFailedKind.RenderProcessExited or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive))
            return;
        if (args.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            _window.DispatcherQueue.TryEnqueue(ResetBrowser);

        _atTrustedDocument = false;
        _loadedDocument = false;
        ShowOverlay("WebView2 stopped", $"The browser reported {args.ProcessFailedKind}. Reload the tab to reconnect.",
            "Browser error", retry: true);
    }

    private void ResetBrowser()
    {
        if (_disposed)
            return;
        ReleaseBrowser();
        _view.BrowserSlot.Children.Clear();
        _browser = new WebView2 { Opacity = 0, IsTabStop = false, IsHitTestVisible = false };
        _view.BrowserSlot.Children.Add(_browser);
        _initialization = null;
        _documentStartId = null;
    }

    private void NewWindowRequested(CoreWebView2 sender, CoreWebView2NewWindowRequestedEventArgs args)
    {
        args.Handled = true;
        if (!TryHttpUri(args.Uri, out var target))
            return;

        Uri? origin = _atTrustedDocument && TryHttpUri(sender.Source, out var current) ? current : null;
        switch (UrlRouting.ClassifyNewWindowRequest(origin, target, _window.Settings.Servers))
        {
            case UrlNavigationTarget.InCurrentTab:
                sender.Navigate(target.AbsoluteUri);
                break;
            case UrlNavigationTarget.NewThyraTab:
                _window.OpenTab(target.AbsoluteUri);
                break;
            case UrlNavigationTarget.ExternalBrowser:
                MainWindow.TryOpenExternal(target.AbsoluteUri);
                break;
        }
    }

    private void PermissionRequested(CoreWebView2 sender, CoreWebView2PermissionRequestedEventArgs args)
    {
        if (args.PermissionKind is not (CoreWebView2PermissionKind.ClipboardRead or
            CoreWebView2PermissionKind.Notifications or CoreWebView2PermissionKind.Microphone))
            return;

        bool trusted = SameOrigin(_targetUrl, args.Uri) && SameOrigin(_targetUrl, sender.Source);
        bool foreground = _window.CanUseWebContent && _window.CurrentTab == this;
        bool allow = trusted && (args.PermissionKind switch
        {
            CoreWebView2PermissionKind.ClipboardRead => foreground,
            CoreWebView2PermissionKind.Notifications => _window.Settings.EnableNativeNotifications,
            CoreWebView2PermissionKind.Microphone => foreground && args.IsUserInitiated,
            _ => false,
        });
        args.SavesInProfile = false;
        args.State = allow ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
    }

    private async void WebMessageReceived(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_disposed || !_atTrustedDocument || !SameOrigin(_targetUrl, args.Source) ||
            !SameOrigin(args.Source, sender.Source))
            return;

        string json = args.WebMessageAsJson;
        if (json.Length > 29_000_000 || BridgeMessageParser.TryParse(json) is not { } request)
            return;

        try
        {
            switch (request.Type)
            {
                case "clipboard.readText":
                case "clipboard.writeText":
                case "clipboard.readImage":
                case "clipboard.writeImage":
                    if (request.RequestId is { Length: > 0 and <= 128 } requestId)
                        await HandleClipboardAsync(sender, request, requestId);
                    break;
                case "notification.show":
                    if (_window.Settings.EnableNativeNotifications)
                        _window.Host.Toasts.Show(request.Title, request.Body, request.Tag);
                    break;
                case "tab.status":
                    if (!string.IsNullOrWhiteSpace(request.Title))
                        SetTitle(request.Title);
                    if (request.Active is { } active)
                        _badge.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
                    break;
                case "host.openExternal":
                    MainWindow.TryOpenExternal(request.Url);
                    break;
                case "host.openSettings":
                    if (_window.CurrentTab == this && _window.IsActive)
                        _window.ShowSettings();
                    break;
            }
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    private async Task HandleClipboardAsync(CoreWebView2 sender, BridgeRequest request, string requestId)
    {
        int documentVersion = _documentVersion;
        bool StillTrusted() => !_disposed && _atTrustedDocument && documentVersion == _documentVersion
            && SameOrigin(_targetUrl, sender.Source);
        bool CanUseClipboard() => StillTrusted() && _window.CanUseWebContent && _window.CurrentTab == this;

        string response;
        try
        {
            if (!CanUseClipboard())
                throw new InvalidOperationException("Focus this Thyra tab to use the Windows clipboard.");

            string? text = null;
            string? image = null;
            switch (request.Type)
            {
                case "clipboard.readText":
                    text = await NativeClipboardService.ReadTextAsync();
                    break;
                case "clipboard.writeText":
                    NativeClipboardService.WriteText(request.Text ?? "");
                    break;
                case "clipboard.readImage":
                    image = await NativeClipboardService.ReadImageAsync();
                    break;
                case "clipboard.writeImage":
                    await NativeClipboardService.WriteImageAsync(request.ImageBase64 ??
                        throw new InvalidDataException("Missing PNG image."), CanUseClipboard);
                    break;
            }
            if (!CanUseClipboard())
                throw new InvalidOperationException("Focus this Thyra tab to use the Windows clipboard.");
            response = BridgeMessageParser.BuildClipboardResponse(requestId, true, text, image);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            response = BridgeMessageParser.BuildClipboardResponse(requestId, false, error: exception.Message);
        }
        if (StillTrusted())
            sender.PostWebMessageAsJson(response);
    }

    public async Task ApplyThemeAsync(WinUiThemeTokens tokens)
    {
        if (_core is not { } core || _disposed)
            return;
        try
        {
            await ConfigureDocumentStartAsync(core, tokens);
            if (!_disposed && _atTrustedDocument && SameOrigin(_targetUrl, core.Source))
                await core.ExecuteScriptAsync(BridgeMessageParser.BuildThemeUpdateScript(tokens));
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    public async Task DispatchResumeAsync()
    {
        if (_core is not { } core || !_atTrustedDocument || _disposed)
            return;
        try
        {
            await core.ExecuteScriptAsync(BridgeMessageParser.BuildResumeDispatchScript());
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    public void ApplyKeyboardCapture()
    {
        if (_core is not { } core)
            return;
        try
        {
            core.Settings.AreBrowserAcceleratorKeysEnabled = !_window.Settings.FullKeyboardCapture;
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    public void FocusContent()
    {
        if (_view.ConnectLayer.Visibility == Visibility.Visible)
            _view.Address.Focus(FocusState.Programmatic);
        else
            _browser.Focus(FocusState.Programmatic);
    }

    public void FocusAddress()
    {
        _addressOpen = true;
        ShowOverlay("Connect to Thyra", "Enter a server address or choose a saved server.", "Ready");
        _view.Address.SelectAll();
        _view.Address.Focus(FocusState.Programmatic);
    }

    private void AddressKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key == VirtualKey.Enter)
        {
            Connect(_view.Address.Text);
            args.Handled = true;
        }
        else if (args.Key == VirtualKey.Escape && _addressOpen && _loadedDocument)
        {
            _addressOpen = false;
            HideOverlay();
            FocusContent();
            args.Handled = true;
        }
    }

    public void Reload()
    {
        if (_core is { } core && _loadedDocument)
        {
            _addressOpen = false;
            HideOverlay();
            core.Reload();
        }
        else if (_targetUrl is not null && _hasLoaded)
            _ = NavigateAsync();
    }

    public void OpenDevTools()
    {
        if (_core is { } core)
            core.OpenDevToolsWindow();
        else
            _window.ReportStatus("Connect to a server before opening DevTools.");
    }

    public void RefreshServers()
    {
        _view.SavedServers.Children.Clear();
        foreach (var server in _window.Settings.Servers)
        {
            var tile = new Button
            {
                Content = $"{server.Name}  - {UrlRouting.GetDisplayHost(server.Url)}",
                HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Left,
                Padding = new Thickness(12, 8, 12, 8),
            };
            tile.Click += (_, _) => Connect(server.Url, server.Id);
            _view.SavedServers.Children.Add(tile);
        }
        _view.SavedHeading.Visibility = _view.SavedServers.Children.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private async Task ProbeAsync(string url, CancellationToken ct)
    {
        try
        {
            var result = await ServerHealthProbe.ProbeAsync(url, ct);
            if (!_disposed && !ct.IsCancellationRequested && !_addressOpen && _view.Progress.IsActive)
                _view.Health.Text = result.Reachable ? $"Server reached in {result.LatencyMs} ms" : result.Summary;
        }
        catch (OperationCanceledException) { }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    private void ShowLoading(string url) => ShowOverlay("Connecting to Thyra",
        UrlRouting.GetDisplayHost(url), "Checking connection", loading: true);

    private void ShowOverlay(string title, string description, string health, bool loading = false, bool retry = false)
    {
        _view.Heading.Text = title;
        _view.Description.Text = description;
        _view.Health.Text = health;
        _view.Progress.Visibility = loading ? Visibility.Visible : Visibility.Collapsed;
        _view.Progress.IsActive = loading;
        _view.RetryButton.Visibility = retry ? Visibility.Visible : Visibility.Collapsed;
        _view.ConnectLayer.Visibility = Visibility.Visible;
        _browser.Opacity = 0;
        _browser.IsHitTestVisible = false;
        _browser.IsTabStop = false;
    }

    private void HideOverlay()
    {
        _view.ConnectLayer.Visibility = Visibility.Collapsed;
        _view.Progress.IsActive = false;
        _browser.Opacity = 1;
        _browser.IsHitTestVisible = true;
        _browser.IsTabStop = true;
    }

    private void SetTitle(string title)
    {
        _header.Text = title.Length > 200 ? title[..200] : title;
        ToolTipService.SetToolTip(Item, _header.Text);
        AutomationProperties.SetName(Item, _header.Text);
    }

    public TabSessionState GetState() => new()
    {
        Title = _header.Text,
        Url = _currentUrl ?? "",
        ServerId = ServerId,
        IsPinned = _pinned,
    };

    private static bool SameOrigin(string? left, string? right) =>
        TryHttpUri(left, out var a) && TryHttpUri(right, out var b) && UrlRouting.IsSameThyraOrigin(a, b, []);

    private static bool TryHttpUri(string? url, out Uri uri)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out var value) &&
            value.Scheme is ("http" or "https") && string.IsNullOrEmpty(value.UserInfo))
        {
            uri = value;
            return true;
        }
        uri = null!;
        return false;
    }

    public void Dispose()
    {
        if (_disposed)
            return;
        _disposed = true;
        _healthProbe?.Cancel();
        _healthProbe?.Dispose();
        ReleaseBrowser();
    }

    private void ReleaseBrowser()
    {
        if (_core is { } core)
        {
            core.NavigationStarting -= NavigationStarting;
            core.ContentLoading -= ContentLoading;
            core.SourceChanged -= SourceChanged;
            core.NavigationCompleted -= NavigationCompleted;
            core.DocumentTitleChanged -= DocumentTitleChanged;
            core.NewWindowRequested -= NewWindowRequested;
            core.PermissionRequested -= PermissionRequested;
            core.WebMessageReceived -= WebMessageReceived;
        }
        _browser.CoreProcessFailed -= BrowserProcessFailed;
        _browser.Close();
        _core = null;
    }
}
