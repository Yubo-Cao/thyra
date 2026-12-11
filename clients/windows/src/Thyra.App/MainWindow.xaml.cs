using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Thyra.App.Services;
using Thyra.Core.Models;
using Thyra.Core.Protocol;
using Thyra.Core.Services;
using Thyra.Core.Themes;
using Windows.Graphics;
using VirtualKey = Windows.System.VirtualKey;
using Windows.UI.Core;

namespace Thyra.App;

public sealed partial class MainWindow : Window
{
    private sealed record ConnectionScope(string Id, int Generation, long Session);
    private sealed record TerminalTarget(ConnectionScope Scope, string PaneId, string TerminalId);
    private sealed record TerminalHandoff(HashSet<string> ReplacedIds, string NewTerminalId);

    private sealed record WorkspaceRowView(Grid Root, Button Toggle, Button Add, FontIcon Chevron,
        TextBlock Title, TextBlock Branch, TextBlock Count, Border CountPill)
    {
        public WorkspaceInfo? Workspace { get; set; }
        public (string Title, string? Branch, int Count, bool Expanded)? State { get; set; }
    }

    private sealed record PaneRowView(FrameworkElement Root, Button Choose, Border Fill, Border Accent,
        FontIcon Icon, TextBlock Title, TextBlock? Subtitle = null, Border? Dot = null, Button? Close = null, Action? UpdateClose = null)
    {
        public PaneInfo? Pane { get; set; }
        public (string Title, string Glyph, bool Selected, string? Status, string? Agent, string? Path)? State { get; set; }
    }

    private readonly App _app;
    private readonly ThyraWsClient _client = new();
    private readonly DispatcherQueueTimer _topologyDebounce;
    private readonly DispatcherQueueTimer _reconcile;
    private readonly DispatcherQueueTimer _resize;
    private readonly IntPtr _hwnd;
    private readonly HashSet<string> _collapsedWorkspaces = [];
    private readonly List<string> _openPanes = [];
    private readonly Dictionary<string, TerminalHandoff> _handoffs = [];
    private readonly Dictionary<string, WorkspaceRowView> _workspaceRows = [];
    private readonly Dictionary<string, PaneRowView> _paneRows = [];
    private readonly Dictionary<string, PaneRowView> _panePills = [];
    private readonly List<UIElement> _visibleRows = [];
    private readonly List<UIElement> _visiblePills = [];
    private readonly List<UIElement> _rowOrder = [];
    private readonly List<UIElement> _pillOrder = [];
    private readonly Dictionary<string, Brush> _brushes = [];
    private FrameworkElement? _selectedPill;
    private ConnectionScope? _rowScope;
    private IReadOnlyList<HerdrConnectionInfo> _connections = [];
    private IReadOnlyList<WorkspaceInfo> _workspaces = [];
    private IReadOnlyList<PaneInfo> _panes = [];
    private ConnectionScope? _scope;
    private long _bridgeSession;
    private readonly object _frameGate = new();
    private volatile TerminalTarget? _activeTarget;
    private volatile bool _pendingResetOnNextFrame;
    private bool _showPreviousFrame;
    private CancellationTokenSource? _attachmentInput;
    private TerminalScrollCoalescer? _scroll;
    private int _pendingServerSwitches;
    private Task _operations = Task.CompletedTask;
    private RectInt32 _restoreBounds;
    private BackdropPreference? _backdrop;
    private TerminalThemePalette? _palette;
    private string? _shownThemeId;
    private (string Family, double Size, double Height, double Opacity, bool Ligatures, bool ClearType, TerminalRenderMode Mode)? _terminalAppearance;
    private (int Columns, int Rows) _attachedGrid;
    private string? _serverId;
    private string? _serverUrl;
    private string? _authCookie;
    private string? _connectionId;
    private string? _paneId;
    private string? _connectionError;
    private bool _ready;
    private volatile bool _closed;
    private bool _forceClose;
    private bool _active;
    private bool _settingsOpen;
    private bool _updatingPicker;
    private bool _restoringConnection;
    private bool _usesTemporaryCookie;
    private bool _refreshQueued;
    private bool _resizeQueued;
    private bool _switching;
    private bool _attachReady;
    private bool _promptSending;
    private bool _selectionDismissed;
    private ContentDialog? _activeDialog;
    private bool _updatingQuickAddress;
    private bool _wasMaximized;

    internal AppSettings Settings => _app.Settings;
    internal App Host => _app;
    internal string TerminalDiagnostics => TerminalView.DiagnosticsSummary;

    internal MainWindow(App app)
    {
        _app = app;
        InitializeComponent();

        _hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "Thyra.ico"));
        if (AppWindowTitleBar.IsCustomizationSupported())
        {
            ExtendsContentIntoTitleBar = true;
            DragRegion.Loaded += (_, _) => SetTitleBar(DragRegion);
        }

        _topologyDebounce = StartTimer(300, false, RequestRefresh);
        _reconcile = StartTimer(15_000, true, RequestRefresh);
        _resize = StartTimer(120, false, QueueResize);
        WireProtocol();
        WireTerminal();
        SettingsPanel.Attach(this);

        Shell.Loaded += (_, _) =>
        {
            Shell.XamlRoot.Changed += XamlRootChanged;
            UpdateLayoutMetrics();
            UpdateStatus();
        };
        Shell.SizeChanged += (_, _) => UpdateLayoutMetrics();
        TitleCenter.SizeChanged += (_, args) =>
            PaneStripScroll.MaxWidth = Math.Max(0, args.NewSize.Width - (args.NewSize.Width < 160 ? 40 : 68));
        MainSplitView.PaneClosed += (_, _) =>
        {
            if (Settings.SidebarOpen && !MainSplitView.IsPaneOpen)
            {
                Settings.SidebarOpen = false;
                _app.QueueSave();
            }
        };
        Shell.ActualThemeChanged += (_, _) =>
        {
            _brushes.Clear();
            UpdateCaptionColors();
            RenderPicker();
            RenderTree(themeChanged: true);
            RenderPaneStrip(themeChanged: true);
        };
        AppWindow.Changed += WindowChanged;
        AppWindow.Closing += WindowClosing;
        Activated += WindowActivated;
        Closed += WindowClosed;
        ApplySettings();
    }

    private DispatcherQueueTimer StartTimer(int milliseconds, bool repeating, Action callback)
    {
        var timer = DispatcherQueue.CreateTimer();
        timer.Interval = TimeSpan.FromMilliseconds(milliseconds);
        timer.IsRepeating = repeating;
        timer.Tick += (_, _) => callback();
        if (repeating)
            timer.Start();
        return timer;
    }

    internal void Initialize(string? url, bool restore)
    {
        ApplyPlacement(restore ? Settings.Window : null);
        _wasMaximized = restore && Settings.Window.IsMaximized;
        var profile = Settings.Servers.Find(server => server.IsDefault) ?? Settings.GetDefaultServer();
        _serverUrl = profile.Url;
        _serverId = profile.Id;
        _authCookie = profile.AuthCookie;
        if (restore && Settings.ActiveServerId == profile.Id)
        {
            _restoringConnection = true;
            _connectionId = Settings.LastConnectionId;
            _paneId = Settings.LastPaneId;
        }
        SetQuickAddress(profile.Url);
        RefreshServers();
        _ready = true;
        if (url is null)
            _ = ConnectProfileAsync(profile);
        else
            _ = ConnectAddressAsync(url);
    }

    private void WireProtocol()
    {
        _client.StateChanged += OnBridgeState;
        _client.LatencyUpdated += _ => OnUi(UpdateStatus);
        _client.HerdrEventReceived += OnHerdrEvent;
        _client.TerminalFrameReceived += OnFrame;
        _client.TerminalClipboardReceived += OnClipboard;
        _client.TerminalClosed += OnTerminalClosed;
    }

    private void WireTerminal()
    {
        TerminalView.AcceptsInput = () => InteractiveTarget() is not null;
        TerminalView.InputReady += bytes =>
        {
            if (InteractiveTarget() is { } target && _attachmentInput is { } input)
                _ = SendInputAsync(target, bytes, input.Token);
        };
        TerminalView.GridSizeChanged += (_, _) =>
        {
            UpdateStatus();
            _resize.Stop();
            _resize.Start();
        };
        TerminalView.ScrollRequested += delta =>
        {
            if (InteractiveTarget() is not null)
                _scroll?.Enqueue(delta);
        };
        TerminalView.RendererSummaryChanged += summary => OnUi(() => UpdateRendererStatus(summary));
        TerminalView.FontZoomChanged += UpdateStatus;
        TerminalView.CopyRequested += text => _ = WriteClipboardAsync(text);
        TerminalView.PasteRequested += ReadTerminalClipboardAsync;
        TerminalView.Loaded += (_, _) => OnUi(UpdateStatus);
    }

    private TerminalTarget? InteractiveTarget() =>
        !_settingsOpen && _activeDialog is null && _pendingServerSwitches == 0 &&
        !_pendingResetOnNextFrame && _activeTarget is { } target &&
        target.Scope.Id == _connectionId && IsCurrent(target) ? target : null;

    private async Task SendInputAsync(TerminalTarget target, byte[] bytes, CancellationToken cancellationToken)
    {
        try
        {
            await _client.SendTerminalInputPipelinedAsync(target.Scope.Id, target.Scope.Generation,
                target.TerminalId, bytes, cancellationToken);
        }
        catch (Exception exception)
        {
            ReportTerminalError(target, exception);
        }
    }

    private async Task SendScrollAsync(TerminalTarget target, string direction, int lines, CancellationToken cancellationToken)
    {
        try
        {
            await _client.ScrollTerminalAsync(target.Scope.Id, target.Scope.Generation,
                target.TerminalId, direction, lines, cancellationToken: cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            if (!cancellationToken.IsCancellationRequested)
                OnUi(() => ReportTerminalError(target, exception));
        }
    }

    private void ReportTerminalError(TerminalTarget target, Exception exception)
    {
        Debug.WriteLine(exception);
        if (ReferenceEquals(InteractiveTarget(), target) &&
            exception is not (OperationCanceledException or TimeoutException or IOException or System.Net.WebSockets.WebSocketException) &&
            !(exception is InvalidOperationException && exception.Message == "Thyra is disconnected.") &&
            !(exception is BridgeRpcException &&
                (exception.Message is "no terminal attached" or "Invalid or stale Thyra RPC reply." or "connection changed during request" ||
                    exception.Message.StartsWith("connection generation changed:", StringComparison.Ordinal))))
            ReportStatus(exception.Message, InfoBarSeverity.Warning);
    }

    // Serialize topology mutations and attachment RPCs on the UI thread.
    private Task RunAsync(Func<Task> operation)
    {
        var previous = _operations;
        _operations = RunAfterAsync(previous, operation);
        return _operations;
    }

    private async Task RunAfterAsync(Task previous, Func<Task> operation)
    {
        await Task.Yield();
        await previous;
        if (_closed)
            return;
        try
        {
            await operation();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            if (!_closed)
                ReportStatus(exception.Message, InfoBarSeverity.Warning);
        }
    }

    private void OnUi(Action action) =>
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!_closed)
                action();
        });

    private void OnBridgeState(BridgeConnectionState state) => OnUi(() =>
    {
        if (state != BridgeConnectionState.Connected)
        {
            _bridgeSession++;
            if (_switching)
                return;
            ClearAttachment();
            _connectionError = null;
        }
        else if (!_switching && state == BridgeConnectionState.Connected)
            _connectionError = null;
        if (state == BridgeConnectionState.Connected)
            RequestRefresh();
        UpdateStatus();
    });

    private void OnHerdrEvent(string connectionId, string name, System.Text.Json.JsonElement data)
    {
        bool connectionChanged = name.StartsWith("connection.", StringComparison.Ordinal) ||
            name.StartsWith("connections.", StringComparison.Ordinal);
        if (!connectionChanged && !name.StartsWith("workspace.", StringComparison.Ordinal) &&
            !name.StartsWith("tab.", StringComparison.Ordinal) && !name.StartsWith("pane.", StringComparison.Ordinal) &&
            !name.StartsWith("worktree.", StringComparison.Ordinal) && name != "layout.updated")
            return;

        OnUi(() =>
        {
            if (connectionChanged || _connectionId == connectionId)
                ScheduleRefresh();
        });
    }

    private void OnFrame(TerminalFrameData frame)
    {
        var target = _activeTarget;
        if (target is null || target.Scope.Id != frame.ConnectionId || target.TerminalId != frame.TerminalId
            || target.Scope.Generation != frame.ConnectionGeneration)
            return;

        lock (_frameGate)
        {
            // A pane switch may have invalidated this frame while it waited for the renderer.
            if (_closed || !ReferenceEquals(_activeTarget, target))
                return;
            TerminalView.FeedFrame(frame.AnsiBytes, frame.MouseReporting, _pendingResetOnNextFrame);
            _pendingResetOnNextFrame = false;
        }
    }

    private void OnClipboard(TerminalClipboardInfo clipboard)
    {
        var target = _activeTarget;
        if (target?.Scope.Id != clipboard.ConnectionId || target.TerminalId != clipboard.TerminalId)
            return;

        OnUi(() =>
        {
            if (_active && ReferenceEquals(InteractiveTarget(), target))
                _ = WriteClipboardAsync(clipboard.Text);
        });
    }

    private void OnTerminalClosed(TerminalClosedInfo closed)
    {
        var target = _activeTarget;
        if (target?.Scope.Id != closed.ConnectionId || target.TerminalId != closed.TerminalId)
            return;

        OnUi(() =>
        {
            if (!ReferenceEquals(_activeTarget, target) || !IsCurrent(target.Scope))
                return;

            bool replacing = closed.Reason == "terminal_replaced" && closed.ReplacementTerminalId is { Length: > 0 };
            ClearAttachment(preserveFrame: replacing);
            if (replacing && closed.ReplacementTerminalId is { } replacement)
            {
                var paneId = closed.PaneId ?? target.PaneId;
                var replaced = _handoffs.TryGetValue(paneId, out var previous) && previous.NewTerminalId == closed.TerminalId
                    ? previous.ReplacedIds : new HashSet<string>(StringComparer.Ordinal);
                replaced.Add(closed.TerminalId);
                _handoffs[paneId] = new(replaced, replacement);
                _ = RunAsync(async () =>
                {
                    if (IsCurrent(target.Scope) && _paneId == paneId && _activeTarget is null)
                        await AttachAsync(target with { PaneId = paneId, TerminalId = replacement }, focus: false);
                });
            }
            ScheduleRefresh();
        });
    }

    private void ScheduleRefresh()
    {
        _topologyDebounce.Stop();
        _topologyDebounce.Start();
    }

    private void RequestRefresh()
    {
        if (_closed || _refreshQueued || _switching || _client.State != BridgeConnectionState.Connected)
            return;
        _refreshQueued = true;
        _ = RunAsync(async () =>
        {
            _refreshQueued = false;
            await RefreshTopologyAsync();
        });
    }

    private async Task RefreshTopologyAsync()
    {
        if (_closed || _client.State != BridgeConnectionState.Connected)
            return;

        var session = _bridgeSession;
        var connections = await _client.ListConnectionsAsync();
        if (session != _bridgeSession || _closed || _client.State != BridgeConnectionState.Connected)
            return;

        var selected = connections.FirstOrDefault(connection => connection.Id == _connectionId &&
                (!_restoringConnection || IsReady(connection)))
            ?? connections.FirstOrDefault(connection => connection.Id == _client.DefaultConnectionId && IsReady(connection))
            ?? connections.FirstOrDefault(connection => connection.IsDefault && IsReady(connection))
            ?? connections.FirstOrDefault(IsReady)
            ?? connections.FirstOrDefault();
        _restoringConnection = false;
        var previousId = _connectionId;
        if (previousId is not null && selected?.Id != previousId)
        {
            _paneId = null;
            _selectionDismissed = false;
            _openPanes.Clear();
            _collapsedWorkspaces.Clear();
            _app.QueueSave();
        }
        bool pickerChanged = !_connections.SequenceEqual(connections) || selected?.Id != previousId;
        _connections = connections;
        _connectionId = selected?.Id;
        if (pickerChanged)
            RenderPicker();

        var scope = selected is not null && IsReady(selected) ? new ConnectionScope(selected.Id, selected.Generation, _bridgeSession) : null;
        bool scopeChanged = _scope != scope;
        if (scopeChanged)
        {
            await DetachAsync();
            if (_closed || session != _bridgeSession || _client.State != BridgeConnectionState.Connected)
                return;
            if (_scope?.Id != scope?.Id)
                UpdateTopology([], []);
            _scope = scope;
            _handoffs.Clear();
        }

        if (scope is null)
        {
            UpdateTopology([], []);
            return;
        }

        var workspaceRequest = _client.ListWorkspacesAsync(scope.Id, scope.Generation);
        var paneRequest = _client.ListPanesAsync(scope.Id, scope.Generation);
        await Task.WhenAll(workspaceRequest, paneRequest);
        if (!IsCurrent(scope))
            return;

        UpdateTopology(await workspaceRequest, await paneRequest, scopeChanged);
        if (_selectionDismissed)
            return;
        var focusedWorkspace = _workspaces.FirstOrDefault(workspace => workspace.Focused);
        var pane = _panes.FirstOrDefault(candidate => candidate.PaneId == _paneId)
            ?? _panes.FirstOrDefault(candidate => candidate.Focused)
            ?? _panes.FirstOrDefault(candidate => candidate.WorkspaceId == focusedWorkspace?.WorkspaceId
                && candidate.TabId == focusedWorkspace?.ActiveTabId)
            ?? _panes.FirstOrDefault(candidate => candidate.WorkspaceId == focusedWorkspace?.WorkspaceId)
            ?? _panes.FirstOrDefault();
        if (pane is null)
        {
            await DetachAsync();
            UpdateStatus();
            return;
        }

        await SelectPaneAsync(scope, pane, focus: false);
    }

    private static bool IsReady(HerdrConnectionInfo connection) => connection.State == "ready";

    private void UpdateTopology(IReadOnlyList<WorkspaceInfo> workspaces, IReadOnlyList<PaneInfo> panes,
        bool scopeChanged = false)
    {
        if (scopeChanged || !_workspaces.SequenceEqual(workspaces) || !_panes.SequenceEqual(panes))
        {
            NotifyAgentChanges(panes);
            _workspaces = workspaces;
            _panes = panes;
            foreach (var id in _workspaceRows.Keys.Where(id => !_workspaces.Any(workspace => workspace.WorkspaceId == id)).ToArray())
                _workspaceRows.Remove(id);
            foreach (var id in _paneRows.Keys.Where(id => !_panes.Any(pane => pane.PaneId == id)).ToArray())
                _paneRows.Remove(id);
            if (_scope is not null)
                _openPanes.RemoveAll(id => !_panes.Any(pane => pane.PaneId == id));
            RenderTree();
            RenderPaneStrip();
        }
        UpdateStatus();
    }

    private void NotifyAgentChanges(IReadOnlyList<PaneInfo> panes)
    {
        if (_active || !Settings.EnableNativeNotifications || _panes.Count == 0)
            return;

        var oldStates = _panes.ToDictionary(pane => pane.PaneId, pane => pane.AgentStatus);
        foreach (var pane in panes)
        {
            if (pane.AgentStatus is ("done" or "blocked")
                && oldStates.TryGetValue(pane.PaneId, out string? previous)
                && previous != pane.AgentStatus)
                _app.Toasts.Show(PaneTitle(pane), StatusLabel(pane.AgentStatus), $"{_scope?.Id}/{pane.PaneId}");
        }
    }

    private bool IsCurrent(ConnectionScope scope) =>
        !_closed && _scope == scope && scope.Session == _bridgeSession && _client.State == BridgeConnectionState.Connected;

    private bool IsCurrent(TerminalTarget target) => _attachReady && ReferenceEquals(_activeTarget, target) && IsCurrent(target.Scope);

    private async Task SelectPaneAsync(ConnectionScope scope, PaneInfo pane, bool focus)
    {
        if (!IsCurrent(scope))
            return;

        _selectionDismissed = false;
        string terminal = pane.TerminalId;
        if (_handoffs.TryGetValue(pane.PaneId, out var handoff))
        {
            if (handoff.ReplacedIds.Contains(terminal))
                terminal = handoff.NewTerminalId;
            else
                _handoffs.Remove(pane.PaneId);
        }

        if (_paneId != pane.PaneId || !_openPanes.Contains(pane.PaneId))
        {
            _paneId = pane.PaneId;
            if (!_openPanes.Contains(pane.PaneId))
                _openPanes.Add(pane.PaneId);
            if (focus)
                _collapsedWorkspaces.Remove(pane.WorkspaceId);
            _app.QueueSave();
            RenderTree();
            RenderPaneStrip();
        }

        var target = new TerminalTarget(scope, pane.PaneId, terminal);
        if (_activeTarget != target)
            await AttachAsync(target, focus);
        else if (focus && _attachReady)
            await FocusPaneAsync(_activeTarget!);
    }

    private async Task AttachAsync(TerminalTarget target, bool focus)
    {
        if (!IsCurrent(target.Scope))
            return;

        await DetachAsync(preserveFrame: true);
        if (!IsCurrent(target.Scope))
            return;

        var palette = _palette ?? ResolvePalette();
        var (columns, rows) = CurrentGrid();
        lock (_frameGate)
        {
            _pendingResetOnNextFrame = true;
            // The bridge can publish the first frame before acknowledging the attach.
            _activeTarget = target;
        }
        _attachedGrid = (columns, rows);
        _connectionError = null;
        UpdateStatus();
        try
        {
            await _client.AttachTerminalAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId, target.PaneId,
                columns, rows, theme: palette);
        }
        catch (Exception exception)
        {
            if (ReferenceEquals(_activeTarget, target) && !_closed)
            {
                _connectionError = exception.Message;
                ClearAttachment();
                UpdateStatus();
            }
            throw;
        }

        if (!ReferenceEquals(_activeTarget, target) || !IsCurrent(target.Scope))
            return;
        _attachmentInput = new CancellationTokenSource();
        _scroll = new TerminalScrollCoalescer((direction, lines, token) => SendScrollAsync(target, direction, lines, token));
        _attachReady = true;
        _showPreviousFrame = false;
        UpdateStatus();
        if (_attachedGrid != CurrentGrid())
            QueueResize();
        if (focus)
            await FocusPaneAsync(target);
    }

    private async Task FocusPaneAsync(TerminalTarget target)
    {
        RestoreFocus();
        await _client.FocusPaneAsync(target.Scope.Id, target.Scope.Generation, target.PaneId);
    }

    private async Task DetachAsync(bool preserveFrame = false)
    {
        var old = _activeTarget;
        ClearAttachment(preserveFrame);
        if (old is null || !IsCurrent(old.Scope))
            return;
        try
        {
            await _client.DetachTerminalAsync(old.Scope.Id, old.Scope.Generation, old.TerminalId);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    private void ClearAttachment(bool preserveFrame = false)
    {
        bool hadTarget = _activeTarget is not null || _showPreviousFrame;
        _showPreviousFrame = preserveFrame && (_attachReady || _showPreviousFrame);
        _attachReady = false;
        _attachmentInput?.Cancel();
        _attachmentInput?.Dispose();
        _attachmentInput = null;
        _scroll?.Dispose();
        _scroll = null;
        _resize.Stop();
        lock (_frameGate)
        {
            _activeTarget = null;
            _pendingResetOnNextFrame = false;
        }
        if (_closed)
            return;
        if (hadTarget && !preserveFrame)
            TerminalView.ResetTerminal();
        else
            TerminalView.ResetInputState();
    }

    private (int Columns, int Rows) CurrentGrid() => (Math.Max(1, TerminalView.Columns), Math.Max(1, TerminalView.Rows));

    private void QueueResize()
    {
        if (_resizeQueued || _closed || !_attachReady)
            return;
        _resizeQueued = true;
        _ = RunAsync(async () =>
        {
            _resizeQueued = false;
            if (_activeTarget is not { } target || !IsCurrent(target))
                return;
            var grid = CurrentGrid();
            if (grid == _attachedGrid)
                return;

            await _client.ResizeTerminalAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId, grid.Columns, grid.Rows);
            if (IsCurrent(target))
                _attachedGrid = grid;
        });
    }

    internal bool IsUsingServer(string id) => _serverId == id;

    internal Task ConnectProfileAsync(ServerProfile profile) => ConnectAsync(profile.Url, profile.AuthCookie, profile.Id);

    internal Task ConnectAddressAsync(string address, string? cookie = null)
    {
        if (!UrlRouting.TryNormalizeServerUrl(address, out var url, out var error))
        {
            ReportStatus(error ?? "Enter a server address.", InfoBarSeverity.Warning);
            return Task.CompletedTask;
        }

        var profile = Settings.Servers.Find(server => string.Equals(server.Url, url, StringComparison.Ordinal));
        var temporaryCookie = ServerCookie.Normalize(cookie);
        return ConnectAsync(url, temporaryCookie ?? profile?.AuthCookie, profile?.Id, temporaryCookie is not null);
    }

    internal Task ReconnectAsync()
    {
        if (!_usesTemporaryCookie && Settings.Servers.Find(server => server.Id == _serverId) is { } profile)
            return ConnectProfileAsync(profile);
        return _serverUrl is { } url
            ? ConnectAsync(url, _authCookie, _serverId, _usesTemporaryCookie)
            : ConnectProfileAsync(Settings.GetDefaultServer());
    }

    private async Task ConnectAsync(string url, string? cookie, string? profileId, bool usesTemporaryCookie = false)
    {
        if (!ServerCookie.TryValidate(url, cookie, out var error))
        {
            ReportStatus(error!, InfoBarSeverity.Warning);
            return;
        }

        _pendingServerSwitches++;
        _scroll?.Reset();
        try
        {
            await RunAsync(async () =>
            {
                _switching = true;
                _connectionError = null;
                bool serverChanged = _serverUrl != url;
                _serverId = profileId;
                _serverUrl = url;
                _authCookie = cookie;
                _usesTemporaryCookie = usesTemporaryCookie;
                SetQuickAddress(url);
                RefreshServers();
                UpdateStatus();
                try
                {
                    ClearAttachment();
                    await _client.DisconnectAsync();
                    if (_closed)
                        return;

                    _scope = null;
                    _connections = [];
                    _workspaces = [];
                    _panes = [];
                    _handoffs.Clear();
                    if (serverChanged)
                    {
                        _connectionId = null;
                        _restoringConnection = false;
                        _paneId = null;
                        _selectionDismissed = false;
                        _openPanes.Clear();
                        _collapsedWorkspaces.Clear();
                        PromptText.Text = "";
                    }
                    RenderPicker();
                    RenderTree();
                    RenderPaneStrip();
                    _app.QueueSave();

                    await _client.ConnectAsync(url, ServerCookie.Normalize(cookie));
                    if (!_closed && _client.State == BridgeConnectionState.Connected)
                        await RefreshTopologyAsync();
                }
                catch (Exception exception)
                {
                    _connectionError = exception.Message;
                    throw;
                }
                finally
                {
                    _switching = false;
                    if (!_closed)
                    {
                        UpdateStatus();
                        RestoreFocus();
                    }
                }
            });
        }
        finally
        {
            _pendingServerSwitches--;
        }
    }

    private void RenderPicker()
    {
        _updatingPicker = true;
        try
        {
            ConnectionPicker.Items.Clear();
            foreach (var connection in _connections)
            {
                var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
                content.Children.Add(StatusDot(connection.State));
                content.Children.Add(CompactText(connection.Label));
                var item = new ComboBoxItem { Content = content, Tag = connection.Id };
                AutomationProperties.SetName(item, $"{connection.Label}, {StatusLabel(connection.State)}");
                ToolTipService.SetToolTip(item, connection.ErrorMessage ?? connection.SshDestination ?? StatusLabel(connection.State));
                ConnectionPicker.Items.Add(item);
                if (connection.Id == _connectionId)
                    ConnectionPicker.SelectedItem = item;
            }
        }
        finally
        {
            _updatingPicker = false;
        }
    }

    private void ConnectionPicked(object sender, SelectionChangedEventArgs args)
    {
        if (_updatingPicker || ConnectionPicker.SelectedItem is not ComboBoxItem { Tag: string id } || id == _connectionId)
            return;
        _ = RunAsync(async () =>
        {
            if (!_connections.Any(connection => connection.Id == id) || id == _connectionId)
                return;
            _connectionId = id;
            _restoringConnection = false;
            _paneId = null;
            _selectionDismissed = false;
            _openPanes.Clear();
            _collapsedWorkspaces.Clear();
            _connectionError = null;
            PromptText.Text = "";
            _app.QueueSave();
            RenderPicker();
            await RefreshTopologyAsync();
        });
    }

    private void RenderTree(bool themeChanged = false)
    {
        EnsureRowScope();
        _rowOrder.Clear();
        if (_scope is { } scope)
        {
            var filter = FilterBox.Text.Trim();
            var panesByWorkspace = _panes.ToLookup(pane => pane.WorkspaceId);
            foreach (var workspace in _workspaces)
            {
                var panes = panesByWorkspace[workspace.WorkspaceId];
                var matchesWorkspace = filter.Length == 0 || ContainsFilter(filter, workspace.Label, workspace.GitBranch,
                    workspace.Cwd, $"#{workspace.Number}");
                var visiblePanes = matchesWorkspace ? panes : panes.Where(pane =>
                    ContainsFilter(filter, PaneTitle(pane), AgentName(pane), pane.ForegroundCwd, pane.Cwd,
                        pane.AgentStatus, pane.PaneId));
                if (!matchesWorkspace && !visiblePanes.Any())
                    continue;

                bool expanded = filter.Length != 0 || !_collapsedWorkspaces.Contains(workspace.WorkspaceId);
                if (!_workspaceRows.TryGetValue(workspace.WorkspaceId, out var header))
                    _workspaceRows[workspace.WorkspaceId] = header = CreateWorkspaceRow(scope, workspace.WorkspaceId);
                UpdateWorkspaceRow(header, workspace, expanded, themeChanged);
                _rowOrder.Add(header.Root);
                if (!expanded)
                    continue;

                foreach (var pane in visiblePanes)
                {
                    if (!_paneRows.TryGetValue(pane.PaneId, out var row))
                        _paneRows[pane.PaneId] = row = CreatePaneRow(scope, pane.PaneId);
                    UpdatePaneRow(row, pane, themeChanged);
                    _rowOrder.Add(row.Root);
                }
            }
        }
        ApplyRowOrder(WorkspaceTree.Children, _visibleRows, _rowOrder);
    }

    private void EnsureRowScope()
    {
        if (_rowScope == _scope)
            return;
        _rowScope = _scope;
        _workspaceRows.Clear();
        _paneRows.Clear();
        _panePills.Clear();
    }

    private static void ApplyRowOrder(UIElementCollection children, List<UIElement> current, List<UIElement> desired)
    {
        if (current.SequenceEqual(desired))
            return;

        var wanted = desired.ToHashSet();
        for (int i = current.Count - 1; i >= 0; i--)
        {
            if (wanted.Contains(current[i]))
                continue;
            children.RemoveAt(i);
            current.RemoveAt(i);
        }
        for (int i = 0; i < desired.Count; i++)
        {
            var row = desired[i];
            if (i < current.Count && ReferenceEquals(row, current[i]))
                continue;
            int previous = current.IndexOf(row);
            if (previous >= 0)
            {
                children.RemoveAt(previous);
                current.RemoveAt(previous);
            }
            children.Insert(i, row);
            current.Insert(i, row);
        }
    }

    private WorkspaceRowView CreateWorkspaceRow(ConnectionScope scope, string workspaceId)
    {
        var row = Columns(new GridLength(1, GridUnitType.Star), GridLength.Auto);
        row.Margin = new Thickness(0, 6, 0, 0);
        var header = Columns(GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto);
        header.ColumnSpacing = 7;
        var chevron = Icon("", 10);
        AddColumn(header, chevron, 0);
        var labels = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
        var title = CompactText("", 12);
        title.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
        var branch = CompactText("", 11, "TextFillColorSecondaryBrush");
        labels.Children.Add(title);
        labels.Children.Add(branch);
        AddColumn(header, labels, 1);
        var count = CompactText("", 11);
        var countPill = new Border
        {
            CornerRadius = new CornerRadius(7), Padding = new Thickness(6, 1, 6, 1),
            VerticalAlignment = VerticalAlignment.Center, Child = count,
        };
        AddColumn(header, countPill, 2);
        var toggle = RowButton(header);
        toggle.Click += (_, _) =>
        {
            if (!IsCurrent(scope))
                return;
            if (!_collapsedWorkspaces.Add(workspaceId))
                _collapsedWorkspaces.Remove(workspaceId);
            if (FilterBox.Text.Trim().Length != 0)
                FilterBox.Text = "";
            else
                RenderTree();
        };
        AddColumn(row, toggle, 0);

        Task NewTabAsync() => MutateAsync(scope, () => _client.CreateTabAsync(scope.Id, scope.Generation, workspaceId));
        var add = IconButton("", "New tab");
        add.Width = 26;
        add.Height = 26;
        RevealOnInteraction(row, add);
        add.Click += async (_, _) => await NewTabAsync();
        AddColumn(row, add, 1);
        var menu = new MenuFlyout();
        AddMenu(menu, "New Tab", NewTabAsync);
        AddMenu(menu, "Rename Workspace", async () =>
        {
            if (!IsCurrent(scope) || _workspaces.FirstOrDefault(workspace => workspace.WorkspaceId == workspaceId) is not { } workspace)
                return;
            var values = await PromptAsync("Rename workspace", "Name", workspace.Label);
            if (values is { Label.Length: > 0 } result)
                await MutateAsync(scope, () => _client.RenameWorkspaceAsync(scope.Id, scope.Generation, workspaceId, result.Label));
        });
        AddMenu(menu, "Close Workspace", async () =>
        {
            if (IsCurrent(scope) && _workspaces.FirstOrDefault(workspace => workspace.WorkspaceId == workspaceId) is { } workspace &&
                await ConfirmAsync("Close workspace?", $"Close {workspace.Label} and all of its panes?"))
                await MutateAsync(scope, () => _client.CloseWorkspaceAsync(scope.Id, scope.Generation, workspaceId));
        });
        toggle.ContextFlyout = menu;
        return new(row, toggle, add, chevron, title, branch, count, countPill);
    }

    private void UpdateWorkspaceRow(WorkspaceRowView view, WorkspaceInfo workspace, bool expanded, bool themeChanged)
    {
        var previous = view.State;
        if (previous is null || themeChanged)
        {
            view.CountPill.Background = Brush("SubtleFillColorSecondaryBrush");
            view.Branch.Foreground = Brush("TextFillColorSecondaryBrush");
        }
        if (view.Workspace == workspace && previous?.Expanded == expanded)
            return;

        view.Workspace = workspace;
        var state = ($"#{workspace.Number} {workspace.Label}", workspace.GitBranch, workspace.PaneCount, expanded);
        if (previous == state)
            return;

        view.State = state;
        var (title, branch, count, _) = state;
        if (previous?.Title != title || previous?.Expanded != expanded)
            AutomationProperties.SetName(view.Toggle, $"{title}, {(expanded ? "expanded" : "collapsed")}");
        if (previous?.Title != title)
            SetButtonLabel(view.Add, $"New tab in {workspace.Label}");
        if (previous?.Expanded != expanded)
            view.Chevron.Glyph = expanded ? "" : "";
        if (previous?.Count != count)
            SetText(view.Count, count.ToString());
        SetText(view.Title, title);
        SetText(view.Branch, branch ?? "");
        SetVisible(view.Branch, !string.IsNullOrWhiteSpace(branch));
    }

    private PaneRowView CreatePaneRow(ConnectionScope scope, string paneId)
    {
        var layout = Columns(GridLength.Auto, GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto);
        layout.ColumnSpacing = 7;
        var accent = CreateAccent();
        var icon = Icon("", 15);
        var title = CompactText("");
        var subtitle = CompactText("", 11, "TextFillColorSecondaryBrush");
        var labels = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
        labels.Children.Add(title);
        labels.Children.Add(subtitle);
        var dot = StatusDot("");
        AddColumn(layout, accent, 0);
        AddColumn(layout, icon, 1);
        AddColumn(layout, labels, 2);
        AddColumn(layout, dot, 3);
        var button = CreatePaneButton(scope, paneId, layout);
        button.Margin = new Thickness(9, 0, 0, 0);
        var fill = new Border { CornerRadius = new CornerRadius(6), Child = button };
        return new(fill, button, fill, accent, icon, title, subtitle, dot);
    }

    private static Border CreateAccent() => new()
    {
        Width = 3, Height = 16, CornerRadius = new CornerRadius(2),
        VerticalAlignment = VerticalAlignment.Center,
    };

    private Button CreatePaneButton(ConnectionScope scope, string paneId, FrameworkElement content)
    {
        var button = RowButton(content);
        button.Click += async (_, _) => await ChoosePaneAsync(scope, paneId);
        button.ContextFlyout = PaneMenu(scope, paneId);
        return button;
    }

    private void UpdatePaneRow(PaneRowView view, PaneInfo pane, bool themeChanged)
    {
        bool selected = pane.PaneId == _paneId;
        var previous = view.State;
        if (previous is null || previous?.Selected != selected || themeChanged)
        {
            view.Accent.Background = selected ? Brush("AccentFillColorDefaultBrush") : null;
            view.Fill.Background = selected ? Brush("SubtleFillColorSecondaryBrush") : null;
            view.UpdateClose?.Invoke();
        }
        if (view.Dot is { } dot && (previous is null || previous?.Status != pane.AgentStatus || themeChanged))
        {
            dot.Background = StatusBrush(pane.AgentStatus);
            if (previous?.Status != pane.AgentStatus)
                ToolTipService.SetToolTip(dot, StatusLabel(pane.AgentStatus));
        }
        if (themeChanged && view.Subtitle is { } subtitle)
            subtitle.Foreground = Brush("TextFillColorSecondaryBrush");
        if (view.Pane == pane && previous?.Selected == selected)
            return;

        view.Pane = pane;
        var path = view.Subtitle is null ? null : FirstText(pane.ForegroundCwd, pane.Cwd);
        var state = (Title: PaneTitle(pane), Glyph: AgentGlyph(pane), Selected: selected,
            Status: view.Dot is null ? null : pane.AgentStatus, Agent: view.Dot is null ? null : AgentName(pane), Path: path);
        if (previous == state)
            return;

        view.State = state;
        SetText(view.Title, state.Title);
        if (previous?.Glyph != state.Glyph)
            view.Icon.Glyph = state.Glyph;
        if (view.Subtitle is { } details && (previous?.Path != path || previous?.Agent != state.Agent))
            SetText(details, CompactPath(path) ?? state.Agent ?? "");
        if (previous?.Title != state.Title || previous?.Selected != selected || previous?.Status != state.Status)
        {
            var status = state.Status is null ? "" : $", {StatusLabel(state.Status)}";
            AutomationProperties.SetName(view.Choose, $"{state.Title}{status}{(selected ? ", selected" : "")}");
        }
        if (view.Close is { } close && previous?.Title != state.Title)
            SetButtonLabel(close, $"Close {state.Title} tab");
        if (view.Dot is not null && (previous?.Title != state.Title || previous?.Path != path ||
            previous?.Status != state.Status || previous?.Agent != state.Agent))
            ToolTipService.SetToolTip(view.Choose,
                $"{state.Title}\n{state.Agent}{(path is null ? "" : $" \u00b7 {path}")}\n{StatusLabel(state.Status)}");
    }

    private MenuFlyout PaneMenu(ConnectionScope scope, string paneId)
    {
        var menu = new MenuFlyout();
        AddMenu(menu, "Split Vertically", () => MutateAsync(scope,
            () => _client.SplitPaneAsync(scope.Id, scope.Generation, paneId, "right")));
        AddMenu(menu, "Split Horizontally", () => MutateAsync(scope,
            () => _client.SplitPaneAsync(scope.Id, scope.Generation, paneId, "down")));
        AddMenu(menu, "Rename Pane", async () =>
        {
            if (!IsCurrent(scope) || _panes.FirstOrDefault(pane => pane.PaneId == paneId) is not { } pane)
                return;
            var values = await PromptAsync("Rename pane", "Name", pane.Label ?? "");
            if (values is { } result)
                await MutateAsync(scope, () => _client.RenamePaneAsync(scope.Id, scope.Generation, paneId, result.Label));
        });
        AddMenu(menu, "Copy Pane ID", () => WriteClipboardAsync(paneId));
        AddMenu(menu, "Close Pane", async () =>
        {
            if (IsCurrent(scope) && _panes.FirstOrDefault(pane => pane.PaneId == paneId) is { } pane &&
                await ConfirmAsync("Close pane?", $"Close {PaneTitle(pane)}?"))
                await MutateAsync(scope, () => _client.ClosePaneAsync(scope.Id, scope.Generation, paneId));
        });
        return menu;
    }

    private Task MutateAsync(ConnectionScope scope, Func<Task> action) => RunAsync(async () =>
    {
        if (!IsCurrent(scope))
            return;
        await action();
        await RefreshTopologyAsync();
    });

    private Task ChoosePaneAsync(ConnectionScope scope, string paneId) => RunAsync(async () =>
    {
        if (_panes.FirstOrDefault(pane => pane.PaneId == paneId) is { } pane)
            await SelectPaneAsync(scope, pane, focus: true);
    });

    private void RenderPaneStrip(bool themeChanged = false)
    {
        EnsureRowScope();
        _pillOrder.Clear();
        FrameworkElement? selected = null;
        if (_scope is { } scope)
        {
            foreach (var id in _panePills.Keys.Where(id => !_openPanes.Contains(id)).ToArray())
                _panePills.Remove(id);

            foreach (var id in _openPanes)
            {
                if (_panes.FirstOrDefault(pane => pane.PaneId == id) is not { } pane)
                    continue;
                if (!_panePills.TryGetValue(id, out var pill))
                    _panePills[id] = pill = CreatePanePill(scope, id);
                UpdatePaneRow(pill, pane, themeChanged);
                _pillOrder.Add(pill.Root);
                if (id == _paneId)
                    selected = pill.Root;
            }
        }
        ApplyRowOrder(PaneStrip.Children, _visiblePills, _pillOrder);
        if (ReferenceEquals(_selectedPill, selected))
            return;

        _selectedPill = selected;
        if (selected is not null)
        {
            DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () =>
            {
                if (!_closed && ReferenceEquals(_selectedPill, selected))
                    selected.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
            });
        }
    }

    private PaneRowView CreatePanePill(ConnectionScope scope, string id)
    {
        var accent = CreateAccent();
        var icon = Icon("", 13);
        var title = CompactText("", 12);
        title.MaxWidth = 122;
        var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        content.Children.Add(accent);
        content.Children.Add(icon);
        content.Children.Add(title);
        var choose = CreatePaneButton(scope, id, content);
        choose.Height = 30;
        var close = IconButton("", "Close tab");
        close.Width = 24;
        close.Height = 24;
        close.Click += async (_, _) => await ClosePillAsync(scope, id);
        var layout = new StackPanel { Orientation = Orientation.Horizontal };
        layout.Children.Add(choose);
        layout.Children.Add(close);
        var border = new Border { CornerRadius = new CornerRadius(7), Child = layout };
        var updateClose = RevealOnInteraction(layout, close, () => id == _paneId);
        return new(border, choose, border, accent, icon, title, Close: close, UpdateClose: updateClose);
    }

    private static Action RevealOnInteraction(FrameworkElement row, Button button, Func<bool>? alwaysVisible = null)
    {
        bool hovered = false;
        void Update() => button.Opacity = hovered || alwaysVisible?.Invoke() == true ||
            button.FocusState != FocusState.Unfocused ? 1 : 0;
        row.PointerEntered += (_, _) => { hovered = true; Update(); };
        row.PointerExited += (_, _) => { hovered = false; Update(); };
        button.GotFocus += (_, _) => Update();
        button.LostFocus += (_, _) => Update();
        Update();
        return Update;
    }

    private Task ClosePillAsync(ConnectionScope scope, string id) => RunAsync(async () =>
    {
        if (!IsCurrent(scope))
            return;

        _openPanes.Remove(id);
        if (_paneId == id)
        {
            var nextId = _openPanes.LastOrDefault();
            if (_panes.FirstOrDefault(pane => pane.PaneId == nextId) is { } next)
                await SelectPaneAsync(scope, next, focus: true);
            else
            {
                _paneId = null;
                _selectionDismissed = true;
                await DetachAsync();
                _app.QueueSave();
                RenderTree();
                UpdateStatus();
            }
        }
        RenderPaneStrip();
    });

    private static bool ContainsFilter(string filter, params string?[] values) =>
        values.Any(value => value?.Contains(filter, StringComparison.OrdinalIgnoreCase) == true);

    private static string PaneTitle(PaneInfo pane) =>
        FirstText(pane.Label, pane.TerminalTitleStripped, FolderName(pane.ForegroundCwd ?? pane.Cwd), pane.PaneId) ?? "Pane";

    private static string? CompactPath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path))
            return null;
        var trimmed = path.TrimEnd('/', '\\');
        int last = trimmed.LastIndexOfAny(['/', '\\']);
        if (last <= 0)
            return trimmed.Length == 0 ? path : trimmed[(last + 1)..];
        int previous = trimmed.LastIndexOfAny(['/', '\\'], last - 1);
        return trimmed[(previous + 1)..].Replace('\\', '/');
    }

    private static string AgentName(PaneInfo pane) => FirstText(pane.DisplayAgent, pane.Agent) ?? "Shell";

    private static string AgentGlyph(PaneInfo pane) => (pane.Agent ?? AgentName(pane)).ToLowerInvariant() switch
    {
        var name when name.Contains("claude") => "\uE734",
        var name when name.Contains("codex") => "\uE99A",
        var name when name.Contains("cursor") => "\uE7C8",
        _ => "\uE756",
    };

    private static string? FirstText(params string?[] values) => values.FirstOrDefault(value => !string.IsNullOrWhiteSpace(value));

    private static string? FolderName(string? path)
    {
        if (string.IsNullOrWhiteSpace(path))
            return null;
        var trimmed = path.TrimEnd('/', '\\');
        return trimmed[(trimmed.LastIndexOfAny(['/', '\\']) + 1)..];
    }

    private static string StatusLabel(string? status)
    {
        var label = string.IsNullOrWhiteSpace(status) ? "Unknown" : status;
        return char.ToUpperInvariant(label[0]) + label[1..].Replace('_', ' ');
    }

    private Brush Brush(string key)
    {
        if (_brushes.TryGetValue(key, out var brush))
            return brush;
        if (Application.Current.Resources.TryGetValue(key, out var resource) && resource is Brush themeBrush)
            return _brushes[key] = themeBrush;

        bool dark = Shell.ActualTheme == ElementTheme.Dark;
        return _brushes[key] = new SolidColorBrush(key switch
        {
            "AccentFillColorDefaultBrush" => new Windows.UI.ViewManagement.UISettings().GetColorValue(
                dark ? Windows.UI.ViewManagement.UIColorType.AccentLight2 : Windows.UI.ViewManagement.UIColorType.AccentDark1),
            "SystemFillColorCautionBrush" => dark ? Colors.Gold : Colors.DarkGoldenrod,
            "SystemFillColorSuccessBrush" => dark ? Colors.LightGreen : Colors.DarkGreen,
            "SystemFillColorCriticalBrush" => dark ? Colors.Salmon : Colors.Firebrick,
            "SubtleFillColorSecondaryBrush" or "CardBackgroundFillColorDefaultBrush" => Windows.UI.Color.FromArgb(
                20, dark ? (byte)255 : (byte)0, dark ? (byte)255 : (byte)0, dark ? (byte)255 : (byte)0),
            _ => dark ? Colors.LightGray : Colors.DimGray,
        });
    }

    private Brush StatusBrush(string? state) => state switch
    {
        "working" or "running" or "connecting" or "reconnecting" => Brush("AccentFillColorDefaultBrush"),
        "blocked" or "degraded" => Brush("SystemFillColorCautionBrush"),
        "done" or "ready" => Brush("SystemFillColorSuccessBrush"),
        "error" or "offline" => Brush("SystemFillColorCriticalBrush"),
        _ => Brush("TextFillColorTertiaryBrush"),
    };

    private Border StatusDot(string state)
    {
        var dot = new Border
        {
            Width = 8, Height = 8, CornerRadius = new CornerRadius(4),
            Background = StatusBrush(state), VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(1, 0, 2, 0),
        };
        ToolTipService.SetToolTip(dot, StatusLabel(state));
        return dot;
    }

    private TextBlock CompactText(string text, double size = 13, string? brush = null)
    {
        var block = new TextBlock
        {
            Text = text, FontSize = size, TextTrimming = TextTrimming.CharacterEllipsis,
            VerticalAlignment = VerticalAlignment.Center,
        };
        if (brush is not null)
            block.Foreground = Brush(brush);
        return block;
    }

    private static FontIcon Icon(string glyph, double size) =>
        new() { Glyph = glyph, FontSize = size, VerticalAlignment = VerticalAlignment.Center };

    private static Grid Columns(params GridLength[] widths)
    {
        var grid = new Grid();
        foreach (var width in widths)
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = width });
        return grid;
    }

    private static void AddColumn(Grid grid, FrameworkElement element, int column)
    {
        Grid.SetColumn(element, column);
        grid.Children.Add(element);
    }

    private static Button RowButton(FrameworkElement content)
    {
        var button = new Button
        {
            Content = content, CornerRadius = new CornerRadius(6),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Background = new SolidColorBrush(Colors.Transparent),
            BorderThickness = new Thickness(0), Padding = new Thickness(6, 4, 6, 4),
        };
        return button;
    }

    private static Button IconButton(string glyph, string label)
    {
        var button = new Button
        {
            Content = Icon(glyph, 12),
            Style = (Style)Application.Current.Resources["TitleBarIconButtonStyle"],
        };
        SetButtonLabel(button, label);
        return button;
    }

    private static void SetButtonLabel(Button button, string label)
    {
        AutomationProperties.SetName(button, label);
        ToolTipService.SetToolTip(button, label);
    }

    private static void SetText(TextBlock block, string value)
    {
        if (block.Text != value)
            block.Text = value;
    }

    private static void SetVisible(UIElement element, bool visible)
    {
        var value = visible ? Visibility.Visible : Visibility.Collapsed;
        if (element.Visibility != value)
            element.Visibility = value;
    }

    private static void SetEnabled(Control control, bool value)
    {
        if (control.IsEnabled != value)
            control.IsEnabled = value;
    }

    private static void AddMenu(MenuFlyout menu, string label, Func<Task> action)
    {
        var item = new MenuFlyoutItem { Text = label };
        item.Click += async (_, _) => await action();
        menu.Items.Add(item);
    }

    private async Task<(string Label, string? Cwd)?> PromptAsync(string title, string header, string initial = "", bool includeDirectory = false)
    {
        var input = new TextBox { Header = header, Text = initial, MaxLength = 120 };
        var fields = new StackPanel { Spacing = 10 };
        fields.Children.Add(input);
        TextBox? cwd = null;
        if (includeDirectory)
        {
            cwd = new TextBox { Header = "Working directory (optional)", MaxLength = 2048 };
            fields.Children.Add(cwd);
        }
        var dialog = new ContentDialog
        {
            Title = title, Content = fields,
            PrimaryButtonText = includeDirectory ? "Create" : "Save", CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
        };
        if (!await ShowDialogAsync(dialog))
            return null;
        return (input.Text.Trim(), FirstText(cwd?.Text.Trim()));
    }

    private Task<bool> ConfirmAsync(string title, string message) => ShowDialogAsync(new ContentDialog
    {
        Title = title, PrimaryButtonText = "Close", CloseButtonText = "Cancel",
        DefaultButton = ContentDialogButton.Close,
        Content = new TextBlock { Text = message, TextWrapping = TextWrapping.Wrap },
    });

    internal async Task<bool> ShowDialogAsync(ContentDialog dialog)
    {
        if (_activeDialog is not null || _closed || Shell.XamlRoot is not { } root)
            return false;
        dialog.XamlRoot = root;
        _activeDialog = dialog;
        try
        {
            return await dialog.ShowAsync() == ContentDialogResult.Primary;
        }
        catch (InvalidOperationException exception)
        {
            Debug.WriteLine(exception);
            return false;
        }
        finally
        {
            _activeDialog = null;
            RestoreFocus();
        }
    }

    internal void RefreshServers()
    {
        var menu = new MenuFlyout();
        SavedServerButtons.Children.Clear();
        foreach (var server in Settings.Servers)
        {
            var label = UrlRouting.GetDisplayHost(server.Url);
            AddMenu(menu, server.Name, () => ConnectProfileAsync(server));
            var button = new Button { Content = label, Margin = new Thickness(0, 0, 6, 6) };
            ToolTipService.SetToolTip(button, server.Name);
            button.Click += async (_, _) => await ConnectProfileAsync(server);
            SavedServerButtons.Children.Add(button);
        }
        menu.Items.Add(new MenuFlyoutSeparator());
        AddMenu(menu, "Manage servers", () =>
        {
            ShowSettings();
            return Task.CompletedTask;
        });
        ServerSwitcher.Flyout = menu;
        ServerSwitcher.Content = _serverUrl is null ? "Servers" : UrlRouting.GetDisplayHost(_serverUrl);
        if (_settingsOpen)
            SettingsPanel.RefreshServers();
    }

    private void SetQuickAddress(string url)
    {
        _updatingQuickAddress = true;
        QuickServerUrl.Text = url;
        QuickCookie.Password = "";
        QuickCookieExpander.IsExpanded = false;
        _updatingQuickAddress = false;
    }

    private void UpdateStatus()
    {
        if (_closed)
            return;

        var state = _client.State;
        var ready = !_switching && state == BridgeConnectionState.Connected && _attachReady;
        var waiting = _switching || state is BridgeConnectionState.Connecting or BridgeConnectionState.Reconnecting;
        var connection = _connections.FirstOrDefault(candidate => candidate.Id == _connectionId);
        var pane = _panes.FirstOrDefault(candidate => candidate.PaneId == _paneId);
        var workspace = pane is null ? null : _workspaces.FirstOrDefault(candidate => candidate.WorkspaceId == pane.WorkspaceId);
        string stateLabel = _switching ? "Connecting" : state.ToString();
        var principal = FirstText(_client.Principal?.DisplayName, _client.Principal?.UserName);
        SetText(IdentityText, !_switching && principal is not null && state == BridgeConnectionState.Connected
            ? $"{principal} · {stateLabel}" : stateLabel);

        string server = _serverUrl is null ? "Thyra" : UrlRouting.GetDisplayHost(_serverUrl);
        SetText(ServerStatus, $"{server} · {(_switching ? stateLabel : connection?.Label ?? stateLabel)}");
        string latency = !_switching && state == BridgeConnectionState.Connected && _client.LatencyMs is { } milliseconds
            ? $"{milliseconds} ms" : "";
        SetText(LatencyStatus, latency);
        SetVisible(LatencyBadge, latency.Length > 0);
        SetText(PaneStatus, pane is null || (!ready && !_showPreviousFrame) ? ""
            : workspace is null ? PaneTitle(pane) : $"{workspace.Label} / {PaneTitle(pane)}");
        var grid = CurrentGrid();
        SetText(GridStatus, $"{grid.Columns} × {grid.Rows}");
        var font = $"{TerminalView.TerminalFontSize:0.#} px";
        if (!Equals(FontStatus.Content, font))
            FontStatus.Content = font;
        UpdateRendererStatus(TerminalView.RendererSummary);

        SetEnabled(TerminalView, ready && !_settingsOpen);
        SetEnabled(PromptText, ready && !_settingsOpen);
        SetEnabled(PromptSend, ready && !_promptSending && !_settingsOpen);
        SetEnabled(NewWorkspace, !_switching && state == BridgeConnectionState.Connected && _scope is not null);

        SetVisible(ConnectionOverlay, !ready && !(_showPreviousFrame && !waiting && state == BridgeConnectionState.Connected));
        if (ConnectionProgress.IsActive != (!ready && waiting))
            ConnectionProgress.IsActive = !ready && waiting;
        SetVisible(ConnectionProgress, ConnectionProgress.IsActive);
        SetEnabled(QuickConnectButton, !_switching);
        SetText(OverlayTitle, state == BridgeConnectionState.Connected && !_switching
            ? _connectionError is not null ? "Unable to open terminal"
                : connection is not null && !IsReady(connection) ? "Herdr connection unavailable"
                : _panes.Count != 0 ? "Select a pane" : "No panes available"
            : waiting ? "Connecting to Thyra"
                : state == BridgeConnectionState.Error ? "Could not connect" : "Connect to Thyra");
        SetText(OverlayDetails, FirstText(_connectionError, _client.LastError, connection?.ErrorMessage)
            ?? (state == BridgeConnectionState.Connected && !_switching
                ? _panes.Count != 0 ? "Choose a pane in the sidebar." : "Choose a ready Herdr connection or create a workspace."
                : "Enter a Thyra server address or choose a saved server."));
    }

    private void UpdateRendererStatus(string summary)
    {
        if (RendererStatus.Text == summary)
            return;
        RendererStatus.Text = summary;
        ToolTipService.SetToolTip(RendererStatus, summary);
        if (_settingsOpen)
            SettingsPanel.RefreshDiagnostics();
    }

    private TerminalThemePalette ResolvePalette() => TerminalThemePresets.Resolve(Settings.TerminalThemeId, _app.ThemeWatcher.IsDark);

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

        MainSplitView.IsPaneOpen = Settings.SidebarOpen;
        MainSplitView.OpenPaneLength = Math.Clamp(Settings.SidebarWidth, 220, MaxSidebarWidth());
        PromptToggle.IsChecked = Settings.ShowQuickPromptBar;
        QuickPromptBar.Visibility = Settings.ShowQuickPromptBar ? Visibility.Visible : Visibility.Collapsed;
        if (AppWindow.Presenter is OverlappedPresenter presenter)
            presenter.IsAlwaysOnTop = Settings.AlwaysOnTop;

        var palette = ResolvePalette();
        var appearance = (Settings.TerminalFontFamily, Settings.TerminalFontSize,
            Settings.TerminalLineHeight, Settings.TerminalBackgroundOpacity, Settings.TerminalEnableLigatures,
            Settings.TerminalClearType, Settings.TerminalRenderMode);
        bool paletteChanged = _palette != palette;
        if (paletteChanged || _terminalAppearance != appearance)
        {
            _palette = palette;
            _terminalAppearance = appearance;
            TerminalView.ApplyAppearance(palette, appearance.TerminalFontFamily, appearance.TerminalFontSize,
                appearance.TerminalLineHeight, appearance.TerminalBackgroundOpacity, appearance.TerminalEnableLigatures,
                appearance.TerminalClearType, appearance.TerminalRenderMode);
            if (paletteChanged)
            {
                if (_activeTarget is { } target)
                    _ = RunAsync(() => IsCurrent(target) ? AttachAsync(target with { }, focus: false) : Task.CompletedTask);
            }
        }

        if (SchemeSwitcher.Flyout is null || _shownThemeId != Settings.TerminalThemeId)
            RenderSchemeMenu();
        UpdateCaptionColors();
        UpdateStatus();
        if (_settingsOpen)
            SettingsPanel.SyncControls();
    }

    private void RenderSchemeMenu()
    {
        _shownThemeId = Settings.TerminalThemeId;
        var menu = new MenuFlyout();
        AddScheme(menu, "auto", "Follow Windows (Auto)", string.IsNullOrEmpty(Settings.TerminalThemeId) ||
            TerminalThemePresets.All.All(palette => palette.Id != Settings.TerminalThemeId));
        foreach (var palette in TerminalThemePresets.All)
            AddScheme(menu, palette.Id, palette.Name, palette.Id == Settings.TerminalThemeId);
        SchemeSwitcher.Flyout = menu;
    }

    private void AddScheme(MenuFlyout menu, string id, string name, bool isChecked)
    {
        var item = new RadioMenuFlyoutItem { Text = name, GroupName = "TerminalColorScheme", IsChecked = isChecked };
        item.Click += (_, _) =>
        {
            Settings.TerminalThemeId = id;
            _app.SettingsChanged();
        };
        menu.Items.Add(item);
    }

    internal void ShowSettings()
    {
        if (_settingsOpen || _activeDialog is not null)
            return;
        _settingsOpen = true;
        _scroll?.Reset();
        MainSplitView.IsEnabled = false;
        SettingsLayer.Visibility = Visibility.Visible;
        SettingsPanel.Open();
        UpdateStatus();
    }

    internal void HideSettings(bool restoreTerminalFocus = true)
    {
        if (!_settingsOpen || _activeDialog is not null)
            return;
        _settingsOpen = false;
        SettingsPanel.Dismiss();
        SettingsLayer.Visibility = Visibility.Collapsed;
        MainSplitView.IsEnabled = true;
        UpdateStatus();
        if (restoreTerminalFocus)
            RestoreFocus();
    }

    private void RestoreFocus()
    {
        if (_attachReady && _active && !_settingsOpen && _activeDialog is null && !_closed)
            TerminalView.FocusTerminal();
    }

    internal void ReportStatus(string message, InfoBarSeverity severity = InfoBarSeverity.Informational)
    {
        if (_closed)
            return;
        ShellStatus.Message = message;
        ShellStatus.Severity = severity;
        ShellStatus.IsOpen = true;
    }

    private async Task WriteClipboardAsync(string text)
    {
        try
        {
            await NativeClipboardService.WriteTextAsync(text);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            ReportStatus("Could not write to the Windows clipboard.", InfoBarSeverity.Warning);
        }
    }

    private async Task<string?> ReadTerminalClipboardAsync()
    {
        var target = InteractiveTarget();
        if (target is null)
            return null;

        var text = await ReadClipboardAsync();
        return ReferenceEquals(InteractiveTarget(), target) ? text : null;
    }

    private async Task<string?> ReadClipboardAsync()
    {
        try
        {
            return await NativeClipboardService.ReadTextAsync();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            ReportStatus("Could not read the Windows clipboard.", InfoBarSeverity.Warning);
            return null;
        }
    }

    private async Task SendPromptAsync()
    {
        if (_promptSending || InteractiveTarget() is not { } target)
            return;
        var text = PromptText.Text;
        if (string.IsNullOrWhiteSpace(text))
            return;

        _promptSending = true;
        UpdateStatus();
        try
        {
            await RunAsync(async () =>
            {
                if (!ReferenceEquals(InteractiveTarget(), target))
                    return;
                await _client.SendPaneTextAsync(target.Scope.Id, target.Scope.Generation, target.PaneId, text);
                if (!_closed && IsCurrent(target) && PromptText.Text == text)
                    PromptText.Text = "";
            });
        }
        finally
        {
            _promptSending = false;
            UpdateStatus();
        }
    }

    private void PromptKeyDown(object sender, KeyRoutedEventArgs args)
    {
        var shift = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift);
        if (args.Key != VirtualKey.Enter || shift.HasFlag(CoreVirtualKeyStates.Down))
            return;
        args.Handled = true;
        _ = SendPromptAsync();
    }

    private void ShellKeyDown(object sender, KeyRoutedEventArgs args)
    {
        const VirtualKey comma = (VirtualKey)0xBC;
        const VirtualKey backslash = (VirtualKey)0xDC;
        if (_activeDialog is not null)
            return;

        var ctrl = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control).HasFlag(CoreVirtualKeyStates.Down);
        var shift = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift).HasFlag(CoreVirtualKeyStates.Down);
        var alt = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Menu).HasFlag(CoreVirtualKeyStates.Down);

        if (args.Key == VirtualKey.Escape && _settingsOpen)
            HideSettings();
        else if (args.Key == VirtualKey.F11 && !ctrl && !shift && !alt)
            ToggleFullscreen();
        else if (ctrl && !alt && ((!shift && args.Key == backslash) || (shift && args.Key == VirtualKey.B)))
            ToggleSidebar();
        else if (ctrl && !alt && !shift && args.Key == comma)
            ShowSettings();
        else
            return;

        args.Handled = true;
    }

    private async void NewWorkspaceClicked(object sender, RoutedEventArgs args)
    {
        if (_scope is not { } scope)
            return;
        var values = await PromptAsync("New workspace", "Name (optional)", includeDirectory: true);
        if (values is { } result)
            await MutateAsync(scope, () => _client.CreateWorkspaceAsync(scope.Id, scope.Generation,
                FirstText(result.Label), result.Cwd));
    }

    private void ToggleSidebarClicked(object sender, RoutedEventArgs args) => ToggleSidebar();

    private void ToggleSidebar()
    {
        Settings.SidebarOpen = !MainSplitView.IsPaneOpen;
        _app.SettingsChanged();
    }

    private void SidebarDragDelta(object sender, DragDeltaEventArgs args) =>
        MainSplitView.OpenPaneLength = Math.Clamp(MainSplitView.OpenPaneLength + args.HorizontalChange, 220, MaxSidebarWidth());

    private void SidebarDragCompleted(object sender, DragCompletedEventArgs args)
    {
        Settings.SidebarWidth = MainSplitView.OpenPaneLength;
        _app.SettingsChanged();
    }

    private void TogglePrompt(object sender, RoutedEventArgs args)
    {
        Settings.ShowQuickPromptBar = PromptToggle.IsChecked == true;
        _app.SettingsChanged();
        if (Settings.ShowQuickPromptBar && PromptText.IsEnabled)
            PromptText.Focus(FocusState.Programmatic);
        else
            RestoreFocus();
    }

    private void ResetFontClicked(object sender, RoutedEventArgs args)
    {
        Settings.TerminalFontSize = new AppSettings().TerminalFontSize;
        TerminalView.ResetFontZoom();
        _app.SettingsChanged();
        RestoreFocus();
    }

    private void QuickServerUrlChanged(object sender, TextChangedEventArgs args)
    {
        if (!_updatingQuickAddress && QuickCookie is not null)
            QuickCookie.Password = "";
    }

    private void FilterChanged(object sender, TextChangedEventArgs args)
    {
        if (_ready)
            RenderTree();
    }

    private async void QuickConnectClicked(object sender, RoutedEventArgs args) =>
        await ConnectAddressAsync(QuickServerUrl.Text, QuickCookie.Password);
    private async void ReconnectClicked(object sender, RoutedEventArgs args) => await ReconnectAsync();
    private async void SendPromptClicked(object sender, RoutedEventArgs args) => await SendPromptAsync();
    private void RefreshClicked(object sender, RoutedEventArgs args) => RequestRefresh();
    private void FullscreenClicked(object sender, RoutedEventArgs args) => ToggleFullscreen();
    private void SettingsClicked(object sender, RoutedEventArgs args) => ShowSettings();
    private void DismissSettingsTapped(object sender, TappedRoutedEventArgs args) => HideSettings();

    internal void BringToFront()
    {
        if (AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter)
            presenter.Restore();
        if (!AppWindow.IsVisible)
            AppWindow.Show();
        Activate();
        SetForegroundWindow(_hwnd);
    }

    private void WindowActivated(object sender, Microsoft.UI.Xaml.WindowActivatedEventArgs args)
    {
        var wasActive = _active;
        _active = args.WindowActivationState != WindowActivationState.Deactivated;
        if (!_active || !_ready)
            return;
        _app.MarkActive(this);
        if (!wasActive)
        {
            if (!_switching && _client.State == BridgeConnectionState.Disconnected && _operations.IsCompleted)
                _ = ReconnectAsync();
            else if (_client.State == BridgeConnectionState.Connected)
                RequestRefresh();

            if (args.WindowActivationState != WindowActivationState.PointerActivated)
                RestoreFocus();
        }
    }

    private void WindowClosing(AppWindow sender, AppWindowClosingEventArgs args)
    {
        if (_forceClose || !Settings.MinimizeToTray || !_app.Tray.EnsureIcon())
            return;
        args.Cancel = true;
        _active = false;
        AppWindow.Hide();
        _app.QueueSave();
    }

    private async void WindowClosed(object sender, WindowEventArgs args)
    {
        _closed = true;
        ClearAttachment();
        AppWindow.Changed -= WindowChanged;
        if (Shell.XamlRoot is { } root)
            root.Changed -= XamlRootChanged;
        _topologyDebounce.Stop();
        _reconcile.Stop();
        _resize.Stop();
        SettingsPanel.Dismiss();
        _activeDialog?.Hide();
        TerminalView.DisposeTerminal();
        var shutdown = _client.DisposeAsync();
        _app.WindowClosed(this);
        try
        {
            await shutdown;
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    internal void CloseForExit()
    {
        _forceClose = true;
        Close();
    }

    internal void SaveSession()
    {
        Settings.ActiveServerId = _serverId ?? Settings.ActiveServerId;
        Settings.LastConnectionId = _serverId is null ? null : _connectionId;
        Settings.LastPaneId = _serverId is null ? null : _paneId;
        Settings.Window = new WindowPlacementState
        {
            X = _restoreBounds.X, Y = _restoreBounds.Y, Width = _restoreBounds.Width, Height = _restoreBounds.Height,
            IsMaximized = _wasMaximized, HasSavedPosition = true,
        };
    }

    private void XamlRootChanged(XamlRoot sender, XamlRootChangedEventArgs args) => UpdateLayoutMetrics();

    private double MaxSidebarWidth()
    {
        double width = Shell.ActualWidth;
        return width > 0 ? Math.Clamp(width - (width < 540 ? 72 : 300), 220, 440) : 440;
    }

    private void UpdateLayoutMetrics()
    {
        double scale = Shell.XamlRoot?.RasterizationScale ?? 1;
        double inset = AppWindowTitleBar.IsCustomizationSupported() &&
            AppWindow.Presenter.Kind != AppWindowPresenterKind.FullScreen ? AppWindow.TitleBar.RightInset / scale : 0;
        var captionWidth = new GridLength(inset);
        if (CaptionInset.Width != captionWidth)
            CaptionInset.Width = captionWidth;
        SetVisible(CaptionDivider, inset > 0);
        SetVisible(BrandBadge, Shell.ActualWidth >= 600);
        double clientTitleWidth = Shell.ActualWidth - inset;
        SetVisible(TitleReconnect, clientTitleWidth >= 315);
        SetVisible(TitleFullscreen, clientTitleWidth >= 280);
        SetVisible(PromptToggle, clientTitleWidth >= 245);
        SetVisible(SchemeSwitcher, clientTitleWidth >= 210);
        double serverWidth = Math.Clamp(Shell.ActualWidth - inset - (BrandBadge.Visibility == Visibility.Visible ? 315 : 250), 72, 165);
        if (ServerSwitcher.MaxWidth != serverWidth)
            ServerSwitcher.MaxWidth = serverWidth;

        var splitMode = Shell.ActualWidth < 540 ? SplitViewDisplayMode.Overlay : SplitViewDisplayMode.Inline;
        if (MainSplitView.DisplayMode != splitMode)
            MainSplitView.DisplayMode = splitMode;
        SetVisible(SidebarOverlayBackground, splitMode == SplitViewDisplayMode.Overlay);
        double sidebarWidth = Math.Clamp(Settings.SidebarWidth, 220, MaxSidebarWidth());
        if (MainSplitView.OpenPaneLength != sidebarWidth)
            MainSplitView.OpenPaneLength = sidebarWidth;
        double settingsWidth = Math.Min(720, Shell.ActualWidth);
        if (SettingsFrame.Width != settingsWidth)
            SettingsFrame.Width = settingsWidth;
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

    private void WindowChanged(AppWindow sender, AppWindowChangedEventArgs args)
    {
        if (args.DidSizeChange || args.DidPresenterChange)
            UpdateLayoutMetrics();
        if (args.DidPositionChange)
            TerminalView.RefreshDisplay();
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
        if (_ready && (args.DidSizeChange || args.DidPositionChange || args.DidPresenterChange))
            _app.QueueSave();
    }

    private void ToggleFullscreen()
    {
        AppWindow.SetPresenter(AppWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen
            ? AppWindowPresenterKind.Overlapped : AppWindowPresenterKind.FullScreen);
        ApplySettings();
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr window);
}
