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
    private sealed record TerminalHandoff(string OldTerminalId, string NewTerminalId);

    private readonly App _app;
    private readonly ThyraWsClient _client = new();
    private readonly DispatcherQueueTimer _topologyDebounce;
    private readonly DispatcherQueueTimer _reconcile;
    private readonly DispatcherQueueTimer _resize;
    private readonly IntPtr _hwnd;
    private readonly HashSet<string> _collapsedWorkspaces = [];
    private readonly List<string> _openPanes = [];
    private readonly Dictionary<string, TerminalHandoff> _handoffs = [];
    private IReadOnlyList<HerdrConnectionInfo> _connections = [];
    private IReadOnlyList<WorkspaceInfo> _workspaces = [];
    private IReadOnlyList<PaneInfo> _panes = [];
    private ConnectionScope? _scope;
    private long _bridgeSession;
    private TerminalTarget? _attachment;
    private Task _operations = Task.CompletedTask;
    private RectInt32 _restoreBounds;
    private BackdropPreference? _backdrop;
    private TerminalThemePalette? _palette;
    private string? _shownThemeId;
    private (string Family, double Size, double Height, double Opacity)? _terminalAppearance;
    private (int Columns, int Rows) _attachedGrid;
    private string? _serverId;
    private string? _serverUrl;
    private string? _authCookie;
    private string? _connectionId;
    private string? _paneId;
    private string? _connectionError;
    private bool _ready;
    private bool _closed;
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
    private bool? _appliedMouseReporting;
    private bool _promptSending;
    private bool _selectionDismissed;
    private bool _dialogOpen;
    private bool _updatingQuickAddress;
    private bool _wasMaximized;

    internal AppSettings Settings => _app.Settings;
    internal App Host => _app;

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

        _topologyDebounce = StartTimer(250, false, RequestRefresh);
        _reconcile = StartTimer(15_000, true, RequestRefresh);
        _resize = StartTimer(100, false, QueueResize);
        WireProtocol();
        WireTerminal();
        SettingsPanel.Attach(this);

        Shell.Loaded += (_, _) =>
        {
            UpdateLayoutMetrics();
            UpdateStatus();
        };
        Shell.SizeChanged += (_, _) => UpdateLayoutMetrics();
        TitleCenter.SizeChanged += (_, args) => PaneStripScroll.MaxWidth = Math.Max(0, args.NewSize.Width - 68);
        Shell.ActualThemeChanged += (_, _) =>
        {
            UpdateCaptionColors();
            RenderPicker();
            RenderTree();
            RenderPaneStrip();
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
        TerminalView.InputReady += bytes =>
        {
            if (_attachment is { } target && _attachReady && !_switching && !_settingsOpen)
                _ = RunAsync(() => IsCurrent(target)
                    ? _client.SendTerminalInputAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId, bytes)
                    : Task.CompletedTask);
        };
        TerminalView.GridSizeChanged += (_, _) =>
        {
            UpdateStatus();
            _resize.Stop();
            _resize.Start();
        };
        TerminalView.ScrollRequested += delta =>
        {
            if (delta != 0 && _attachment is { } target && _attachReady && !_switching && !_settingsOpen)
                _ = RunAsync(() => IsCurrent(target)
                    ? _client.ScrollTerminalAsync(
                        target.Scope.Id, target.Scope.Generation, target.TerminalId,
                        delta > 0 ? "up" : "down", Math.Abs(delta))
                    : Task.CompletedTask);
        };
        TerminalView.CopyRequested += text => _ = WriteClipboardAsync(text);
        TerminalView.PasteRequested += ReadClipboardAsync;
        TerminalView.Loaded += (_, _) => OnUi(UpdateStatus);
    }

    // Serialize pane changes and input on the UI thread, including the awaits inside each RPC.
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

    private void OnHerdrEvent(string connectionId, string name, System.Text.Json.JsonElement data) => OnUi(ScheduleRefresh);

    private void OnFrame(TerminalFrameData frame) => OnUi(() =>
    {
        if (!Matches(frame.ConnectionId, frame.TerminalId))
            return;

        if (_appliedMouseReporting != frame.MouseReporting)
        {
            _appliedMouseReporting = frame.MouseReporting;
            TerminalView.FeedAnsi(frame.MouseReporting
                ? "\x1b[?1006h\x1b[?1002h"u8
                : "\x1b[?1002l\x1b[?1006l"u8);
        }
        TerminalView.FeedAnsi(frame.AnsiBytes);
    });

    private void OnClipboard(TerminalClipboardInfo clipboard) => OnUi(() =>
    {
        if (_active && !_settingsOpen && _attachReady && Matches(clipboard.ConnectionId, clipboard.TerminalId))
            _ = WriteClipboardAsync(clipboard.Text);
    });

    private void OnTerminalClosed(TerminalClosedInfo closed) => OnUi(() =>
    {
        if (!Matches(closed.ConnectionId, closed.TerminalId) || _attachment is not { } target)
            return;

        ClearAttachment();
        if (closed.Reason == "terminal_replaced" && closed.ReplacementTerminalId is { Length: > 0 } replacement)
        {
            var paneId = closed.PaneId ?? target.PaneId;
            _handoffs[paneId] = new(closed.TerminalId, replacement);
            _ = RunAsync(async () =>
            {
                if (IsCurrent(target.Scope) && _paneId == paneId)
                    await AttachAsync(target with { PaneId = paneId, TerminalId = replacement }, focus: false);
            });
        }
        ScheduleRefresh();
    });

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
            if (_closed || _client.State != BridgeConnectionState.Connected)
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

    private bool Matches(string connectionId, string terminalId) =>
        _attachment is { } target && IsCurrent(target.Scope)
        && target.Scope.Id == connectionId && target.TerminalId == terminalId;

    private bool IsCurrent(ConnectionScope scope) =>
        !_closed && _scope == scope && scope.Session == _bridgeSession && _client.State == BridgeConnectionState.Connected;

    private bool IsCurrent(TerminalTarget target) => _attachReady && ReferenceEquals(_attachment, target) && IsCurrent(target.Scope);

    private async Task SelectPaneAsync(ConnectionScope scope, PaneInfo pane, bool focus)
    {
        if (!IsCurrent(scope))
            return;

        _selectionDismissed = false;
        string terminal = pane.TerminalId;
        if (_handoffs.TryGetValue(pane.PaneId, out var handoff))
        {
            if (terminal == handoff.OldTerminalId)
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
        if (_attachment != target)
            await AttachAsync(target, focus);
        else if (focus && _attachReady)
            await FocusPaneAsync(_attachment!);
    }

    private async Task AttachAsync(TerminalTarget target, bool focus)
    {
        if (!IsCurrent(target.Scope))
            return;

        await DetachAsync();
        if (!IsCurrent(target.Scope))
            return;

        var palette = _palette ?? ResolvePalette();
        var (columns, rows) = CurrentGrid();
        _attachment = target; // The bridge can publish the first frame before acknowledging the attach.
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
            if (ReferenceEquals(_attachment, target) && !_closed)
            {
                _connectionError = exception.Message;
                ClearAttachment();
                UpdateStatus();
            }
            throw;
        }

        if (!ReferenceEquals(_attachment, target) || !IsCurrent(target.Scope))
            return;
        _attachReady = true;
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

    private async Task DetachAsync()
    {
        var old = _attachment;
        if (old is null)
            return;
        ClearAttachment();
        if (!IsCurrent(old.Scope))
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

    private void ClearAttachment()
    {
        if (_attachment is null)
            return;
        _attachment = null;
        _attachReady = false;
        _appliedMouseReporting = null;
        _resize.Stop();
        if (!_closed)
            TerminalView.ResetTerminal();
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
            if (_attachment is not { } target || !IsCurrent(target))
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

    private Task ConnectAsync(string url, string? cookie, string? profileId, bool usesTemporaryCookie = false)
    {
        if (!ServerCookie.TryValidate(url, cookie, out var error))
        {
            ReportStatus(error!, InfoBarSeverity.Warning);
            return Task.CompletedTask;
        }

        return RunAsync(async () =>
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
                await DetachAsync();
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

    private void RenderTree()
    {
        WorkspaceTree.Children.Clear();
        var filter = FilterBox.Text.Trim();
        foreach (var workspace in _workspaces)
        {
            var panes = _panes.Where(pane => pane.WorkspaceId == workspace.WorkspaceId).ToArray();
            var matchesWorkspace = filter.Length == 0 || ContainsFilter(filter, workspace.Label, workspace.GitBranch,
                workspace.Cwd, $"#{workspace.Number}");
            var visiblePanes = matchesWorkspace ? panes : panes.Where(pane =>
                ContainsFilter(filter, PaneTitle(pane), PaneSubtitle(pane), pane.AgentStatus, pane.PaneId)).ToArray();
            if (!matchesWorkspace && visiblePanes.Length == 0)
                continue;

            bool expanded = filter.Length != 0 || !_collapsedWorkspaces.Contains(workspace.WorkspaceId);
            WorkspaceTree.Children.Add(WorkspaceRow(workspace, expanded));
            if (expanded)
            {
                foreach (var pane in visiblePanes)
                    WorkspaceTree.Children.Add(PaneRow(pane));
            }
        }
    }

    private Grid WorkspaceRow(WorkspaceInfo workspace, bool expanded)
    {
        var row = Columns(GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto);
        var header = Columns(GridLength.Auto, GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto);
        header.ColumnSpacing = 6;
        AddColumn(header, Icon(expanded ? "\uE70D" : "\uE76C", 10), 0);
        AddColumn(header, Icon("\uE8B7", 14), 1);
        var labels = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
        var title = CompactText($"#{workspace.Number} {workspace.Label}");
        title.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
        labels.Children.Add(title);
        if (!string.IsNullOrWhiteSpace(workspace.GitBranch))
            labels.Children.Add(CompactText(workspace.GitBranch, 11, "TextFillColorSecondaryBrush"));
        AddColumn(header, labels, 2);
        AddColumn(header, new Border
        {
            Background = Brush("SubtleFillColorSecondaryBrush"),
            CornerRadius = new CornerRadius(6),
            Padding = new Thickness(5, 1, 5, 1),
            VerticalAlignment = VerticalAlignment.Center,
            Child = CompactText(workspace.PaneCount.ToString(), 11),
        }, 3);
        var toggle = RowButton(header, $"#{workspace.Number} {workspace.Label}, {(expanded ? "expanded" : "collapsed")}");
        toggle.Click += (_, _) =>
        {
            if (FilterBox.Text.Trim().Length != 0)
                FilterBox.Text = "";
            if (!_collapsedWorkspaces.Add(workspace.WorkspaceId))
                _collapsedWorkspaces.Remove(workspace.WorkspaceId);
            RenderTree();
        };
        AddColumn(row, toggle, 1);

        if (_scope is { } scope)
        {
            var add = IconButton("\uE710", $"New tab in {workspace.Label}");
            add.Opacity = 0.55;
            row.PointerEntered += (_, _) => add.Opacity = 1;
            row.PointerExited += (_, _) => add.Opacity = 0.55;
            add.Click += async (_, _) => await MutateAsync(scope,
                () => _client.CreateTabAsync(scope.Id, scope.Generation, workspace.WorkspaceId));
            AddColumn(row, add, 2);
            var menu = new MenuFlyout();
            AddMenu(menu, "New Tab", () => MutateAsync(scope,
                () => _client.CreateTabAsync(scope.Id, scope.Generation, workspace.WorkspaceId)));
            AddMenu(menu, "Rename Workspace", async () =>
            {
                var values = await PromptAsync("Rename workspace", "Name", workspace.Label);
                if (values is { Label.Length: > 0 } result)
                    await MutateAsync(scope, () => _client.RenameWorkspaceAsync(scope.Id, scope.Generation, workspace.WorkspaceId, result.Label));
            });
            AddMenu(menu, "Close Workspace", async () =>
            {
                if (await ConfirmAsync("Close workspace?", $"Close {workspace.Label} and all of its panes?"))
                    await MutateAsync(scope, () => _client.CloseWorkspaceAsync(scope.Id, scope.Generation, workspace.WorkspaceId));
            });
            toggle.ContextFlyout = menu;
        }
        return row;
    }

    private FrameworkElement PaneRow(PaneInfo pane)
    {
        bool selected = pane.PaneId == _paneId;
        var layout = Columns(GridLength.Auto, GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto);
        layout.ColumnSpacing = 7;
        AddColumn(layout, new Border
        {
            Width = 3,
            Height = 19,
            Background = selected ? Brush("AccentFillColorDefaultBrush") : new SolidColorBrush(Colors.Transparent),
            CornerRadius = new CornerRadius(2),
            VerticalAlignment = VerticalAlignment.Center,
        }, 0);
        AddColumn(layout, Icon(AgentGlyph(pane), 16), 1);
        var labels = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
        labels.Children.Add(CompactText(PaneTitle(pane)));
        labels.Children.Add(CompactText(PaneSubtitle(pane), 11, "TextFillColorSecondaryBrush"));
        AddColumn(layout, labels, 2);
        AddColumn(layout, StatusDot(pane.AgentStatus), 3);
        var button = RowButton(layout, $"{PaneTitle(pane)}, {StatusLabel(pane.AgentStatus)}{(selected ? ", selected" : "")}");
        button.Margin = new Thickness(12, 0, 0, 0);
        if (selected)
            button.Background = Brush("SubtleFillColorSecondaryBrush");
        ToolTipService.SetToolTip(button, $"{PaneTitle(pane)}\n{PaneSubtitle(pane)}\n{StatusLabel(pane.AgentStatus)}");
        if (_scope is { } scope)
        {
            button.Click += async (_, _) => await ChoosePaneAsync(scope, pane.PaneId);
            button.ContextFlyout = PaneMenu(scope, pane);
        }
        return button;
    }

    private MenuFlyout PaneMenu(ConnectionScope scope, PaneInfo pane)
    {
        var menu = new MenuFlyout();
        AddMenu(menu, "Split Vertically", () => MutateAsync(scope,
            () => _client.SplitPaneAsync(scope.Id, scope.Generation, pane.PaneId, "right")));
        AddMenu(menu, "Split Horizontally", () => MutateAsync(scope,
            () => _client.SplitPaneAsync(scope.Id, scope.Generation, pane.PaneId, "down")));
        AddMenu(menu, "Rename Pane", async () =>
        {
            var values = await PromptAsync("Rename pane", "Name", pane.Label ?? "");
            if (values is { } result)
                await MutateAsync(scope, () => _client.RenamePaneAsync(scope.Id, scope.Generation, pane.PaneId,
                    result.Label));
        });
        AddMenu(menu, "Copy Pane ID", () => WriteClipboardAsync(pane.PaneId));
        AddMenu(menu, "Close Pane", async () =>
        {
            if (await ConfirmAsync("Close pane?", $"Close {PaneTitle(pane)}?"))
                await MutateAsync(scope, () => _client.ClosePaneAsync(scope.Id, scope.Generation, pane.PaneId));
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

    private void RenderPaneStrip()
    {
        PaneStrip.Children.Clear();
        if (_scope is not { } scope)
            return;
        foreach (var id in _openPanes)
        {
            if (_panes.FirstOrDefault(pane => pane.PaneId == id) is not { } pane)
                continue;

            bool selected = id == _paneId;
            var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
            if (selected)
                content.Children.Add(new Border
                {
                    Width = 3, Height = 14, CornerRadius = new CornerRadius(2),
                    Background = Brush("AccentFillColorDefaultBrush"), VerticalAlignment = VerticalAlignment.Center,
                });
            content.Children.Add(Icon(AgentGlyph(pane), 13));
            var label = CompactText(PaneTitle(pane), 12);
            label.MaxWidth = 126;
            content.Children.Add(label);

            var choose = RowButton(content, $"{PaneTitle(pane)}{(selected ? ", selected" : "")}");
            choose.Click += async (_, _) => await ChoosePaneAsync(scope, id);
            choose.ContextFlyout = PaneMenu(scope, pane);
            var close = IconButton("\uE711", $"Close {PaneTitle(pane)} tab");
            close.Width = 26;
            close.Height = 26;
            close.Click += async (_, _) => await ClosePillAsync(scope, id);
            var pill = new StackPanel { Orientation = Orientation.Horizontal };
            pill.Children.Add(choose);
            pill.Children.Add(close);
            PaneStrip.Children.Add(new Border
            {
                CornerRadius = new CornerRadius(6),
                Background = Brush(selected ? "SubtleFillColorSecondaryBrush" : "CardBackgroundFillColorDefaultBrush"),
                Child = pill,
            });
        }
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

    private static string PaneSubtitle(PaneInfo pane)
    {
        var agent = AgentName(pane);
        var path = FirstText(pane.ForegroundCwd, pane.Cwd);
        return path is null ? agent : $"{agent} \u00b7 {path}";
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
        if (Application.Current.Resources.TryGetValue(key, out var resource) && resource is Brush brush)
            return brush;

        bool dark = Shell.ActualTheme == ElementTheme.Dark;
        return new SolidColorBrush(key switch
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

    private Border StatusDot(string state)
    {
        var color = state switch
        {
            "working" or "running" or "connecting" or "reconnecting" => Brush("AccentFillColorDefaultBrush"),
            "blocked" or "degraded" => Brush("SystemFillColorCautionBrush"),
            "done" or "ready" => Brush("SystemFillColorSuccessBrush"),
            "error" or "offline" => Brush("SystemFillColorCriticalBrush"),
            _ => Brush("TextFillColorTertiaryBrush"),
        };
        var dot = new Border
        {
            Width = 7, Height = 7, CornerRadius = new CornerRadius(4),
            Background = color, VerticalAlignment = VerticalAlignment.Center,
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

    private Button RowButton(FrameworkElement content, string name)
    {
        var button = new Button
        {
            Content = content, CornerRadius = new CornerRadius(6),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Background = new SolidColorBrush(Colors.Transparent),
            BorderThickness = new Thickness(0), Padding = new Thickness(6, 4, 6, 4),
        };
        AutomationProperties.SetName(button, name);
        return button;
    }

    private static Button IconButton(string glyph, string label)
    {
        var button = new Button
        {
            Content = Icon(glyph, 12),
            Style = (Style)Application.Current.Resources["TitleBarIconButtonStyle"],
        };
        AutomationProperties.SetName(button, label);
        ToolTipService.SetToolTip(button, label);
        return button;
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
            Title = title, Content = fields, XamlRoot = Shell.XamlRoot,
            PrimaryButtonText = includeDirectory ? "Create" : "Save", CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
        };
        if (!await ShowDialogAsync(dialog))
            return null;
        return (input.Text.Trim(), FirstText(cwd?.Text.Trim()));
    }

    private Task<bool> ConfirmAsync(string title, string message) => ShowDialogAsync(new ContentDialog
    {
        Title = title, XamlRoot = Shell.XamlRoot, PrimaryButtonText = "Close", CloseButtonText = "Cancel",
        DefaultButton = ContentDialogButton.Close,
        Content = new TextBlock { Text = message, TextWrapping = TextWrapping.Wrap },
    });

    private async Task<bool> ShowDialogAsync(ContentDialog dialog)
    {
        if (_dialogOpen || _closed)
            return false;
        _dialogOpen = true;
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
            _dialogOpen = false;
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
        var pane = ready ? _panes.FirstOrDefault(candidate => candidate.PaneId == _paneId) : null;
        var workspace = pane is null ? null : _workspaces.FirstOrDefault(candidate => candidate.WorkspaceId == pane.WorkspaceId);
        string stateLabel = _switching ? "Connecting" : state.ToString();
        var principal = FirstText(_client.Principal?.DisplayName, _client.Principal?.UserName);
        string latency = _client.LatencyMs is { } latencyMs && state == BridgeConnectionState.Connected ? $"{latencyMs} ms" : "";
        IdentityText.Text = principal is null || state != BridgeConnectionState.Connected
            ? stateLabel : $"{principal} \u00b7 {FirstText(latency, stateLabel)}";

        string server = _serverUrl is null ? "Thyra" : UrlRouting.GetDisplayHost(_serverUrl);
        ServerStatus.Text = $"{server} \u00b7 {connection?.Label ?? stateLabel}";
        LatencyStatus.Text = latency;
        PaneStatus.Text = pane is null ? "" : $"{workspace?.Label} / {PaneTitle(pane)} \u00b7 {StatusLabel(pane.AgentStatus)}";
        var grid = CurrentGrid();
        GridStatus.Text = $"{grid.Columns} \u00d7 {grid.Rows}";
        FontStatus.Content = $"{Settings.TerminalFontSize:0.#} pt";
        RendererStatus.Text = TerminalView.RendererSummary;
        ToolTipService.SetToolTip(RendererStatus, RendererStatus.Text);

        TerminalView.IsEnabled = ready && !_settingsOpen;
        PromptText.IsEnabled = ready && !_settingsOpen;
        PromptSend.IsEnabled = ready && !_promptSending && !_settingsOpen;
        NewWorkspace.IsEnabled = !_switching && state == BridgeConnectionState.Connected && _scope is not null;

        ConnectionOverlay.Visibility = ready ? Visibility.Collapsed : Visibility.Visible;
        ConnectionProgress.IsActive = !ready && waiting;
        ConnectionProgress.Visibility = ConnectionProgress.IsActive ? Visibility.Visible : Visibility.Collapsed;
        QuickConnectButton.IsEnabled = !_switching;
        OverlayTitle.Text = state == BridgeConnectionState.Connected && !_switching
            ? _connectionError is not null ? "Unable to open terminal"
                : connection is not null && !IsReady(connection) ? "Herdr connection unavailable"
                : _panes.Count != 0 ? "Select a pane" : "No panes available"
            : waiting ? "Connecting to Thyra"
                : state == BridgeConnectionState.Error ? "Could not connect" : "Connect to Thyra";
        OverlayDetails.Text = FirstText(_connectionError, _client.LastError, connection?.ErrorMessage)
            ?? (state == BridgeConnectionState.Connected && !_switching
                ? _panes.Count != 0 ? "Choose a pane in the sidebar." : "Choose a ready Herdr connection or create a workspace."
                : "Enter a Thyra server address or choose a saved server.");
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
        MainSplitView.OpenPaneLength = Math.Clamp(Settings.SidebarWidth, 220, 440);
        PromptToggle.IsChecked = Settings.ShowQuickPromptBar;
        QuickPromptBar.Visibility = Settings.ShowQuickPromptBar ? Visibility.Visible : Visibility.Collapsed;
        if (AppWindow.Presenter is OverlappedPresenter presenter)
            presenter.IsAlwaysOnTop = Settings.AlwaysOnTop;

        var palette = ResolvePalette();
        var appearance = (Settings.TerminalFontFamily, Settings.TerminalFontSize,
            Settings.TerminalLineHeight, Settings.TerminalBackgroundOpacity);
        bool paletteChanged = _palette != palette;
        if (paletteChanged || _terminalAppearance != appearance)
        {
            _palette = palette;
            _terminalAppearance = appearance;
            TerminalView.ApplyAppearance(palette, appearance.TerminalFontFamily, appearance.TerminalFontSize,
                appearance.TerminalLineHeight, appearance.TerminalBackgroundOpacity);
            if (paletteChanged)
            {
                if (_attachment is { } target)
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
        if (_settingsOpen)
            return;
        _settingsOpen = true;
        MainSplitView.IsEnabled = false;
        SettingsLayer.Visibility = Visibility.Visible;
        SettingsPanel.Open();
        UpdateStatus();
    }

    internal void HideSettings(bool restoreTerminalFocus = true)
    {
        if (!_settingsOpen)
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
        if (_attachReady && _active && !_settingsOpen && !_dialogOpen && !_closed)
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
        if (_promptSending || _attachment is not { } target || !_attachReady)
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
                if (!IsCurrent(target))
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
        if (args.Key == VirtualKey.F11)
        {
            var ctrl = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control).HasFlag(CoreVirtualKeyStates.Down);
            var shift = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift).HasFlag(CoreVirtualKeyStates.Down);
            var alt = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Menu).HasFlag(CoreVirtualKeyStates.Down);
            if (!ctrl && !shift && !alt)
            {
                args.Handled = true;
                ToggleFullscreen();
            }
        }
        else if (args.Key == VirtualKey.Escape && _settingsOpen)
        {
            args.Handled = true;
            HideSettings();
        }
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

    private void ToggleSidebar(object sender, RoutedEventArgs args)
    {
        Settings.SidebarOpen = !MainSplitView.IsPaneOpen;
        _app.SettingsChanged();
    }

    private void SidebarDragDelta(object sender, DragDeltaEventArgs args) =>
        MainSplitView.OpenPaneLength = Math.Clamp(MainSplitView.OpenPaneLength + args.HorizontalChange, 220, 440);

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
        _topologyDebounce.Stop();
        _reconcile.Stop();
        _resize.Stop();
        SettingsPanel.Dismiss();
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

    private void UpdateLayoutMetrics()
    {
        double scale = Shell.XamlRoot?.RasterizationScale ?? 1;
        double inset = AppWindowTitleBar.IsCustomizationSupported() &&
            AppWindow.Presenter.Kind != AppWindowPresenterKind.FullScreen ? AppWindow.TitleBar.RightInset / scale : 0;
        CaptionInset.Width = new GridLength(inset);
        SettingsFrame.Width = Math.Min(720, Shell.ActualWidth);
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
