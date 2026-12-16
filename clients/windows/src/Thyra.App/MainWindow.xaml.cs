using Wire = Thyra.Core.Protocol.Generated;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Composition.SystemBackdrops;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Input;
using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Animation;
using Thyra.App.Services;
using Thyra.App.Terminal;
using Thyra.App.UI;
using Thyra.Core.Models;
using Thyra.Core.Protocol;
using Thyra.Core.Services;
using Thyra.Core.Terminal;
using Thyra.Core.Themes;
using Windows.ApplicationModel.DataTransfer;
using Windows.Graphics;
using Windows.Graphics.Imaging;
using Windows.Storage;
using Windows.Storage.Streams;
using Windows.UI;
using Windows.UI.Core;
using Ellipse = Microsoft.UI.Xaml.Shapes.Ellipse;
using Run = Microsoft.UI.Xaml.Documents.Run;
using VirtualKey = Windows.System.VirtualKey;

namespace Thyra.App;

public sealed partial class MainWindow : Window
{
    private sealed record ConnectionScope(string Id, int Generation, long Session);
    private sealed record TerminalTarget(ConnectionScope Scope, string PaneId, string TerminalId);
    private sealed record TerminalHandoff(HashSet<string> ReplacedIds, string NewTerminalId);

    // An attached terminal (live or paused on the server) and a replay of its screen. The replay is the
    // last full frame plus every delta after it, mirroring the client's frame assembler for that terminal.
    // Guarded by _frameGate: frames arrive on the transport thread.
    private sealed class WarmTerminalEntry(TerminalTarget target)
    {
        private const int MaxReplayBytes = 2 * 1024 * 1024;
        private static ReadOnlySpan<byte> FullFrameHead => "\x1b[0m\x1b[H\x1b[2J"u8;

        private MemoryStream _replay = new();
        private bool _hasReplay;

        public TerminalTarget Target { get; } = target;
        public Wire.TerminalHistoryViewport? LastHistory { get; private set; }
        public string? LastLinkFrame { get; private set; }
        public (int Cols, int Rows) Grid { get; set; }
        public DateTime LastUsedUtc { get; set; } = DateTime.UtcNow;
        public bool ResyncRequested { get; set; }
        public byte[]? LastFrameAnsi => _hasReplay ? _replay.ToArray() : null;

        public bool Matches(TerminalFrameData frame) =>
            Target.Scope.Id == frame.ConnectionId && Target.Scope.Generation == frame.ConnectionGeneration;

        // Returns false when the replay outgrew its budget and only a full frame can rebuild it.
        public bool Record(byte[] ansi, Wire.TerminalHistoryViewport? history, string? linkFrame)
        {
            LastHistory = history;
            LastLinkFrame = linkFrame;
            if (ansi.AsSpan().StartsWith(FullFrameHead))
            {
                if (_replay.Capacity > MaxReplayBytes / 4)
                    _replay = new MemoryStream(ansi.Length);
                else
                    _replay.SetLength(0);
                _hasReplay = true;
                ResyncRequested = false;
            }
            else if (!_hasReplay || ansi.Length == 0)
            {
                return true;
            }

            if (_replay.Length + ansi.Length > MaxReplayBytes)
            {
                _replay = new MemoryStream();
                _hasReplay = false;
                return false;
            }
            _replay.Write(ansi);
            return true;
        }
    }

    // A terminal streaming live into a visible split pane. Membership in _attachedPanes and the fields read by
    // OnFrame (Terminal, PendingReset, PrefetchCts, PrefetchedHistoryKey) change only under _frameGate.
    private sealed class AttachedPaneState(TerminalTarget target)
    {
        public TerminalTarget Target { get; } = target;
        public GpuTerminalControl? Terminal { get; set; }
        public TerminalScrollCoalescer? Scroll { get; set; }
        public CancellationTokenSource? InputCts { get; set; }
        public CancellationTokenSource? PrefetchCts { get; set; }
        public (string ConnectionId, int Generation, string PaneId, long Revision)? PrefetchedHistoryKey { get; set; }
        public (int Cols, int Rows) Grid { get; set; }
        public bool PendingReset { get; set; }
        public bool Ready { get; set; }
        public bool NeedsResync { get; set; }
        public int AppliedMinFrameIntervalMs { get; set; }

        public bool Matches(TerminalFrameData frame) =>
            Target.Scope.Id == frame.ConnectionId && Target.TerminalId == frame.TerminalId
            && Target.Scope.Generation == frame.ConnectionGeneration;
    }

    private sealed class InlineRenameSession(
        ConnectionScope scope, string paneId, Grid host, TextBlock title, TextBox editor, string original)
    {
        public ConnectionScope Scope { get; } = scope;
        public string PaneId { get; } = paneId;
        public Grid Host { get; } = host;
        public TextBlock Title { get; } = title;
        public TextBox Editor { get; } = editor;
        public string Original { get; } = original;
        public bool Finished { get; set; }
    }

    private sealed record WorkspaceRowView(
        Grid Root,
        Button Toggle,
        Button Add,
        FontIcon Chevron,
        TextBlock Title,
        Run TitleRun,
        Run NumberRun,
        Border BranchPill,
        FontIcon BranchIcon,
        TextBlock BranchText,
        LiveStatusDot RollupDot,
        TextBlock Count)
    {
        public WorkspaceInfo? Workspace { get; set; }
        public (string Label, int Number, string? Branch, int Count, bool Expanded, AgentStatusKind Rollup, bool IsDark)? State { get; set; }
    }

    private sealed record PaneRowView(
        Border Root,
        Grid Host,
        Button Choose,
        Border Accent,
        AgentAvatarBadge Avatar,
        TextBlock Title,
        Ellipse UnreadDot,
        PaneStatusLine StatusLine,
        Button Close)
    {
        public PaneInfo? Pane { get; set; }
        public AgentKind Kind { get; set; } = AgentKind.Shell;
        public bool Selected { get; set; }
        public bool Hovered { get; set; }
        public (string Title, AgentKind Kind, AgentStatusKind StatusKind, string? RawStatus, bool Selected, string AgentLabel, string? Path, bool IsAgent, bool IsDark, ProgramCategory UnreadReason)? State { get; set; }
    }

    private sealed record PaneTabView(
        Border Root,
        Grid Host,
        Button Choose,
        Border BottomIndicator,
        AgentAvatarBadge Avatar,
        TextBlock Title,
        Button Close,
        Action UpdateClose)
    {
        public PaneInfo? Pane { get; set; }
        public AgentKind Kind { get; set; } = AgentKind.Shell;
        public bool Selected { get; set; }
        public bool Hovered { get; set; }
        public (string Title, AgentKind Kind, AgentStatusKind StatusKind, string? RawStatus, bool Selected, bool IsDark)? State { get; set; }
    }

    private enum ControlAction { None, TakeControl, DisplayHere, ViewOnly }
    private enum VoiceUiState { Idle, Recording, Transcribing, Draft, Error }

    private const int MaxWarmTerminals = 12;
    private const int MaxPastedImages = 10;
    private const string ParticipantColor = "#3B82F6";
    private const double InspectorWidth = 340;
    private const double VoiceLevelTrackWidth = 72;
    private static readonly HashSet<string> ImageFileTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
    };

    private readonly App _app;
    private readonly ThyraWsClient _client = new();
    private readonly Dictionary<string, WarmTerminalEntry> _warmTerminals = new(StringComparer.Ordinal);
    private readonly Dictionary<string, AttachedPaneState> _attachedPanes = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Wire.PaneLayout> _layouts = new(StringComparer.Ordinal);
    private readonly DispatcherQueueTimer _topologyDebounce;
    private readonly DispatcherQueueTimer _reconcile;
    private readonly DispatcherQueueTimer _resize;
    private readonly IntPtr _hwnd;
    private readonly HashSet<string> _collapsedWorkspaces = [];
    private readonly List<string> _openPanes = [];
    private readonly Dictionary<string, TerminalHandoff> _handoffs = [];
    private readonly Dictionary<string, WorkspaceRowView> _workspaceRows = [];
    private readonly Dictionary<string, PaneRowView> _paneRows = [];
    private readonly Dictionary<string, PaneTabView> _panePills = [];
    private readonly List<UIElement> _visibleRows = [];
    private readonly List<UIElement> _visiblePills = [];
    private readonly List<UIElement> _rowOrder = [];
    private readonly List<UIElement> _pillOrder = [];
    private readonly Dictionary<string, Brush> _brushes = [];
    private readonly UnreadCompletionTracker _unreadTracker = new();
    private FrameworkElement? _selectedPill;
    private ConnectionScope? _rowScope;
    private IReadOnlyList<HerdrConnectionInfo> _connections = [];
    private IReadOnlyList<WorkspaceInfo> _workspaces = [];
    private IReadOnlyList<PaneInfo> _panes = [];
    private ConnectionScope? _scope;
    private Wire.PaneLayout? _currentLayout;
    private InlineRenameSession? _rename;
    private long _bridgeSession;
    private readonly object _frameGate = new();
    private bool _showPreviousFrame;
    private int _creatingTabs;
    private NetworkQualitySnapshot _networkQuality;
    private AgentStatusKind? _statusFilter;
    private int _pendingServerSwitches;
    private Task _operations = Task.CompletedTask;
    private RectInt32 _restoreBounds;
    private BackdropPreference? _backdrop;
    private TerminalThemePalette? _palette;
    private string? _shownThemeId;
    private (string Family, double Size, double Height, double Opacity, bool Ligatures, bool ClearType, TerminalRenderMode Mode)? _terminalAppearance;
    private string _rendererSummary = "Renderer starting";
    private string? _footerTooltip;
    private bool? _paneHostEnabled;
    private bool _showSplitTools = true;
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
    private bool _promptSending;
    private readonly Dictionary<TerminalTarget, int> _promptUploads = new();

    private bool _selectionDismissed;
    private ContentDialog? _activeDialog;
    private bool _updatingQuickAddress;
    private bool _wasMaximized;

    // Pane control: who types into and who sizes each pane, shared with every other client.
    private readonly string _participantId = $"win-{Guid.NewGuid():N}"[..16];
    private readonly string _deviceDisplayName = Environment.MachineName;
    private readonly Dictionary<string, bool> _paneViewModes = new(StringComparer.Ordinal);
    private readonly HashSet<string> _resizeDeferred = new(StringComparer.Ordinal);
    private readonly DispatcherQueueTimer _presenceTimer;
    private readonly DispatcherQueueTimer _typingIdle;
    private readonly DispatcherQueueTimer _controlCountdown;
    private readonly DispatcherQueueTimer _hintDismiss;
    private BridgeIdentityInfo? _bridgeIdentity;
    private CollaborationSnapshotInfo? _collabSnapshot;
    private PaneControlAccess _currentControlAccess = PaneControlEvaluator.Evaluate(null, null, "", false, null, 0);
    private ControlAction _controlAction;
    private (bool Primary, bool IsDark)? _controlActionStyle;
    private string? _controlTooltip;
    private string? _controlActionTooltip;
    private string? _presencePaneId;
    private string? _controlHint;
    private bool _collaborationUnsupported;
    private bool _controlClaimInFlight;
    private bool _presenceInFlight;
    private bool _presencePending;
    private bool _typing;
    private bool _showControlCluster = true;
    private bool _compactControlBadge;
    private long _lastTypingPresenceMs;
    private long _lastControlHintMs;
    // Input waits behind a takeover or paste so the bridge sees it in typing order.
    private Task _inputBarrier = Task.CompletedTask;

    // Voice input.
    private readonly VoiceRecorderService _voiceRecorder = new();
    private readonly DispatcherQueueTimer _voiceDurationTimer;
    private VoiceStatusInfo? _voiceStatus;
    private VoiceUiState _voiceState;
    private CancellationTokenSource? _voiceCts;
    private string? _voiceDraftText;
    private string? _voiceButtonTooltip;
    private Storyboard? _voicePulse;
    private double _voiceLevel;
    private double _voicePendingLevel;
    private int _voiceLevelQueued;

    // Workspace inspector.
    private readonly WorkspaceInspectorPanel _inspectorPanel = new();
    private (string? ScopeId, string? WorkspaceId, string? Label, string? Branch, string? Cwd)? _inspectorKey;
    private bool _inspectorOpen;
    private bool _inspectorRichPreview;

    private bool Viewing(string paneId) => _paneViewModes.GetValueOrDefault(paneId, Settings.ViewTerminalsByDefault);
    private bool LocalViewOnly => _paneId is { } paneId && Viewing(paneId);
    private string ParticipantId => _client.ParticipantId is { Length: > 0 } assigned ? assigned : _participantId;

    internal AppSettings Settings => _app.Settings;
    internal App Host => _app;

    internal string TerminalDiagnostics
    {
        get
        {
            var summary = ActiveTerminal()?.DiagnosticsSummary ?? _rendererSummary;
            int visible = PaneHost.VisiblePaneIds.Count;
            return visible > 1 ? $"{summary} \u00b7 {visible} split panes" : summary;
        }
    }

    internal string NetworkDiagnostics
    {
        get
        {
            var state = _client.State;
            var deflate = _networkQuality.CompressionEnabled ? "on" : "off";
            if (_switching || state != BridgeConnectionState.Connected)
                return $"{(_switching ? "Connecting" : state.ToString())} \u00b7 permessage-deflate {deflate}";

            var rtt = _networkQuality.RttMs ?? _client.LatencyMs;
            var rttText = rtt is { } ms ? $"{ms} ms" : "measuring";
            var jitterText = _networkQuality.JitterMs is { } jitter ? $" \u00b7 Jitter {jitter} ms" : "";
            int applied = ActiveAttachment()?.AppliedMinFrameIntervalMs ?? 0;
            var intervalMs = applied > 0 ? applied : _networkQuality.RecommendedMinFrameIntervalMs;
            var intervalText = intervalMs > 0 ? $"{intervalMs} ms (weak-net pacing)" : "0 ms (live)";
            return $"{_networkQuality.Tier} \u00b7 RTT {rttText}{jitterText} \u00b7 permessage-deflate {deflate} \u00b7 Frame interval {intervalText}";
        }
    }

    private bool IsDarkTheme => Shell.ActualTheme == ElementTheme.Dark
        || (Shell.ActualTheme == ElementTheme.Default && _app.ThemeWatcher.IsDark);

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
        _presenceTimer = StartTimer((int)ThyraWsClient.PresenceHeartbeatInterval.TotalMilliseconds, false, QueuePresence);
        _presenceTimer.IsRepeating = true;
        _typingIdle = StartTimer((int)ThyraWsClient.TypingIdleTimeout.TotalMilliseconds, false, OnTypingIdle);
        _controlCountdown = StartTimer(1000, false, () => RefreshPaneControlState());
        _controlCountdown.IsRepeating = true;
        _hintDismiss = StartTimer(2600, false, DismissControlHint);
        _voiceDurationTimer = StartTimer(100, false, UpdateVoiceRecordingText);
        _voiceDurationTimer.IsRepeating = true;
        _networkQuality = _client.NetworkQuality;
        WireProtocol();
        WireTerminal();
        WireVoice();
        WireInspector();
        SettingsPanel.Attach(this);

        Shell.Loaded += (_, _) =>
        {
            Shell.XamlRoot.Changed += XamlRootChanged;
            UpdateLayoutMetrics();
            RenderAgentSummary(themeChanged: true);
            UpdateStatus(themeChanged: true);
        };
        Shell.SizeChanged += (_, _) => UpdateLayoutMetrics();
        TitleCenter.SizeChanged += (_, args) =>
            PaneStripScroll.MaxWidth = Math.Max(0, args.NewSize.Width - (args.NewSize.Width < 160 ? 40 : 68));
        MainSplitView.PaneClosed += (_, _) =>
        {
            UpdateTitleBarChrome();
            if (Settings.SidebarOpen && !MainSplitView.IsPaneOpen)
            {
                Settings.SidebarOpen = false;
                _app.QueueSave();
            }
        };
        MainSplitView.PaneOpened += (_, _) => UpdateTitleBarChrome();
        Shell.ActualThemeChanged += (_, _) =>
        {
            _brushes.Clear();
            UpdateCaptionColors();
            RenderPicker();
            RenderAgentSummary(themeChanged: true);
            RenderTree(themeChanged: true);
            RenderPaneStrip(themeChanged: true);
            UpdateStatus(themeChanged: true);
            if (_scope is { } scope && _currentLayout is not null)
                _ = RunAsync(() => ShowPanesAsync(scope, _currentLayout, focus: false));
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
        SyncInspectorServerContext();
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
        _client.LatencyUpdated += _ => OnUi(UpdateNetworkQualityStatus);
        _client.NetworkQualityChanged += OnNetworkQualityChanged;
        _client.HerdrEventReceived += OnHerdrEvent;
        _client.TerminalFrameReceived += OnFrame;
        _client.TerminalClipboardReceived += OnClipboard;
        _client.TerminalClosed += OnTerminalClosed;
        _client.HelloReceived += OnHello;
        _client.BridgeIdentityReceived += OnBridgeIdentity;
        _client.CollaborationSnapshotReceived += OnCollaborationSnapshot;
        _client.DisplayOwnersReceived += OnDisplayOwners;
    }

    private void WireTerminal()
    {
        PaneHost.AcceptsInput = paneId => InteractiveTarget(paneId) is not null;
        PaneHost.PaneInputReady += OnPaneInputReady;
        PaneHost.PanePasteTextReady += OnPanePasteTextReady;
        PaneHost.PaneGridSizeChanged += (_, _, _) =>
        {
            UpdateStatus();
            _resize.Stop();
            _resize.Start();
        };
        PaneHost.PaneScrollRequested += (paneId, delta) =>
        {
            if (InteractiveTarget(paneId) is { } target)
                AttachmentFor(target)?.Scroll?.Enqueue(delta);
        };
        PaneHost.PaneScrolledFromBottomChanged += (paneId, lines) => OnUi(() =>
        {
            if (paneId == _paneId)
                UpdateScrollbackBadge(lines);
        });
        PaneHost.RendererSummaryChanged += summary => OnUi(() => UpdateRendererStatus(summary));
        PaneHost.FontZoomChanged += () => UpdateStatus();
        PaneHost.PaneCopyRequested += (paneId, text) => _ = WriteClipboardAsync(text);
        PaneHost.PanePasteRequested += ReadTerminalClipboardAsync;
        PaneHost.PaneFilesDropped += PasteDroppedFilesAsync;
        PaneHost.ResolveUpstreamLinkAsync = ResolveUpstreamLinkAsync;
        PaneHost.ResolveWorkspaceFileAsync = ResolveWorkspaceFileAsync;
        PaneHost.PaneLinkActivated += OnPaneLinkActivated;
        PaneHost.PaneFocused += OnPaneFocused;
        PaneHost.SplitResizeRequested += OnSplitResizeRequested;
        PaneHost.Loaded += (_, _) => OnUi(() => UpdateStatus());
        PromptText.Paste += PromptTextPaste;
    }

    private TerminalTarget? InteractiveTarget() => _paneId is { } paneId ? InteractiveTarget(paneId) : null;

    private TerminalTarget? InteractiveTarget(string paneId)
    {
        if (_settingsOpen || _activeDialog is not null || _pendingServerSwitches != 0)
            return null;
        var state = AttachmentForPane(paneId);
        return state is { Ready: true, PendingReset: false } && state.Target.Scope.Id == _connectionId
            && IsCurrent(state.Target.Scope) ? state.Target : null;
    }

    private AttachedPaneState? AttachmentFor(TerminalTarget target)
    {
        lock (_frameGate)
            return _attachedPanes.TryGetValue(target.TerminalId, out var state) && state.Target == target ? state : null;
    }

    private AttachedPaneState? AttachmentForPane(string? paneId)
    {
        if (paneId is null)
            return null;
        lock (_frameGate)
        {
            foreach (var state in _attachedPanes.Values)
            {
                if (state.Target.PaneId == paneId)
                    return state;
            }
        }
        return null;
    }

    private AttachedPaneState? ActiveAttachment() => AttachmentForPane(_paneId);

    private bool ActiveReady => ActiveAttachment() is { Ready: true };

    private AttachedPaneState[] AttachedSnapshot()
    {
        lock (_frameGate)
            return [.. _attachedPanes.Values];
    }

    private GpuTerminalControl? ActiveTerminal() =>
        (_paneId is { } paneId ? PaneHost.GetTerminal(paneId) : null) ?? PaneHost.ActiveTerminal;

    private bool IsPaneVisible(string paneId) => PaneHost.VisiblePaneIds.Contains(paneId);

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

    private void OnPaneInputReady(string paneId, byte[] bytes)
    {
        if (InteractiveTarget(paneId) is not { } target || AttachmentFor(target)?.InputCts is not { } input
            || !PrepareInput(paneId, "type"))
            return;
        if (_inputBarrier.IsCompleted)
            _ = SendInputAsync(target, bytes, input.Token);
        else
            _inputBarrier = SendInputAfterAsync(_inputBarrier, target, bytes, input.Token);
    }

    // Herdr brackets pasted text itself whenever the pane's program asked for bracketed paste.
    private void OnPanePasteTextReady(string paneId, string text)
    {
        if (string.IsNullOrEmpty(text) || InteractiveTarget(paneId) is not { } target || !PrepareInput(paneId, "paste"))
            return;
        _inputBarrier = SendPasteAfterAsync(_inputBarrier, target, text, submit: false);
    }

    // False when this device may not send input to the pane; otherwise takes control here when needed.
    private bool PrepareInput(string paneId, string verb)
    {
        var access = AccessFor(paneId);
        if (access.ViewOnly)
        {
            FlashControlHint(paneId, access, verb);
            return false;
        }
        if (_active && PaneControlEvaluator.InputTakeoverMode(access) is not null
            && AttachmentForPane(paneId) is { Ready: true } state)
            _ = DisplayActivityAsync(state.Target, true);
        NoteTyping();
        return true;
    }

    private async Task SendInputAfterAsync(Task previous, TerminalTarget target, byte[] bytes, CancellationToken cancellationToken)
    {
        try { await previous; }
        catch (Exception exception) { Debug.WriteLine(exception); }
        if (!cancellationToken.IsCancellationRequested)
            _ = SendInputAsync(target, bytes, cancellationToken);
    }

    private async Task SendPasteAfterAsync(Task previous, TerminalTarget target, string text, bool submit)
    {
        try { await previous; }
        catch (Exception exception) { Debug.WriteLine(exception); }
        if (await SendPasteAsync(target, text) && submit)
            OnPaneInputReady(target.PaneId, [(byte)'\r']);
    }

    private async Task<bool> SendPasteAsync(TerminalTarget target, string text)
    {
        try
        {
            await _client.SendPaneInputTextAsync(target.Scope.Id, target.Scope.Generation, target.PaneId, text);
            return true;
        }
        catch (BridgeRpcException exception) when (!IsStaleReply(exception) && !IsControlDenial(exception))
        {
            // Servers without pane.send_input: the terminal brackets the paste from its own mode.
            Debug.WriteLine($"pane.send_input unavailable, pasting through the terminal: {exception.Message}");
            if (_closed || InteractiveTarget(target.PaneId) != target)
                return false;
            (AttachmentFor(target)?.Terminal ?? PaneHost.GetTerminal(target.PaneId))?.PasteTextDirect(text);
            return true;
        }
        catch (Exception exception)
        {
            if (!_closed)
                ReportTerminalError(target, exception);
            return false;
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
        if (InteractiveTarget(target.PaneId) == target &&
            exception is not (OperationCanceledException or TimeoutException or IOException or System.Net.WebSockets.WebSocketException) &&
            !(exception is InvalidOperationException && exception.Message == "Thyra is disconnected.") &&
            !IsStaleReply(exception))
            ReportStatus(exception.Message, InfoBarSeverity.Warning);
    }

    private static bool IsStaleReply(Exception exception) => exception is BridgeRpcException &&
        (exception.Message is "no terminal attached" or "Invalid or stale Thyra RPC reply." or "connection changed during request" ||
            exception.Message.StartsWith("connection generation changed:", StringComparison.Ordinal));

    private static bool IsControlDenial(BridgeRpcException exception) =>
        exception.Message.Contains("controls this pane", StringComparison.OrdinalIgnoreCase)
        || exception.Message.Contains("permission", StringComparison.OrdinalIgnoreCase)
        || exception.Message.Contains("denied", StringComparison.OrdinalIgnoreCase);

    private static bool IsRpcFailure(Exception exception) => exception is OperationCanceledException or TimeoutException
        or IOException or System.Net.WebSockets.WebSocketException or InvalidOperationException or BridgeRpcException;

    private static long NowUnixMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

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
            DropWarmTerminals();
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

    private void OnNetworkQualityChanged(NetworkQualitySnapshot snapshot) => OnUi(() =>
    {
        _networkQuality = snapshot;
        UpdateNetworkQualityStatus();
        ApplyAdaptiveStreamPacing();
        if (_settingsOpen)
            SettingsPanel.RefreshDiagnostics();
    });

    private void ApplyAdaptiveStreamPacing()
    {
        if (_closed)
            return;

        int desired = Math.Max(0, _networkQuality.RecommendedMinFrameIntervalMs);
        bool changed = false;
        foreach (var state in AttachedSnapshot())
        {
            if (!state.Ready || state.AppliedMinFrameIntervalMs == desired || !IsCurrent(state.Target.Scope))
                continue;
            state.AppliedMinFrameIntervalMs = desired;
            _ = ConfigureStreamPacingAsync(state.Target, desired);
            changed = true;
        }
        if (changed)
            UpdateNetworkQualityStatus();
    }

    private async Task ConfigureStreamPacingAsync(TerminalTarget target, int minFrameIntervalMs)
    {
        try
        {
            await _client.ConfigureTerminalStreamAsync(
                target.Scope.Id, target.Scope.Generation, target.TerminalId, minFrameIntervalMs)
                .ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is OperationCanceledException or TimeoutException or IOException
            or System.Net.WebSockets.WebSocketException or InvalidOperationException or BridgeRpcException)
        {
            Debug.WriteLine($"Adaptive stream pacing skipped: {exception.Message}");
        }
    }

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
        TerminalTarget? fed = null;
        TerminalTarget? needsFullFrame = null;
        Wire.TerminalHistoryViewport? historyToPrefetch = null;
        CancellationToken prefetchToken = CancellationToken.None;
        lock (_frameGate)
        {
            if (_closed)
                return;

            // Paused terminals still record in-flight frames so their replay stays in step with the assembler.
            if (_warmTerminals.TryGetValue(frame.TerminalId, out var warm) && warm.Matches(frame)
                && !warm.Record(frame.AnsiBytes, frame.History, frame.LinkFrame) && !warm.ResyncRequested)
            {
                warm.ResyncRequested = true;
                needsFullFrame = warm.Target;
            }

            // A layout change may have invalidated this frame while it waited for the renderer.
            if (_attachedPanes.TryGetValue(frame.TerminalId, out var attached) && attached.Matches(frame)
                && attached.Terminal is { } terminal)
            {
                fed = attached.Target;
                terminal.FeedFrame(frame.AnsiBytes, attached.PendingReset, frame.History);
                terminal.SetLinkFrame(frame.LinkFrame);
                attached.PendingReset = false;
                attached.NeedsResync = false;

                if (frame.History is { Top: > 0 } history)
                {
                    var key = (fed.Scope.Id, fed.Scope.Generation, fed.PaneId, history.Revision);
                    if (attached.PrefetchedHistoryKey != key)
                    {
                        attached.PrefetchedHistoryKey = key;
                        historyToPrefetch = history;
                        prefetchToken = attached.PrefetchCts?.Token ?? CancellationToken.None;
                    }
                }
            }
        }

        if (needsFullFrame is not null)
            _ = RequestFullFrameAsync(needsFullFrame);
        if (fed is not null && historyToPrefetch is { } meta && !prefetchToken.IsCancellationRequested)
            _ = PrefetchHistoryAsync(fed, meta, prefetchToken);
    }

    private async Task RequestFullFrameAsync(TerminalTarget target)
    {
        try
        {
            await _client.ConfigureTerminalStreamAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId,
                minFrameIntervalMs: null, paused: null, resync: true).ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is OperationCanceledException or TimeoutException or IOException
            or System.Net.WebSockets.WebSocketException or InvalidOperationException or BridgeRpcException)
        {
            Debug.WriteLine($"Terminal resync skipped for {target.TerminalId}: {exception.Message}");
        }
    }

    private async Task PrefetchHistoryAsync(TerminalTarget target, Wire.TerminalHistoryViewport historyMeta, CancellationToken cancellationToken)
    {
        try
        {
            var data = await _client.GetTerminalHistoryAsync(
                target.Scope.Id, target.Scope.Generation, target.PaneId, 300, cancellationToken)
                .ConfigureAwait(false);
            if (_closed || cancellationToken.IsCancellationRequested || string.IsNullOrEmpty(data.Text))
                return;

            lock (_frameGate)
            {
                if (_closed || AttachmentFor(target) is not { Terminal: { } terminal })
                    return;
                terminal.IngestHistoryAnsi(data.Text, historyMeta);
            }
        }
        catch (Exception exception) when (exception is OperationCanceledException or TimeoutException or IOException
            or System.Net.WebSockets.WebSocketException or InvalidOperationException or BridgeRpcException)
        {
            Debug.WriteLine($"History prefetch skipped for {target.PaneId}: {exception.Message}");
        }
    }

    private void OnClipboard(TerminalClipboardInfo clipboard)
    {
        TerminalTarget? target;
        lock (_frameGate)
        {
            target = _attachedPanes.TryGetValue(clipboard.TerminalId, out var state)
                && state.Target.Scope.Id == clipboard.ConnectionId ? state.Target : null;
        }
        if (target is null)
            return;

        OnUi(() =>
        {
            if (_active && InteractiveTarget(target.PaneId) == target)
                _ = WriteClipboardAsync(clipboard.Text);
        });
    }

    private void OnTerminalClosed(TerminalClosedInfo closed)
    {
        TerminalTarget? target;
        lock (_frameGate)
        {
            if (_warmTerminals.TryGetValue(closed.TerminalId, out var warm) && warm.Target.Scope.Id == closed.ConnectionId)
                _warmTerminals.Remove(closed.TerminalId);
            target = _attachedPanes.TryGetValue(closed.TerminalId, out var attached)
                && attached.Target.Scope.Id == closed.ConnectionId ? attached.Target : null;
        }
        if (target is null)
            return;

        OnUi(() =>
        {
            if (AttachmentFor(target) is not { } state || !IsCurrent(target.Scope))
                return;

            bool replacing = closed.Reason == "terminal_replaced" && closed.ReplacementTerminalId is { Length: > 0 };
            bool keepFrame = replacing || closed.Reason == "terminal_gone";
            if (target.PaneId == _paneId)
                _showPreviousFrame = keepFrame && (state.Ready || _showPreviousFrame);
            ReleaseAttachment(state, preserveFrame: keepFrame);
            if (replacing && closed.ReplacementTerminalId is { } replacement)
            {
                var paneId = closed.PaneId ?? target.PaneId;
                var replaced = _handoffs.TryGetValue(paneId, out var previous) && previous.NewTerminalId == closed.TerminalId
                    ? previous.ReplacedIds : new HashSet<string>(StringComparer.Ordinal);
                replaced.Add(closed.TerminalId);
                _handoffs[paneId] = new(replaced, replacement);
                _ = RunAsync(async () =>
                {
                    if (IsCurrent(target.Scope) && IsPaneVisible(paneId) && AttachmentForPane(paneId) is null)
                        await AttachPaneAsync(target with { PaneId = paneId, TerminalId = replacement });
                });
            }
            UpdateStatus();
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

    private async Task RefreshTopologyAsync(bool focus = false)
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
            _statusFilter = null;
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
        var collaborationLoad = Task.CompletedTask;
        if (scopeChanged)
        {
            await DetachAsync();
            await ClearWarmTerminalsAsync();
            if (_closed || session != _bridgeSession || _client.State != BridgeConnectionState.Connected)
                return;
            if (_scope?.Id != scope?.Id)
                UpdateTopology([], []);
            var previousScopeId = _scope?.Id;
            _scope = scope;
            SyncInspectorServerContext();
            _handoffs.Clear();
            _layouts.Clear();
            ClearPaneHost();
            collaborationLoad = OnCollaborationScopeChangedAsync(previousScopeId);
        }

        if (scope is null)
        {
            UpdateTopology([], []);
            return;
        }

        // Panes attach only after the snapshot says whether this device may size them.
        var workspaceRequest = _client.ListWorkspacesAsync(scope.Id, scope.Generation);
        var paneRequest = _client.ListPanesAsync(scope.Id, scope.Generation);
        await Task.WhenAll(workspaceRequest, paneRequest, collaborationLoad);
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
            ClearPaneHost();
            UpdateStatus();
            return;
        }

        await SelectPaneAsync(scope, pane, focus);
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
            foreach (var tabId in _layouts.Keys.Where(tabId => !_panes.Any(pane => pane.TabId == tabId)).ToArray())
                _layouts.Remove(tabId);
            if (_scope is { } scope)
            {
                _openPanes.RemoveAll(id => !_panes.Any(pane => pane.PaneId == id));
                ReleaseWarmTerminals(warm => warm.Scope != scope || !_panes.Any(pane => pane.PaneId == warm.PaneId));
            }
            RenderAgentSummary();
            RenderTree();
            RenderPaneStrip();
        }
        UpdateStatus();
    }

    private void NotifyAgentChanges(IReadOnlyList<PaneInfo> panes)
    {
        if (_active || !Settings.EnableNativeNotifications || _panes.Count == 0)
            return;

        var oldStates = _panes.ToDictionary(pane => pane.PaneId, pane => StatusVisuals.Classify(pane.AgentStatus));
        foreach (var pane in panes)
        {
            var next = StatusVisuals.Classify(pane.AgentStatus);
            if (next is AgentStatusKind.Done or AgentStatusKind.Blocked
                && oldStates.TryGetValue(pane.PaneId, out var previous)
                && previous != next)
            {
                var label = StatusVisuals.GetProfile(next, IsDarkTheme, pane.AgentStatus).Label;
                _app.Toasts.Show(PaneTitle(pane), label, $"{_scope?.Id}/{pane.PaneId}");
            }
        }
    }

    private bool IsCurrent(ConnectionScope scope) =>
        !_closed && _scope == scope && scope.Session == _bridgeSession && _client.State == BridgeConnectionState.Connected;

    private bool IsCurrent(TerminalTarget target) => AttachmentFor(target) is { Ready: true } && IsCurrent(target.Scope);

    private TerminalTarget ResolveTarget(ConnectionScope scope, PaneInfo pane)
    {
        string terminal = pane.TerminalId;
        if (_handoffs.TryGetValue(pane.PaneId, out var handoff))
        {
            if (handoff.ReplacedIds.Contains(terminal))
                terminal = handoff.NewTerminalId;
            else
                _handoffs.Remove(pane.PaneId);
        }
        return new TerminalTarget(scope, pane.PaneId, terminal);
    }

    private async Task SelectPaneAsync(ConnectionScope scope, PaneInfo pane, bool focus)
    {
        if (!IsCurrent(scope))
            return;

        _selectionDismissed = false;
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

        // A remembered layout shows the tab instantly; the fresh one replaces it only when the geometry moved.
        var layoutRequest = TryGetLayoutAsync(scope, pane.PaneId);
        bool shown = false;
        if (_layouts.TryGetValue(pane.TabId, out var cached) && ContainsPane(cached, pane.PaneId))
        {
            await ShowPanesAsync(scope, cached, focus);
            shown = true;
        }

        var layout = await layoutRequest;
        if (!IsCurrent(scope) || _paneId != pane.PaneId)
            return;
        if (layout is not null)
            _layouts[layout.TabId] = layout;
        else
            _layouts.Remove(pane.TabId);
        if (!shown || !SameLayout(layout, _currentLayout))
            await ShowPanesAsync(scope, layout, focus && !shown);
    }

    private async Task<Wire.PaneLayout?> TryGetLayoutAsync(ConnectionScope scope, string paneId)
    {
        try
        {
            var layout = await _client.GetPaneLayoutAsync(scope.Id, scope.Generation, paneId);
            return layout is not null && ContainsPane(layout, paneId) ? layout : null;
        }
        catch (Exception exception) when (exception is OperationCanceledException or TimeoutException or IOException
            or System.Net.WebSockets.WebSocketException or InvalidOperationException or BridgeRpcException)
        {
            Debug.WriteLine($"Pane layout unavailable for {paneId}: {exception.Message}");
            return null;
        }
    }

    private async Task RefreshLayoutAsync(ConnectionScope scope, bool focus)
    {
        if (!IsCurrent(scope) || _paneId is not { } paneId)
            return;
        var layout = await TryGetLayoutAsync(scope, paneId);
        if (!IsCurrent(scope) || _paneId != paneId)
            return;
        if (layout is not null)
            _layouts[layout.TabId] = layout;
        await ShowPanesAsync(scope, layout, focus);
    }

    private static bool ContainsPane(Wire.PaneLayout layout, string paneId) =>
        layout.Panes.Any(pane => pane.PaneId == paneId);

    private static bool SameLayout(Wire.PaneLayout? a, Wire.PaneLayout? b) =>
        ReferenceEquals(a, b) || (a is not null && b is not null && a.TabId == b.TabId && a.Zoomed == b.Zoomed
            && a.Area == b.Area && a.Panes.SequenceEqual(b.Panes) && a.Splits.SequenceEqual(b.Splits));

    // Lays out the active pane's tab, keeps every visible pane streaming, and pauses the rest as warm terminals.
    private async Task ShowPanesAsync(ConnectionScope scope, Wire.PaneLayout? layout, bool focus)
    {
        if (!IsCurrent(scope) || _paneId is not { } activePaneId)
            return;

        _currentLayout = layout;
        var visible = new HashSet<string>(StringComparer.Ordinal);
        List<AttachedPaneState> hidden = [];
        List<TerminalTarget> resync = [];
        lock (_frameGate)
        {
            // Held so no frame reaches a terminal the new layout just retired.
            PaneHost.SetLayout(layout, activePaneId, AccentColorForPane);
            visible.UnionWith(PaneHost.VisiblePaneIds);
            if (visible.Count == 0)
                visible.Add(activePaneId);

            foreach (var state in _attachedPanes.Values)
            {
                if (!visible.Contains(state.Target.PaneId))
                {
                    state.Terminal = null;
                    hidden.Add(state);
                    continue;
                }

                var terminal = PaneHost.GetTerminal(state.Target.PaneId);
                if (ReferenceEquals(terminal, state.Terminal))
                    continue;
                state.Terminal = terminal;
                if (terminal is null)
                    continue;
                if (_warmTerminals.TryGetValue(state.Target.TerminalId, out var warm) && warm.Target == state.Target
                    && warm.LastFrameAnsi is { } replay)
                {
                    terminal.FeedFrame(replay, reset: true, warm.LastHistory);
                    terminal.SetLinkFrame(warm.LastLinkFrame);
                    state.PendingReset = false;
                }
                else
                {
                    state.PendingReset = true;
                    state.NeedsResync = true;
                    resync.Add(state.Target);
                }
            }
        }

        if (hidden.Any(state => state.Ready))
            _showPreviousFrame = true;
        foreach (var state in hidden)
        {
            if (state.Ready && FindWarmTerminal(state.Target) is not null)
                ParkPane(state);
            else
                _ = DetachPaneAsync(state, preserveFrame: true);
        }
        foreach (var target in resync)
            _ = RequestFullFrameAsync(target);

        var targets = new List<TerminalTarget>(visible.Count);
        foreach (var paneId in visible)
        {
            if (_panes.FirstOrDefault(pane => pane.PaneId == paneId) is { } pane)
                targets.Add(ResolveTarget(scope, pane));
        }

        try
        {
            await Task.WhenAll(targets.Select(AttachPaneAsync));
        }
        finally
        {
            if (!_closed)
            {
                if (ActiveReady)
                    _showPreviousFrame = false;
                RenderTree();
                UpdateStatus();
            }
        }

        if (focus && IsCurrent(scope) && ActiveAttachment() is { Ready: true } active)
            await FocusPaneAsync(active.Target);
    }

    private void ClearPaneHost()
    {
        _currentLayout = null;
        lock (_frameGate)
        {
            PaneHost.SetLayout(null, null);
            foreach (var state in _attachedPanes.Values)
                state.Terminal = null;
        }
        UpdateSplitToolbar();
    }

    private async Task AttachPaneAsync(TerminalTarget target)
    {
        if (!IsCurrent(target.Scope) || AttachmentFor(target) is not null)
            return;

        // The pane's terminal was replaced, or this terminal id belongs to an older connection scope.
        AttachedPaneState? stale;
        lock (_frameGate)
        {
            stale = _attachedPanes.Values.FirstOrDefault(state =>
                state.Target.PaneId == target.PaneId || state.Target.TerminalId == target.TerminalId);
        }
        if (stale is not null)
            await DetachPaneAsync(stale, preserveFrame: true);
        if (!IsCurrent(target.Scope))
            return;

        bool firstOpen = _paneViewModes.TryAdd(target.PaneId, Settings.ViewTerminalsByDefault);
        if (!await TryResumeWarmTerminalAsync(target) && IsCurrent(target.Scope))
            await AttachFreshAsync(target);
        if (IsCurrent(target) && _active)
            await DisplayActivityAsync(target, true, reconnect: !firstOpen || target.PaneId != _paneId);
    }

    private async Task AttachFreshAsync(TerminalTarget target)
    {
        var terminal = PaneHost.GetTerminal(target.PaneId);
        await WaitForLayoutAsync(terminal);
        if (!IsCurrent(target.Scope) || !IsPaneVisible(target.PaneId) || AttachmentFor(target) is not null)
            return;

        terminal = PaneHost.GetTerminal(target.PaneId);
        bool isActive = target.PaneId == _paneId;
        var palette = _palette ?? ResolvePalette();
        var grid = GridOf(terminal);
        var state = new AttachedPaneState(target)
        {
            Terminal = terminal,
            Grid = grid,
            PendingReset = true,
            PrefetchCts = new CancellationTokenSource(),
        };
        lock (_frameGate)
        {
            // The bridge can publish the first frame before acknowledging the attach.
            _attachedPanes[target.TerminalId] = state;
            _warmTerminals[target.TerminalId] = new WarmTerminalEntry(target) { Grid = grid };
        }
        if (isActive)
            _connectionError = null;
        UpdateStatus();
        // A viewer, or a device typing into a pane another device displays, must not resize it.
        bool preserveSize = !AccessFor(target.PaneId).CanResize;
        try
        {
            await _client.AttachTerminalAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId, target.PaneId,
                grid.Cols, grid.Rows, theme: palette, preserveSize: preserveSize);
        }
        catch (Exception exception)
        {
            // A close or handoff may have already retired this attachment
            // while its RPC was still in flight. The successor owns the UI.
            if (_closed || !IsCurrent(target.Scope) || !ReferenceEquals(AttachmentFor(target), state))
                return;
            if (exception is BridgeRpcException && exception.Message == $"terminal {target.TerminalId} is no longer in Herdr")
            {
                // The bridge sends terminal_closed first. Let that event
                // apply any replacement id before refreshing the selection.
                ScheduleRefresh();
                return;
            }
            RemoveWarmTerminal(target);
            ReleaseAttachment(state, preserveFrame: false);
            if (target.PaneId == _paneId)
                _connectionError = exception.Message;
            UpdateStatus();
            throw;
        }

        if (!ReferenceEquals(AttachmentFor(target), state) || !IsCurrent(target.Scope))
            return;
        if (preserveSize)
        {
            // The pane keeps another device's size; resize it once this device may.
            state.Grid = default;
            _resizeDeferred.Add(target.PaneId);
        }
        state.InputCts = new CancellationTokenSource();
        state.Scroll = new TerminalScrollCoalescer((direction, lines, token) => SendScrollAsync(target, direction, lines, token));
        state.Ready = true;
        if (target.PaneId == _paneId)
            _showPreviousFrame = false;
        ApplyAdaptiveStreamPacing();
        UpdateStatus();
        if (state.Grid != GridOf(state.Terminal))
            QueueResize();
        EvictWarmTerminals();
    }

    private async Task<bool> TryResumeWarmTerminalAsync(TerminalTarget target)
    {
        var terminal = PaneHost.GetTerminal(target.PaneId);
        var state = new AttachedPaneState(target) { Terminal = terminal };
        byte[]? replay;
        Wire.TerminalHistoryViewport? historyToPrefetch = null;
        lock (_frameGate)
        {
            if (!_warmTerminals.TryGetValue(target.TerminalId, out var entry) || entry.Target != target)
                return false;

            replay = entry.LastFrameAnsi;
            entry.LastUsedUtc = DateTime.UtcNow;
            state.Grid = entry.Grid;
            state.PrefetchCts = new CancellationTokenSource();
            // Without a replay the resync frame below must replace whatever the view still shows.
            state.PendingReset = replay is null || terminal is null;
            _attachedPanes[target.TerminalId] = state;
            if (replay is not null && terminal is not null)
            {
                terminal.FeedFrame(replay, reset: true, entry.LastHistory);
                terminal.SetLinkFrame(entry.LastLinkFrame);
                if (entry.LastHistory is { Top: > 0 } history)
                {
                    state.PrefetchedHistoryKey = (target.Scope.Id, target.Scope.Generation, target.PaneId, history.Revision);
                    historyToPrefetch = history;
                }
            }
        }

        int desired = Math.Max(0, _networkQuality.RecommendedMinFrameIntervalMs);
        state.AppliedMinFrameIntervalMs = desired;
        if (target.PaneId == _paneId)
        {
            _connectionError = null;
            _showPreviousFrame = false;
        }
        state.InputCts = new CancellationTokenSource();
        state.Scroll = new TerminalScrollCoalescer((direction, lines, token) => SendScrollAsync(target, direction, lines, token));
        state.Ready = true;
        UpdateStatus();
        if (historyToPrefetch is { } meta && state.PrefetchCts is { } prefetch)
            _ = PrefetchHistoryAsync(target, meta, prefetch.Token);

        bool needsFrame = replay is null || terminal is null;
        bool resumed;
        try
        {
            var reply = await _client.ConfigureTerminalStreamAsync(target.Scope.Id, target.Scope.Generation,
                target.TerminalId, desired, paused: false, resync: needsFrame);
            resumed = reply.ValueKind == System.Text.Json.JsonValueKind.Object
                && reply.TryGetProperty("ok", out var ok) && ok.ValueKind == System.Text.Json.JsonValueKind.True;
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Warm terminal resume failed for {target.TerminalId}: {exception.Message}");
            resumed = false;
        }

        if (!ReferenceEquals(AttachmentFor(target), state) || !IsCurrent(target.Scope))
            return true;
        if (!resumed)
        {
            // The server dropped this attachment while it was paused; attach it again from scratch.
            ReleaseAttachment(state, preserveFrame: true);
            RemoveWarmTerminal(target);
            return false;
        }

        if (state.Grid != GridOf(state.Terminal))
            QueueResize();
        EvictWarmTerminals();
        return true;
    }

    private void ParkPane(AttachedPaneState state)
    {
        var target = state.Target;
        var grid = state.Grid;
        ReleaseAttachment(state, preserveFrame: true);
        lock (_frameGate)
        {
            if (FindWarmTerminal(target) is { } entry)
            {
                entry.Grid = grid;
                entry.LastUsedUtc = DateTime.UtcNow;
            }
        }
        _ = DisplayActivityAsync(target, false);
        _ = PauseTerminalAsync(target);
    }

    private async Task PauseTerminalAsync(TerminalTarget target)
    {
        try
        {
            var reply = await _client.ConfigureTerminalStreamAsync(target.Scope.Id, target.Scope.Generation,
                target.TerminalId, paused: true);
            if (reply.ValueKind == System.Text.Json.JsonValueKind.Object
                && reply.TryGetProperty("ok", out var ok) && ok.ValueKind == System.Text.Json.JsonValueKind.False
                && AttachmentFor(target) is null)
                RemoveWarmTerminal(target);
        }
        catch (Exception exception) when (exception is OperationCanceledException or TimeoutException or IOException
            or System.Net.WebSockets.WebSocketException or InvalidOperationException or BridgeRpcException)
        {
            Debug.WriteLine($"Pausing {target.TerminalId} failed: {exception.Message}");
        }
    }

    private static async Task WaitForLayoutAsync(FrameworkElement? element)
    {
        if (element is null || element.ActualWidth > 0)
            return;

        var laidOut = new TaskCompletionSource();
        void OnSizeChanged(object sender, SizeChangedEventArgs args)
        {
            if (args.NewSize.Width > 0)
                laidOut.TrySetResult();
        }
        element.SizeChanged += OnSizeChanged;
        try
        {
            await Task.WhenAny(laidOut.Task, Task.Delay(250));
        }
        finally
        {
            element.SizeChanged -= OnSizeChanged;
        }
        await Task.Yield();
    }

    private static (int Cols, int Rows) GridOf(GpuTerminalControl? terminal) =>
        terminal is null ? (80, 24) : (Math.Max(1, terminal.Columns), Math.Max(1, terminal.Rows));

    private WarmTerminalEntry? FindWarmTerminal(TerminalTarget target)
    {
        lock (_frameGate)
            return _warmTerminals.TryGetValue(target.TerminalId, out var entry) && entry.Target == target ? entry : null;
    }

    private bool IsAttachedTerminal(TerminalTarget target)
    {
        lock (_frameGate)
            return _attachedPanes.TryGetValue(target.TerminalId, out var state) && state.Target.Scope == target.Scope;
    }

    private void RemoveWarmTerminal(TerminalTarget target)
    {
        lock (_frameGate)
        {
            if (_warmTerminals.TryGetValue(target.TerminalId, out var entry) && entry.Target == target)
                _warmTerminals.Remove(target.TerminalId);
        }
    }

    private void EvictWarmTerminals()
    {
        List<TerminalTarget> evicted = [];
        lock (_frameGate)
        {
            while (_warmTerminals.Count > MaxWarmTerminals)
            {
                var oldest = _warmTerminals.Values
                    .Where(entry => !IsAttachedTerminal(entry.Target))
                    .MinBy(entry => entry.LastUsedUtc);
                if (oldest is null)
                    break;
                _warmTerminals.Remove(oldest.Target.TerminalId);
                evicted.Add(oldest.Target);
            }
        }
        foreach (var target in evicted)
            _ = DetachWarmTerminalAsync(target);
    }

    // Detaches every paused warm terminal that matches the predicate; live split panes are kept.
    private void ReleaseWarmTerminals(Func<TerminalTarget, bool> predicate)
    {
        List<TerminalTarget> released = [];
        lock (_frameGate)
        {
            foreach (var entry in _warmTerminals.Values)
            {
                if (!IsAttachedTerminal(entry.Target) && predicate(entry.Target))
                    released.Add(entry.Target);
            }
            foreach (var target in released)
                _warmTerminals.Remove(target.TerminalId);
        }
        foreach (var target in released)
            _ = DetachWarmTerminalAsync(target);
    }

    private async Task ClearWarmTerminalsAsync()
    {
        TerminalTarget[] released;
        lock (_frameGate)
        {
            released = _warmTerminals.Values.Select(entry => entry.Target)
                .Where(target => !IsAttachedTerminal(target)).ToArray();
            foreach (var target in released)
                _warmTerminals.Remove(target.TerminalId);
        }
        await Task.WhenAll(released.Select(DetachWarmTerminalAsync));
    }

    // The bridge drops every attachment with its socket, so this sends nothing.
    private void DropWarmTerminals()
    {
        lock (_frameGate)
            _warmTerminals.Clear();
    }

    private async Task DetachWarmTerminalAsync(TerminalTarget target)
    {
        if (!IsCurrent(target.Scope))
            return;
        try
        {
            await _client.DetachTerminalAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    private async Task DisplayActivityAsync(TerminalTarget target, bool active, bool reconnect = false)
    {
        var paneId = target.PaneId;
        if (_collaborationUnsupported || !IsCurrent(target.Scope) || Viewing(paneId)
            || (active && (!_active || !IsCurrent(target) || AccessFor(paneId).ViewOnly)))
            return;
        try
        {
            await _client.UpdatePaneDisplayActivityAsync(target.Scope.Id, target.Scope.Generation, paneId, active, reconnect);
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Display activity skipped: {exception.Message}");
        }
    }

    private async Task FocusPaneAsync(TerminalTarget target)
    {
        RestoreFocus();
        await DisplayActivityAsync(target, true);
        if (!_active || !IsCurrent(target) || !AccessFor(target.PaneId).CanResize)
            return;
        await _client.FocusTerminalAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId);
    }

    private async Task DetachPaneAsync(AttachedPaneState state, bool preserveFrame = false)
    {
        var target = state.Target;
        ReleaseAttachment(state, preserveFrame);
        RemoveWarmTerminal(target);
        if (!IsCurrent(target.Scope))
            return;
        try
        {
            await _client.DetachTerminalAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
        }
    }

    private async Task DetachAsync(bool preserveFrame = false)
    {
        _showPreviousFrame = preserveFrame && (ActiveReady || _showPreviousFrame);
        _resize.Stop();
        var states = AttachedSnapshot();
        await Task.WhenAll(states.Select(state => DetachPaneAsync(state, preserveFrame)));
        if (!_closed)
            UpdateScrollbackBadge(0);
    }

    private void ClearAttachment(bool preserveFrame = false)
    {
        _showPreviousFrame = preserveFrame && (ActiveReady || _showPreviousFrame);
        _resize.Stop();
        foreach (var state in AttachedSnapshot())
            ReleaseAttachment(state, preserveFrame);
        if (!_closed)
            UpdateScrollbackBadge(0);
    }

    private void ReleaseAttachment(AttachedPaneState state, bool preserveFrame)
    {
        CancellationTokenSource? prefetch;
        GpuTerminalControl? terminal;
        lock (_frameGate)
        {
            if (_attachedPanes.TryGetValue(state.Target.TerminalId, out var current) && ReferenceEquals(current, state))
                _attachedPanes.Remove(state.Target.TerminalId);
            state.Ready = false;
            state.PendingReset = false;
            state.PrefetchedHistoryKey = null;
            prefetch = state.PrefetchCts;
            state.PrefetchCts = null;
            terminal = state.Terminal;
            state.Terminal = null;
        }
        state.InputCts?.Cancel();
        state.InputCts?.Dispose();
        state.InputCts = null;
        state.Scroll?.Dispose();
        state.Scroll = null;
        prefetch?.Cancel();
        prefetch?.Dispose();
        if (_closed || terminal is null || !ReferenceEquals(PaneHost.GetTerminal(state.Target.PaneId), terminal))
            return;
        if (preserveFrame)
            terminal.ResetInputState();
        else
            terminal.ResetTerminal();
    }

    private void ResetScrollers()
    {
        foreach (var state in AttachedSnapshot())
            state.Scroll?.Reset();
    }

    private (int Cols, int Rows) CurrentGrid() => GridOf(ActiveTerminal());

    private void QueueResize()
    {
        if (_resizeQueued || _closed || _attachedPanes.Count == 0)
            return;
        _resizeQueued = true;
        _ = RunAsync(async () =>
        {
            _resizeQueued = false;
            foreach (var state in AttachedSnapshot())
            {
                if (!state.Ready || state.Terminal is not { } terminal || !IsCurrent(state.Target.Scope))
                    continue;
                var grid = GridOf(terminal);
                if (grid == state.Grid)
                    continue;
                if (!AccessFor(state.Target.PaneId).CanResize)
                {
                    _resizeDeferred.Add(state.Target.PaneId);
                    continue;
                }

                var target = state.Target;
                await _client.ResizeTerminalAsync(target.Scope.Id, target.Scope.Generation, target.TerminalId, grid.Cols, grid.Rows);
                if (ReferenceEquals(AttachmentFor(target), state))
                    state.Grid = grid;
            }
        });
    }

    private Color AccentColorForPane(string paneId)
    {
        var pane = _panes.FirstOrDefault(candidate => candidate.PaneId == paneId);
        var kind = pane is null ? AgentKind.Shell : AgentVisuals.ClassifyPane(pane);
        return AgentVisuals.GetProfile(kind, IsDarkTheme).AccentColor;
    }

    private void OnPaneFocused(string paneId)
    {
        if (_closed || paneId == _paneId || _scope is not { } scope)
            return;
        _ = RunAsync(() => ActivatePaneAsync(scope, paneId));
    }

    // Moves the active pane within the visible split, or selects the pane's own tab when it is elsewhere.
    private async Task ActivatePaneAsync(ConnectionScope scope, string paneId)
    {
        if (!IsCurrent(scope) || paneId == _paneId || _panes.FirstOrDefault(candidate => candidate.PaneId == paneId) is not { } pane)
            return;
        if (!IsPaneVisible(paneId))
        {
            await SelectPaneAsync(scope, pane, focus: true);
            return;
        }

        _paneId = paneId;
        _selectionDismissed = false;
        if (!_openPanes.Contains(paneId))
            _openPanes.Add(paneId);
        _app.QueueSave();
        RenderPaneStrip();
        await ShowPanesAsync(scope, _currentLayout, focus: true);
    }

    private void OnSplitResizeRequested(string paneId, string direction, double amount)
    {
        if (_closed || _scope is not { } scope)
            return;
        if (AccessFor(paneId) is { CanResize: false } access)
        {
            FlashControlHint(paneId, access, "resize");
            return;
        }
        _ = RunAsync(async () =>
        {
            if (!IsCurrent(scope))
                return;
            await _client.ResizePaneAsync(scope.Id, scope.Generation, paneId, direction, amount);
            await RefreshLayoutAsync(scope, focus: false);
        });
    }

    private bool CanZoom() => _currentLayout is { } layout && (layout.Zoomed || layout.Panes.Count > 1);

    private Task SplitActivePaneAsync(string direction) =>
        _scope is { } scope && _paneId is { } paneId ? SplitPaneAsync(scope, paneId, direction) : Task.CompletedTask;

    private Task SplitPaneAsync(ConnectionScope scope, string paneId, string direction) => RunAsync(async () =>
    {
        if (!IsCurrent(scope) || _panes.All(pane => pane.PaneId != paneId))
            return;
        var result = await _client.SplitPaneAsync(scope.Id, scope.Generation, paneId, direction);
        if (!IsCurrent(scope))
            return;
        _paneId = ReadPaneId(result) ?? paneId;
        _selectionDismissed = false;
        _app.QueueSave();
        await RefreshTopologyAsync(focus: true);
    });

    private Task ToggleZoomAsync() => RunAsync(async () =>
    {
        if (_scope is not { } scope || !IsCurrent(scope) || _paneId is not { } paneId || !CanZoom())
            return;
        await _client.ZoomPaneAsync(scope.Id, scope.Generation, paneId);
        await RefreshLayoutAsync(scope, focus: true);
    });

    private async Task CloseActivePaneAsync()
    {
        if (_scope is not { } scope || !IsCurrent(scope) || _paneId is not { } paneId
            || _panes.FirstOrDefault(candidate => candidate.PaneId == paneId) is not { } pane)
            return;

        var status = StatusVisuals.Classify(pane.AgentStatus);
        if (AgentVisuals.IsAgentPane(pane) && status is AgentStatusKind.Working or AgentStatusKind.Blocked)
        {
            var label = StatusVisuals.GetProfile(status, IsDarkTheme, pane.AgentStatus).Label;
            if (!await ConfirmAsync("Close pane?", $"{PaneTitle(pane)} ({label}) is still active. Close it anyway?"))
                return;
        }
        await ClosePaneAsync(scope, paneId);
    }

    private Task ClosePaneAsync(ConnectionScope scope, string paneId) => RunAsync(async () =>
    {
        if (!IsCurrent(scope))
            return;
        bool wasActive = paneId == _paneId;
        var next = wasActive ? NearestVisiblePane(paneId) ?? _openPanes.LastOrDefault(id => id != paneId) : _paneId;
        // Keep the current attachment until close succeeds. A refused close
        // must leave a usable pane, and detaching first costs a full RTT.
        await _client.ClosePaneAsync(scope.Id, scope.Generation, paneId);
        if (!IsCurrent(scope))
            return;
        if (AttachmentForPane(paneId) is { } state)
            _ = DetachPaneAsync(state, preserveFrame: true);
        ReleaseWarmTerminals(warm => warm.Scope == scope && warm.PaneId == paneId);
        var remaining = _panes.Where(pane => pane.PaneId != paneId).ToArray();
        var successor = remaining.FirstOrDefault(pane => pane.PaneId == next) ?? remaining.FirstOrDefault();
        _openPanes.Remove(paneId);
        foreach (var tabId in _layouts.Where(pair => ContainsPane(pair.Value, paneId)).Select(pair => pair.Key).ToArray())
            _layouts.Remove(tabId);
        if (wasActive)
        {
            _paneId = successor?.PaneId;
            _connectionError = null;
            _showPreviousFrame = successor is not null;
        }
        _app.QueueSave();
        UpdateTopology(_workspaces, remaining);
        ScheduleRefresh();
        if (wasActive && successor is not null)
            await SelectPaneAsync(scope, successor, focus: true);
        else if (remaining.Length == 0)
            ClearPaneHost();
    });

    private Task FocusDirectionAsync(string direction) => RunAsync(async () =>
    {
        if (_scope is not { } scope || !IsCurrent(scope) || _paneId is not { } paneId)
            return;
        if (FindNeighborPane(paneId, direction) is { } neighbor)
        {
            await ActivatePaneAsync(scope, neighbor);
            return;
        }

        await _client.FocusPaneDirectionAsync(scope.Id, scope.Generation, paneId, direction);
        var panes = await _client.ListPanesAsync(scope.Id, scope.Generation);
        if (!IsCurrent(scope))
            return;
        var current = panes.FirstOrDefault(candidate => candidate.PaneId == paneId);
        if (panes.FirstOrDefault(candidate => candidate.Focused && candidate.PaneId != paneId
                && candidate.TabId == current?.TabId) is { } focused)
            _paneId = focused.PaneId;
        await RefreshTopologyAsync(focus: true);
    });

    private string? FindNeighborPane(string paneId, string direction)
    {
        if (_currentLayout is not { } layout || layout.Panes.FirstOrDefault(pane => pane.PaneId == paneId) is not { } current)
            return null;

        var visible = PaneHost.VisiblePaneIds;
        var a = current.Rect;
        string? best = null;
        double bestScore = double.MaxValue;
        foreach (var candidate in layout.Panes)
        {
            if (candidate.PaneId == paneId || !visible.Contains(candidate.PaneId))
                continue;
            var b = candidate.Rect;
            var (gap, overlap) = direction switch
            {
                "left" => (a.X - (b.X + b.Width), Overlap(a.Y, a.Height, b.Y, b.Height)),
                "right" => (b.X - (a.X + a.Width), Overlap(a.Y, a.Height, b.Y, b.Height)),
                "up" => (a.Y - (b.Y + b.Height), Overlap(a.X, a.Width, b.X, b.Width)),
                _ => (b.Y - (a.Y + a.Height), Overlap(a.X, a.Width, b.X, b.Width)),
            };
            if (gap < -0.5 || overlap <= 0)
                continue;
            double score = gap * 10_000 - overlap;
            if (score < bestScore)
            {
                bestScore = score;
                best = candidate.PaneId;
            }
        }
        return best;
    }

    private string? NearestVisiblePane(string paneId)
    {
        if (_currentLayout is not { } layout || layout.Panes.FirstOrDefault(pane => pane.PaneId == paneId) is not { } current)
            return null;

        var visible = PaneHost.VisiblePaneIds;
        double cx = current.Rect.X + current.Rect.Width / 2, cy = current.Rect.Y + current.Rect.Height / 2;
        return layout.Panes
            .Where(pane => pane.PaneId != paneId && visible.Contains(pane.PaneId))
            .MinBy(pane =>
            {
                double dx = pane.Rect.X + pane.Rect.Width / 2 - cx, dy = pane.Rect.Y + pane.Rect.Height / 2 - cy;
                return dx * dx + dy * dy;
            })?.PaneId;
    }

    private static double Overlap(double start1, double length1, double start2, double length2) =>
        Math.Min(start1 + length1, start2 + length2) - Math.Max(start1, start2);

    private static string? ReadPaneId(System.Text.Json.JsonElement result)
    {
        if (result.ValueKind != System.Text.Json.JsonValueKind.Object)
            return null;
        var pane = result.TryGetProperty("pane", out var nested) ? nested : result;
        foreach (var name in new[] { "pane_id", "paneId" })
        {
            if (pane.ValueKind == System.Text.Json.JsonValueKind.Object && pane.TryGetProperty(name, out var value)
                && value.ValueKind == System.Text.Json.JsonValueKind.String && value.GetString() is { Length: > 0 } id)
                return id;
        }
        return null;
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
        ResetScrollers();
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
                    DropWarmTerminals();
                    await _client.DisconnectAsync();
                    if (_closed)
                        return;

                    _scope = null;
                    SyncInspectorServerContext();
                    _bridgeIdentity = null;
                    _voiceStatus = null;
                    _ = OnCollaborationScopeChangedAsync(null);
                    _connections = [];
                    _workspaces = [];
                    _panes = [];
                    _handoffs.Clear();
                    _layouts.Clear();
                    _currentLayout = null;
                    if (serverChanged)
                    {
                        _connectionId = null;
                        _restoringConnection = false;
                        _paneId = null;
                        _selectionDismissed = false;
                        _statusFilter = null;
                        _openPanes.Clear();
                        _collapsedWorkspaces.Clear();
                        PromptText.Text = "";
                    }
                    RenderPicker();
                    RenderAgentSummary();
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
            bool isDark = IsDarkTheme;
            ConnectionPicker.Items.Clear();
            foreach (var connection in _connections)
            {
                var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
                content.Children.Add(ConnectionDot(connection.State, isDark));
                content.Children.Add(CompactText(connection.Label, 12.5));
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
            _statusFilter = null;
            _openPanes.Clear();
            _collapsedWorkspaces.Clear();
            _connectionError = null;
            PromptText.Text = "";
            _app.QueueSave();
            RenderPicker();
            await RefreshTopologyAsync();
        });
    }

    private void RenderAgentSummary(bool themeChanged = false)
    {
        int blocked = 0, working = 0, idle = 0, done = 0, agentTotal = 0;
        foreach (var pane in _panes)
        {
            var status = StatusVisuals.Classify(pane.AgentStatus);
            bool isAgent = AgentVisuals.IsAgentPane(pane);
            if (!isAgent && status == AgentStatusKind.Unknown)
                continue;
            agentTotal++;
            switch (status)
            {
                case AgentStatusKind.Blocked: blocked++; break;
                case AgentStatusKind.Working: working++; break;
                case AgentStatusKind.Idle: idle++; break;
                case AgentStatusKind.Done: done++; break;
            }
        }

        if (agentTotal == 0)
        {
            if (_statusFilter is not null)
                _statusFilter = null;
            SetVisible(AgentSummaryStrip, false);
            return;
        }

        SetVisible(AgentSummaryStrip, true);
        bool isDark = IsDarkTheme;
        UpdateSummaryChip(SummaryBlockedChip, SummaryBlockedDot, SummaryBlockedText, AgentStatusKind.Blocked, blocked, "need input", isDark);
        UpdateSummaryChip(SummaryWorkingChip, SummaryWorkingDot, SummaryWorkingText, AgentStatusKind.Working, working, "working", isDark);
        UpdateSummaryChip(SummaryIdleChip, SummaryIdleDot, SummaryIdleText, AgentStatusKind.Idle, idle, "idle", isDark);
        UpdateSummaryChip(SummaryDoneChip, SummaryDoneDot, SummaryDoneText, AgentStatusKind.Done, done, "done", isDark);
    }

    private void UpdateSummaryChip(Button chip, Ellipse dot, TextBlock text, AgentStatusKind kind, int count, string noun, bool isDark)
    {
        bool active = _statusFilter == kind;
        bool visible = count > 0 || active;
        SetVisible(chip, visible);
        if (!visible)
            return;

        var profile = StatusVisuals.GetProfile(kind, isDark);
        SetText(text, $"{count} {noun}");
        dot.Fill = AgentVisuals.GetBrush(profile.DotColor);

        if (active)
        {
            chip.Background = AgentVisuals.GetBrush(profile.BadgeBackground);
            chip.BorderBrush = AgentVisuals.GetBrush(profile.BadgeBorder);
            text.Foreground = AgentVisuals.GetBrush(profile.BadgeTextColor);
        }
        else
        {
            chip.Background = Brush("SubtleFillColorSecondaryBrush");
            chip.BorderBrush = AgentVisuals.GetBrush(Colors.Transparent);
            text.Foreground = Brush("TextFillColorSecondaryBrush");
        }
    }

    private void SummaryChipClicked(object sender, RoutedEventArgs args)
    {
        if (sender is not Button { Tag: string tag } || !Enum.TryParse<AgentStatusKind>(tag, out var kind))
            return;

        _statusFilter = _statusFilter == kind ? null : kind;
        RenderAgentSummary();
        RenderTree();
    }

    private void RenderTree(bool themeChanged = false)
    {
        EnsureRowScope();
        _rowOrder.Clear();
        if (_scope is { } scope)
        {
            _unreadTracker.Prune(_panes.Select(pane => pane.PaneId));
            foreach (var pane in _panes)
                _unreadTracker.Observe(pane.PaneId, pane.AgentStatus, pane.PaneId == _paneId || IsPaneVisible(pane.PaneId));

            var filter = FilterBox.Text.Trim();
            var statusFilter = _statusFilter;
            var panesByWorkspace = _panes.ToLookup(pane => pane.WorkspaceId);
            bool isDark = IsDarkTheme;
            foreach (var workspace in _workspaces)
            {
                var panes = panesByWorkspace[workspace.WorkspaceId];
                var rollup = StatusVisuals.Rollup(panes.Select(pane => pane.AgentStatus));
                if (rollup == AgentStatusKind.Unknown)
                    rollup = StatusVisuals.Classify(workspace.AgentStatus);

                var statusFiltered = statusFilter is { } desiredStatus
                    ? panes.Where(pane => StatusVisuals.Classify(pane.AgentStatus) == desiredStatus)
                    : panes;

                var matchesWorkspace = statusFilter is null && (filter.Length == 0 || ContainsFilter(filter, workspace.Label, workspace.GitBranch,
                    workspace.Cwd, $"#{workspace.Number}"));
                var visiblePanes = matchesWorkspace
                    ? statusFiltered
                    : statusFiltered.Where(pane => filter.Length == 0 || ContainsFilter(filter, PaneTitle(pane),
                        AgentVisuals.GetDisplayName(pane), pane.Agent, pane.ForegroundCwd, pane.Cwd, pane.AgentStatus, pane.PaneId));

                var paneList = visiblePanes as IList<PaneInfo> ?? visiblePanes.ToList();
                if (!matchesWorkspace && paneList.Count == 0)
                    continue;

                bool expanded = filter.Length != 0 || statusFilter is not null || !_collapsedWorkspaces.Contains(workspace.WorkspaceId);
                if (!_workspaceRows.TryGetValue(workspace.WorkspaceId, out var header))
                    _workspaceRows[workspace.WorkspaceId] = header = CreateWorkspaceRow(scope, workspace.WorkspaceId);
                UpdateWorkspaceRow(header, workspace, expanded, rollup, isDark, themeChanged);
                _rowOrder.Add(header.Root);
                if (!expanded)
                    continue;

                foreach (var pane in paneList)
                {
                    if (!_paneRows.TryGetValue(pane.PaneId, out var row))
                        _paneRows[pane.PaneId] = row = CreatePaneRow(scope, pane.PaneId);
                    UpdatePaneRow(row, pane, isDark, themeChanged);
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
        if (_rename is { } rename)
            FinishInlineRename(rename, commit: false, restoreFocus: false);
        _workspaceRows.Clear();
        _paneRows.Clear();
        _panePills.Clear();
        _unreadTracker.Clear();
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
        row.Margin = new Thickness(0, 10, 0, 2);

        var header = Columns(GridLength.Auto, new GridLength(1, GridUnitType.Star), GridLength.Auto, GridLength.Auto);
        header.ColumnSpacing = 7;

        var chevron = Icon("", 8.5);
        chevron.Foreground = Brush("TextFillColorTertiaryBrush");
        AddColumn(header, chevron, 0);

        var labels = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
        var title = CompactText("", 12);
        var titleRun = new Run { FontWeight = FontWeights.SemiBold };
        var numberRun = new Run { FontSize = 10.5 };
        title.Inlines.Add(titleRun);
        title.Inlines.Add(numberRun);
        labels.Children.Add(title);

        var branchIcon = Icon("\uE8AD", 9);
        var branchText = CompactText("", 10.5);
        branchText.FontFamily = new FontFamily("Cascadia Mono, Consolas");
        var branchStack = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        branchStack.Children.Add(branchIcon);
        branchStack.Children.Add(branchText);
        var branchPill = new Border
        {
            CornerRadius = new CornerRadius(4),
            Padding = new Thickness(5, 1, 6, 1),
            HorizontalAlignment = HorizontalAlignment.Left,
            Child = branchStack,
            Visibility = Visibility.Collapsed,
        };
        labels.Children.Add(branchPill);
        AddColumn(header, labels, 1);

        var rollupDot = new LiveStatusDot(size: 7);
        AddColumn(header, rollupDot.Root, 2);

        var count = CompactText("", 11);
        count.MinWidth = 10;
        count.TextAlignment = Microsoft.UI.Xaml.TextAlignment.Right;
        AddColumn(header, count, 3);

        var toggle = RowButton(header);
        toggle.Padding = new Thickness(7, 4, 8, 4);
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

        async Task NewTabAsync()
        {
            // Covers the gap until the refreshed topology selects the new tab's pane.
            _creatingTabs++;
            UpdateStatus();
            try
            {
                await MutateAsync(scope, () => _client.CreateTabAsync(scope.Id, scope.Generation, workspaceId));
            }
            finally
            {
                _creatingTabs--;
                UpdateStatus();
            }
        }
        var add = IconButton("\uE710", "New tab");
        add.Width = 24;
        add.Height = 24;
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
        return new(row, toggle, add, chevron, title, titleRun, numberRun, branchPill, branchIcon, branchText, rollupDot, count);
    }

    private void UpdateWorkspaceRow(
        WorkspaceRowView view,
        WorkspaceInfo workspace,
        bool expanded,
        AgentStatusKind rollup,
        bool isDark,
        bool themeChanged)
    {
        var previous = view.State;
        if (previous is null || themeChanged)
        {
            view.Chevron.Foreground = Brush("TextFillColorTertiaryBrush");
            view.Title.Foreground = Brush("TextFillColorPrimaryBrush");
            view.NumberRun.Foreground = Brush("TextFillColorTertiaryBrush");
            view.BranchPill.Background = Brush("SubtleFillColorSecondaryBrush");
            view.BranchIcon.Foreground = Brush("TextFillColorTertiaryBrush");
            view.BranchText.Foreground = Brush("TextFillColorSecondaryBrush");
            view.Count.Foreground = Brush("TextFillColorTertiaryBrush");
        }

        view.RollupDot.Update(rollup, isDark);

        var state = (workspace.Label, workspace.Number, workspace.GitBranch, workspace.PaneCount, expanded, rollup, isDark);
        if (!themeChanged && view.Workspace == workspace && previous == state)
            return;

        view.Workspace = workspace;
        view.State = state;
        if (previous?.Label != workspace.Label || previous?.Number != workspace.Number || previous?.Expanded != expanded)
            AutomationProperties.SetName(view.Toggle, $"#{workspace.Number} {workspace.Label}, {(expanded ? "expanded" : "collapsed")}");
        if (previous?.Label != workspace.Label)
            SetButtonLabel(view.Add, $"New tab in {workspace.Label}");
        if (previous?.Expanded != expanded)
            view.Chevron.Glyph = expanded ? "\uE70D" : "\uE76C";
        if (previous?.Count != workspace.PaneCount)
            SetText(view.Count, workspace.PaneCount.ToString());
        if (view.TitleRun.Text != workspace.Label)
            view.TitleRun.Text = workspace.Label;
        var number = $"  #{workspace.Number}";
        if (view.NumberRun.Text != number)
            view.NumberRun.Text = number;
        bool hasBranch = !string.IsNullOrWhiteSpace(workspace.GitBranch);
        SetText(view.BranchText, workspace.GitBranch ?? "");
        SetVisible(view.BranchPill, hasBranch);
        ToolTipService.SetToolTip(view.Toggle, FirstText(workspace.Cwd) is { } cwd
            ? $"{workspace.Label} \u00b7 {cwd}" : workspace.Label);
    }

    private PaneRowView CreatePaneRow(ConnectionScope scope, string paneId)
    {
        var layout = Columns(GridLength.Auto, GridLength.Auto, new GridLength(1, GridUnitType.Star));

        var accent = new Border
        {
            Width = 3,
            Height = 20,
            CornerRadius = new CornerRadius(1.5),
            Margin = new Thickness(0, 0, 7, 0),
            VerticalAlignment = VerticalAlignment.Center,
            Background = AgentVisuals.GetBrush(Colors.Transparent),
        };

        var avatar = new AgentAvatarBadge(compact: false, showStatusDot: true);
        avatar.Root.Margin = new Thickness(0, 0, 10, 0);

        var title = CompactText("", 12.5);
        title.FontWeight = FontWeights.SemiBold;
        var unreadDot = new Ellipse
        {
            Width = 6,
            Height = 6,
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
            IsHitTestVisible = false,
        };
        var titleRow = Columns(new GridLength(1, GridUnitType.Star), GridLength.Auto);
        titleRow.ColumnSpacing = 6;
        AddColumn(titleRow, title, 0);
        AddColumn(titleRow, unreadDot, 1);

        var statusLine = new PaneStatusLine();

        var labels = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
        labels.Children.Add(titleRow);
        labels.Children.Add(statusLine.Root);

        AddColumn(layout, accent, 0);
        AddColumn(layout, avatar.Root, 1);
        AddColumn(layout, labels, 2);

        var button = CreatePaneButton(scope, paneId, layout, fromTab: false);
        button.Padding = new Thickness(5, 7, 8, 7);
        button.CornerRadius = new CornerRadius(7);
        button.Click += async (_, _) => await ChoosePaneAsync(scope, paneId);

        var close = IconButton("\uE711", "Close pane");
        close.Width = 22;
        close.Height = 22;
        close.Margin = new Thickness(0, 0, 6, 0);
        close.Visibility = Visibility.Collapsed;
        if (close.Content is FontIcon closeGlyph)
            closeGlyph.FontSize = 9.5;
        close.Click += async (_, _) =>
        {
            if (IsCurrent(scope) && _panes.FirstOrDefault(pane => pane.PaneId == paneId) is { } pane &&
                await ConfirmAsync("Close pane?", $"Close {PaneTitle(pane)}?"))
                await ClosePaneAsync(scope, paneId);
        };

        var host = Columns(new GridLength(1, GridUnitType.Star), GridLength.Auto);
        AddColumn(host, button, 0);
        AddColumn(host, close, 1);

        var card = new Border
        {
            CornerRadius = new CornerRadius(8),
            BorderThickness = new Thickness(1),
            Margin = new Thickness(2, 1, 0, 1),
            Background = AgentVisuals.GetBrush(Colors.Transparent),
            BorderBrush = AgentVisuals.GetBrush(Colors.Transparent),
            Child = host,
        };

        var view = new PaneRowView(card, host, button, accent, avatar, title, unreadDot, statusLine, close);
        card.PointerEntered += (_, _) =>
        {
            view.Hovered = true;
            SetVisible(close, true);
            ApplyPaneRowSurface(view);
        };
        card.PointerExited += (_, _) =>
        {
            view.Hovered = false;
            SetVisible(close, false);
            ApplyPaneRowSurface(view);
        };
        button.AddHandler(UIElement.DoubleTappedEvent, new DoubleTappedEventHandler((_, args) =>
        {
            args.Handled = true;
            BeginRename(paneId, fromTab: false);
        }), true);
        return view;
    }

    private void ApplyPaneRowSurface(PaneRowView view)
    {
        bool isDark = IsDarkTheme;
        if (view.Selected)
        {
            var (background, border) = StatusVisuals.SelectedRowSurface(isDark);
            view.Root.Background = AgentVisuals.GetBrush(background);
            view.Root.BorderBrush = AgentVisuals.GetBrush(border);
            view.Accent.Background = AgentVisuals.GetBrush(AgentVisuals.GetProfile(view.Kind, isDark).AccentColor);
        }
        else
        {
            view.Root.Background = view.Hovered
                ? Brush("SubtleFillColorSecondaryBrush")
                : AgentVisuals.GetBrush(Colors.Transparent);
            view.Root.BorderBrush = AgentVisuals.GetBrush(Colors.Transparent);
            view.Accent.Background = AgentVisuals.GetBrush(Colors.Transparent);
        }
    }

    private Button CreatePaneButton(ConnectionScope scope, string paneId, FrameworkElement content, bool fromTab)
    {
        var button = RowButton(content);
        button.ContextFlyout = PaneMenu(scope, paneId, fromTab);
        return button;
    }

    private void UpdatePaneRow(PaneRowView view, PaneInfo pane, bool isDark, bool themeChanged)
    {
        bool selected = pane.PaneId == _paneId;
        var kind = AgentVisuals.ClassifyPane(pane);
        var statusKind = StatusVisuals.Classify(pane.AgentStatus);
        bool isAgent = AgentVisuals.IsAgentPane(pane);
        var agentLabel = AgentVisuals.GetDisplayName(pane);
        var rawPath = FirstText(pane.ForegroundCwd, pane.Cwd);
        var compactPath = CompactPath(rawPath);
        var title = PaneTitle(pane);
        var unreadReason = _unreadTracker.TryGetUnreadReason(pane.PaneId, out var reason) ? reason : ProgramCategory.None;

        var state = (title, kind, statusKind, pane.AgentStatus, selected, agentLabel, compactPath, isAgent, isDark, unreadReason);
        var previous = view.State;
        if (!themeChanged && view.Pane == pane && previous == state)
            return;

        view.Pane = pane;
        view.Kind = kind;
        view.Selected = selected;
        view.State = state;

        var profile = AgentVisuals.GetProfile(kind, isDark);
        ApplyPaneRowSurface(view);
        view.Avatar.Update(kind, statusKind, isDark);
        view.StatusLine.Update(statusKind, pane.AgentStatus, agentLabel, profile.AccentColor, compactPath, isDark,
            Brush("TextFillColorTertiaryBrush"), Brush("TextFillColorSecondaryBrush"));
        if (unreadReason != ProgramCategory.None)
        {
            var unreadStatus = unreadReason switch
            {
                ProgramCategory.Blocked or ProgramCategory.Error or ProgramCategory.Attention => AgentStatusKind.Blocked,
                ProgramCategory.Done => AgentStatusKind.Done,
                _ => AgentStatusKind.Idle,
            };
            view.UnreadDot.Fill = AgentVisuals.GetBrush(StatusVisuals.GetProfile(unreadStatus, isDark).DotColor);
            view.UnreadDot.Visibility = Visibility.Visible;
        }
        else
        {
            view.UnreadDot.Visibility = Visibility.Collapsed;
        }

        SetText(view.Title, title);
        view.Title.Foreground = Brush(selected ? "TextFillColorPrimaryBrush" : "TextFillColorSecondaryBrush");

        var statusProfile = StatusVisuals.GetProfile(statusKind, isDark, pane.AgentStatus);
        var statusText = statusKind == AgentStatusKind.Unknown ? StatusLabel(pane.AgentStatus) : statusProfile.Label;
        if (previous?.Title != title || previous?.Selected != selected || previous?.StatusKind != statusKind || previous?.RawStatus != pane.AgentStatus)
            AutomationProperties.SetName(view.Choose, $"{title}, {agentLabel}, {statusText}{(selected ? ", selected" : "")}");

        if (previous?.Title != title || previous?.Path != compactPath || previous?.RawStatus != pane.AgentStatus || previous?.AgentLabel != agentLabel)
        {
            ToolTipService.SetToolTip(view.Choose,
                $"{title}\n{agentLabel}{(rawPath is null ? "" : $" \u00b7 {rawPath}")}\n{statusText}\nDouble-click to rename");
        }
    }

    private MenuFlyout PaneMenu(ConnectionScope scope, string paneId, bool fromTab)
    {
        var menu = new MenuFlyout();
        AddMenu(menu, "Split Right", () => SplitPaneAsync(scope, paneId, "right"));
        AddMenu(menu, "Split Down", () => SplitPaneAsync(scope, paneId, "down"));
        AddMenu(menu, "Rename Pane", () =>
        {
            // The closing flyout returns focus to its target, which would end an editor opened right away.
            void OnClosed(object? sender, object args)
            {
                menu.Closed -= OnClosed;
                DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () => BeginRename(paneId, fromTab));
            }
            menu.Closed += OnClosed;
            return Task.CompletedTask;
        });
        AddMenu(menu, "Copy Pane ID", () => WriteClipboardAsync(paneId));
        AddMenu(menu, "Close Pane", async () =>
        {
            if (IsCurrent(scope) && _panes.FirstOrDefault(pane => pane.PaneId == paneId) is { } pane &&
                await ConfirmAsync("Close pane?", $"Close {PaneTitle(pane)}?"))
                await ClosePaneAsync(scope, paneId);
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
            bool isDark = IsDarkTheme;
            foreach (var id in _panePills.Keys.Where(id => !_openPanes.Contains(id)).ToArray())
                _panePills.Remove(id);

            foreach (var id in _openPanes)
            {
                if (_panes.FirstOrDefault(pane => pane.PaneId == id) is not { } pane)
                    continue;
                if (!_panePills.TryGetValue(id, out var tab))
                    _panePills[id] = tab = CreatePaneTab(scope, id);
                UpdatePaneTab(tab, pane, isDark, themeChanged);
                _pillOrder.Add(tab.Root);
                if (id == _paneId)
                    selected = tab.Root;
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

    private PaneTabView CreatePaneTab(ConnectionScope scope, string id)
    {
        var avatar = new AgentAvatarBadge(compact: true, showStatusDot: true);
        var title = CompactText("", 12);
        title.MaxWidth = 150;

        var content = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Spacing = 7,
            VerticalAlignment = VerticalAlignment.Center,
        };
        content.Children.Add(avatar.Root);
        content.Children.Add(title);

        var choose = CreatePaneButton(scope, id, content, fromTab: true);
        choose.Height = 28;
        choose.Padding = new Thickness(7, 0, 4, 0);
        choose.Click += (_, _) =>
        {
            if (id == _paneId && ActiveReady)
                BeginRename(id, fromTab: true);
            else
                _ = ChoosePaneAsync(scope, id);
        };
        choose.AddHandler(UIElement.DoubleTappedEvent, new DoubleTappedEventHandler((_, args) =>
        {
            args.Handled = true;
            BeginRename(id, fromTab: true);
        }), true);

        var close = IconButton("\uE711", "Close tab");
        close.Width = 20;
        close.Height = 20;
        close.Margin = new Thickness(0, 0, 4, 0);
        if (close.Content is FontIcon closeGlyph)
            closeGlyph.FontSize = 9;
        close.Click += async (_, _) => await ClosePillAsync(scope, id);

        var row = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        row.Children.Add(choose);
        row.Children.Add(close);

        var indicator = new Border
        {
            Height = 2,
            CornerRadius = new CornerRadius(1),
            VerticalAlignment = VerticalAlignment.Bottom,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            Margin = new Thickness(10, 0, 10, 0),
            IsHitTestVisible = false,
            Background = AgentVisuals.GetBrush(Colors.Transparent),
        };

        var host = new Grid();
        host.Children.Add(row);
        host.Children.Add(indicator);

        var border = new Border
        {
            CornerRadius = new CornerRadius(6),
            BorderThickness = new Thickness(1),
            Height = 30,
            Background = AgentVisuals.GetBrush(Colors.Transparent),
            BorderBrush = AgentVisuals.GetBrush(Colors.Transparent),
            Child = host,
        };

        var updateClose = RevealOnInteraction(border, close, () => id == _paneId);
        var view = new PaneTabView(border, host, choose, indicator, avatar, title, close, updateClose);
        border.PointerEntered += (_, _) =>
        {
            view.Hovered = true;
            ApplyPaneTabSurface(view);
        };
        border.PointerExited += (_, _) =>
        {
            view.Hovered = false;
            ApplyPaneTabSurface(view);
        };
        return view;
    }

    private void ApplyPaneTabSurface(PaneTabView view)
    {
        bool isDark = IsDarkTheme;
        if (view.Selected)
        {
            var (background, border) = StatusVisuals.SelectedTabSurface(isDark);
            view.Root.Background = AgentVisuals.GetBrush(background);
            view.Root.BorderBrush = AgentVisuals.GetBrush(border);
            view.BottomIndicator.Background = AgentVisuals.GetBrush(AgentVisuals.GetProfile(view.Kind, isDark).AccentColor);
        }
        else
        {
            view.Root.Background = view.Hovered
                ? Brush("SubtleFillColorSecondaryBrush")
                : AgentVisuals.GetBrush(Colors.Transparent);
            view.Root.BorderBrush = AgentVisuals.GetBrush(Colors.Transparent);
            view.BottomIndicator.Background = AgentVisuals.GetBrush(Colors.Transparent);
        }
    }

    private void UpdatePaneTab(PaneTabView view, PaneInfo pane, bool isDark, bool themeChanged)
    {
        bool selected = pane.PaneId == _paneId;
        var kind = AgentVisuals.ClassifyPane(pane);
        var statusKind = StatusVisuals.Classify(pane.AgentStatus);
        var title = PaneTitle(pane);

        var state = (title, kind, statusKind, pane.AgentStatus, selected, isDark);
        var previous = view.State;
        if (!themeChanged && view.Pane == pane && previous == state)
            return;

        view.Pane = pane;
        view.Kind = kind;
        view.Selected = selected;
        view.State = state;

        ApplyPaneTabSurface(view);
        view.Avatar.Update(kind, statusKind, isDark);
        view.UpdateClose();

        SetText(view.Title, title);
        view.Title.FontWeight = selected ? FontWeights.SemiBold : FontWeights.Normal;
        view.Title.Foreground = Brush(selected ? "TextFillColorPrimaryBrush" : "TextFillColorSecondaryBrush");
        if (previous?.Title != title)
            SetButtonLabel(view.Close, $"Close {title} tab");

        var agentLabel = AgentVisuals.GetDisplayName(pane);
        var statusProfile = StatusVisuals.GetProfile(statusKind, isDark, pane.AgentStatus);
        var statusText = statusKind == AgentStatusKind.Unknown ? StatusLabel(pane.AgentStatus) : statusProfile.Label;
        if (previous?.Title != title || previous?.Selected != selected || previous?.StatusKind != statusKind)
            AutomationProperties.SetName(view.Choose, $"{title}, {agentLabel}, {statusText}{(selected ? ", selected" : "")}");
        ToolTipService.SetToolTip(view.Choose, selected
            ? $"{title} \u00b7 {agentLabel} ({statusText})\nClick to rename"
            : $"{title} \u00b7 {agentLabel} ({statusText})");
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
                ClearPaneHost();
                _app.QueueSave();
                RenderTree();
                UpdateStatus();
            }
        }
        ReleaseWarmTerminals(warm => warm.Scope == scope && warm.PaneId == id);
        RenderPaneStrip();
    });

    private void BeginRename(string paneId, bool fromTab)
    {
        if (_closed || _scope is not { } scope || !IsCurrent(scope) || _activeDialog is not null || _settingsOpen)
            return;

        var tab = _panePills.TryGetValue(paneId, out var pill) && pill.Root.Parent is not null ? pill : null;
        var row = MainSplitView.IsPaneOpen && _paneRows.TryGetValue(paneId, out var paneRow) && paneRow.Root.Parent is not null
            ? paneRow : null;
        if (tab is not null && (fromTab || row is null))
            BeginInlineRename(scope, paneId, tab.Host, tab.Title, compact: true);
        else if (row is not null)
            BeginInlineRename(scope, paneId, row.Host, row.Title, compact: false);
        else
            _ = RenameWithDialogAsync(scope, paneId);
    }

    private void BeginInlineRename(ConnectionScope scope, string paneId, Grid host, TextBlock title, bool compact)
    {
        if (_panes.FirstOrDefault(pane => pane.PaneId == paneId) is not { } pane)
            return;
        if (_rename is { } current)
        {
            if (current.PaneId == paneId && ReferenceEquals(current.Host, host))
            {
                current.Editor.Focus(FocusState.Programmatic);
                return;
            }
            FinishInlineRename(current, commit: true, restoreFocus: false);
        }

        Windows.Foundation.Point origin;
        try
        {
            origin = title.TransformToVisual(host).TransformPoint(new Windows.Foundation.Point(0, 0));
        }
        catch (Exception exception) when (exception is ArgumentException or COMException)
        {
            Debug.WriteLine(exception);
            _ = RenameWithDialogAsync(scope, paneId);
            return;
        }

        var original = PaneTitle(pane);
        var editor = new TextBox
        {
            Text = original,
            FontSize = 12,
            MinWidth = 72,
            MinHeight = 0,
            Height = 24,
            Padding = new Thickness(5, 2, 5, 2),
            MaxLength = 120,
            CornerRadius = new CornerRadius(4),
            IsSpellCheckEnabled = false,
            VerticalAlignment = VerticalAlignment.Top,
            HorizontalAlignment = compact ? HorizontalAlignment.Left : HorizontalAlignment.Stretch,
            Margin = new Thickness(Math.Max(0, origin.X - 6), Math.Max(0, origin.Y + title.ActualHeight / 2 - 12),
                compact ? 0 : 8, 0),
        };
        if (compact)
            editor.MaxWidth = 170;
        AutomationProperties.SetName(editor, "Pane name");
        Grid.SetColumnSpan(editor, Math.Max(1, host.ColumnDefinitions.Count));
        Grid.SetRowSpan(editor, Math.Max(1, host.RowDefinitions.Count));

        var session = new InlineRenameSession(scope, paneId, host, title, editor, original);
        editor.PreviewKeyDown += (_, args) =>
        {
            if (args.Key == VirtualKey.Enter)
            {
                args.Handled = true;
                FinishInlineRename(session, commit: true, restoreFocus: true);
            }
            else if (args.Key == VirtualKey.Escape)
            {
                args.Handled = true;
                FinishInlineRename(session, commit: false, restoreFocus: true);
            }
        };
        editor.LostFocus += (_, _) => FinishInlineRename(session, commit: true, restoreFocus: false);
        editor.Loaded += (_, _) =>
        {
            if (session.Finished)
                return;
            editor.Focus(FocusState.Programmatic);
            editor.SelectAll();
        };

        title.Opacity = 0;
        _rename = session;
        host.Children.Add(editor);
    }

    private void FinishInlineRename(InlineRenameSession session, bool commit, bool restoreFocus)
    {
        if (session.Finished)
            return;
        session.Finished = true;
        if (ReferenceEquals(_rename, session))
            _rename = null;

        var label = session.Editor.Text.Trim();
        session.Title.Opacity = 1;
        session.Editor.Opacity = 0;
        session.Editor.IsHitTestVisible = false;
        // Removing the editor inside its own focus handlers is unsafe, so it leaves on the next tick.
        DispatcherQueue.TryEnqueue(() => session.Host.Children.Remove(session.Editor));

        if (commit && label.Length > 0 && label != session.Original)
        {
            var scope = session.Scope;
            _ = MutateAsync(scope, () => _client.RenamePaneAsync(scope.Id, scope.Generation, session.PaneId, label));
        }
        if (restoreFocus)
            RestoreFocus();
    }

    private async Task RenameWithDialogAsync(ConnectionScope scope, string paneId)
    {
        if (!IsCurrent(scope) || _panes.FirstOrDefault(pane => pane.PaneId == paneId) is not { } pane)
            return;
        var values = await PromptAsync("Rename pane", "Name", pane.Label ?? PaneTitle(pane));
        if (values is { Label.Length: > 0 } result && result.Label != PaneTitle(pane))
            await MutateAsync(scope, () => _client.RenamePaneAsync(scope.Id, scope.Generation, paneId, result.Label));
    }

    private static bool ContainsFilter(string filter, params string?[] values) =>
        values.Any(value => value?.Contains(filter, StringComparison.OrdinalIgnoreCase) == true);

    private static string PaneTitle(PaneInfo pane) =>
        ProgramStatusReducer.SanitizeDisplayText(
            FirstText(pane.Label, pane.TerminalTitleStripped, FolderName(pane.ForegroundCwd ?? pane.Cwd), pane.PaneId) ?? "Pane");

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

        bool dark = IsDarkTheme;
        return _brushes[key] = new SolidColorBrush(key switch
        {
            "AccentFillColorDefaultBrush" => new Windows.UI.ViewManagement.UISettings().GetColorValue(
                dark ? Windows.UI.ViewManagement.UIColorType.AccentLight2 : Windows.UI.ViewManagement.UIColorType.AccentDark1),
            "SystemFillColorCautionBrush" => dark ? Colors.Gold : Colors.DarkGoldenrod,
            "SystemFillColorSuccessBrush" => dark ? Colors.LightGreen : Colors.DarkGreen,
            "SystemFillColorCriticalBrush" => dark ? Colors.Salmon : Colors.Firebrick,
            "SubtleFillColorSecondaryBrush" or "CardBackgroundFillColorDefaultBrush" => Color.FromArgb(
                20, dark ? (byte)255 : (byte)0, dark ? (byte)255 : (byte)0, dark ? (byte)255 : (byte)0),
            _ => dark ? Colors.LightGray : Colors.DimGray,
        });
    }

    private static Ellipse ConnectionDot(string state, bool isDark)
    {
        var dot = new Ellipse
        {
            Width = 7,
            Height = 7,
            Fill = AgentVisuals.GetBrush(StatusVisuals.GetHerdrStateColor(state, isDark)),
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(1, 0, 2, 0),
        };
        ToolTipService.SetToolTip(dot, StatusLabel(state));
        return dot;
    }

    private TextBlock CompactText(string text, double size = 13, string? brush = null)
    {
        var block = new TextBlock
        {
            Text = text,
            FontSize = size,
            TextTrimming = TextTrimming.CharacterEllipsis,
            TextWrapping = TextWrapping.NoWrap,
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

    private static Button RowButton(FrameworkElement content) => new()
    {
        Content = content,
        CornerRadius = new CornerRadius(6),
        HorizontalAlignment = HorizontalAlignment.Stretch,
        HorizontalContentAlignment = HorizontalAlignment.Stretch,
        Background = AgentVisuals.GetBrush(Colors.Transparent),
        BorderThickness = new Thickness(0),
        Padding = new Thickness(6, 4, 6, 4),
    };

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
            Title = title,
            Content = fields,
            PrimaryButtonText = includeDirectory ? "Create" : "Save",
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
        };
        if (!await ShowDialogAsync(dialog))
            return null;
        return (input.Text.Trim(), FirstText(cwd?.Text.Trim()));
    }

    private Task<bool> ConfirmAsync(string title, string message) => ShowDialogAsync(new ContentDialog
    {
        Title = title,
        PrimaryButtonText = "Close",
        CloseButtonText = "Cancel",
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
            var button = new Button
            {
                Content = label,
                Margin = new Thickness(0, 0, 6, 6),
                CornerRadius = new CornerRadius(6),
                Padding = new Thickness(11, 5, 11, 5),
                FontSize = 12,
            };
            ToolTipService.SetToolTip(button, $"{server.Name} ({server.Url})");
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
        SetText(ServerSwitcherText, _serverUrl is null ? "Servers" : UrlRouting.GetDisplayHost(_serverUrl));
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

    private void UpdateStatus(bool themeChanged = false)
    {
        if (_closed)
            return;

        bool isDark = IsDarkTheme;
        var state = _client.State;
        var ready = !_switching && state == BridgeConnectionState.Connected && ActiveReady;
        var waiting = _switching || state is BridgeConnectionState.Connecting or BridgeConnectionState.Reconnecting;
        var connection = _connections.FirstOrDefault(candidate => candidate.Id == _connectionId);

        ServerStateDot.Fill = AgentVisuals.GetBrush(StatusVisuals.GetConnectionStateColor(state, _switching, isDark));
        UpdateNetworkQualityStatus();
        UpdateScrollbackBadge(ActiveTerminal()?.ScrolledLinesFromBottom ?? 0);
        UpdateSplitToolbar();
        if (themeChanged)
            UpdateRendererStatus(_rendererSummary, forceTheme: true);

        bool hostEnabled = ready && !_settingsOpen;
        if (_paneHostEnabled != hostEnabled)
        {
            _paneHostEnabled = hostEnabled;
            PaneHost.SetEnabled(hostEnabled);
        }
        SetEnabled(PromptText, ready && !_settingsOpen);
        SetEnabled(PromptSend, ready && !PromptBusy && !_settingsOpen);
        SetEnabled(NewWorkspace, !_switching && state == BridgeConnectionState.Connected && _scope is not null);

        bool connected = !_switching && state == BridgeConnectionState.Connected;
        bool connectionReady = connection is null || IsReady(connection);
        // A selected pane (or a tab being created) is about to paint; the terminal canvas covers that gap.
        bool paneAttaching = connected && connectionReady && _connectionError is null
            && (_creatingTabs > 0 || (_paneId is { } selectedPane && _panes.Any(pane => pane.PaneId == selectedPane)));
        bool showConnectionOverlay = !ready && !paneAttaching
            && !(_showPreviousFrame && !waiting && state == BridgeConnectionState.Connected);
        SetVisible(ConnectionOverlay, showConnectionOverlay);
        SetVisible(ConnectionFormPanel, !connected || !connectionReady);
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

        RefreshPaneControlState();
        SyncInspectorWorkspace();
        if (themeChanged)
        {
            _controlActionStyle = null;
            UpdateInspectorButton();
            UpdateVoiceButton();
            ApplyVoiceBarSurface();
        }
    }

    // The sidebar footer carries the one-line connection summary; everything else lives in its tooltip.
    private void UpdateNetworkQualityStatus()
    {
        if (_closed)
            return;

        bool isDark = IsDarkTheme;
        var state = _client.State;
        bool connected = !_switching && state == BridgeConnectionState.Connected;
        int? rtt = _networkQuality.RttMs ?? _client.LatencyMs;
        var profile = StatusVisuals.GetNetworkQualityProfile(_networkQuality, rtt, isDark);
        bool weak = connected && (_networkQuality.Tier == NetworkQualityTier.Weak || rtt is >= 180);
        string server = _serverUrl is null ? "Thyra" : UrlRouting.GetDisplayHost(_serverUrl);
        string detail = !connected ? (_switching ? "Connecting" : StatusLabel(state.ToString()))
            : weak ? rtt is { } weakMs ? $"{weakMs} ms \u00b7 weak network" : "weak network"
            : rtt is { } ms ? $"{ms} ms" : "Connected";

        SetText(FooterStatusText, $"{server} \u00b7 {detail}");
        FooterStatusDot.Fill = AgentVisuals.GetBrush(connected
            ? profile.DotColor
            : StatusVisuals.GetConnectionStateColor(state, _switching, isDark));
        FooterStatusText.Foreground = weak ? AgentVisuals.GetBrush(profile.TextColor) : Brush("TextFillColorTertiaryBrush");
        UpdateFooterTooltip();
    }

    private void UpdateFooterTooltip()
    {
        var lines = new List<string> { _serverUrl ?? "No server selected" };
        var principal = FirstText(_client.Principal?.DisplayName, _client.Principal?.UserName);
        if (principal is not null && !_switching && _client.State == BridgeConnectionState.Connected)
            lines.Add($"Signed in as {principal}");
        if (_connections.FirstOrDefault(candidate => candidate.Id == _connectionId) is { } connection)
            lines.Add($"Herdr: {connection.Label} ({StatusLabel(connection.State)})");
        lines.Add($"Network: {NetworkDiagnostics}");
        lines.Add($"Renderer: {_rendererSummary}");
        var grid = CurrentGrid();
        var fontSize = ActiveTerminal()?.TerminalFontSize ?? Settings.TerminalFontSize;
        int panes = PaneHost.VisiblePaneIds.Count;
        lines.Add($"Terminal: {grid.Cols} \u00d7 {grid.Rows} \u00b7 {fontSize:0.#} px{(panes > 1 ? $" \u00b7 {panes} split panes" : "")}");

        var tooltip = string.Join("\n", lines);
        if (tooltip == _footerTooltip)
            return;
        _footerTooltip = tooltip;
        ToolTipService.SetToolTip(FooterStatus, tooltip);
    }

    private void UpdateScrollbackBadge(int lines)
    {
        bool visible = lines > 0 && ActiveReady && !_switching;
        SetVisible(ScrollToLiveButton, visible);
        if (!visible)
            return;

        SetText(ScrollToLiveText, lines == 1 ? "\u2191 1 line" : $"\u2191 {lines:N0} lines");
        var (background, border, text, accent) = StatusVisuals.FloatingSurface(IsDarkTheme);
        ScrollToLiveButton.Background = AgentVisuals.GetBrush(background);
        ScrollToLiveButton.BorderBrush = AgentVisuals.GetBrush(border);
        ScrollToLiveText.Foreground = AgentVisuals.GetBrush(text);
        ScrollToLiveSeparator.Foreground = AgentVisuals.GetBrush(AgentVisuals.WithAlpha(text, 0x90));
        ScrollToLiveAction.Foreground = AgentVisuals.GetBrush(accent);
    }

    private void UpdateRendererStatus(string summary, bool forceTheme = false)
    {
        if (!forceTheme && _rendererSummary == summary)
            return;
        _rendererSummary = summary;
        UpdateFooterTooltip();
        if (_settingsOpen)
            SettingsPanel.RefreshDiagnostics();
    }

    private void UpdateSplitToolbar()
    {
        if (_closed)
            return;

        bool ready = ActiveReady && !_switching && _client.State == BridgeConnectionState.Connected;
        SetEnabled(SplitRightButton, ready);
        SetEnabled(SplitDownButton, ready);
        double opacity = ready ? 1 : 0.4;
        if (SplitRightButton.Opacity != opacity)
        {
            SplitRightButton.Opacity = opacity;
            SplitDownButton.Opacity = opacity;
        }

        SetVisible(ZoomPaneButton, _showSplitTools && ready && CanZoom());
        bool zoomed = _currentLayout?.Zoomed == true;
        var glyph = zoomed ? "\uE71F" : "\uE8A3";
        if (ZoomPaneGlyph.Glyph != glyph)
        {
            ZoomPaneGlyph.Glyph = glyph;
            SetButtonLabel(ZoomPaneButton, zoomed ? "Restore split layout (Ctrl+Shift+Z)" : "Zoom pane (Ctrl+Shift+Z)");
        }
    }

    private void UpdateTitleBarChrome() => SetVisible(TitleSettings, !MainSplitView.IsPaneOpen);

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
        UpdateTitleBarChrome();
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
            PaneHost.ApplyAppearance(palette, appearance.TerminalFontFamily, appearance.TerminalFontSize,
                appearance.TerminalLineHeight, appearance.TerminalBackgroundOpacity, appearance.TerminalEnableLigatures,
                appearance.TerminalClearType, appearance.TerminalRenderMode);
            if (paletteChanged)
            {
                // Paused and live terminals were attached with the old host theme.
                ReleaseWarmTerminals(_ => true);
                if (_scope is { } scope && _attachedPanes.Count > 0)
                {
                    _ = RunAsync(async () =>
                    {
                        if (!IsCurrent(scope))
                            return;
                        await DetachAsync(preserveFrame: true);
                        await RefreshLayoutAsync(scope, focus: false);
                    });
                }
            }
        }

        if (SchemeSwitcher.Flyout is null || _shownThemeId != Settings.TerminalThemeId)
            RenderSchemeMenu();
        UpdateCaptionColors();
        UpdateStatus(themeChanged: true);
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
        if (_rename is { } rename)
            FinishInlineRename(rename, commit: true, restoreFocus: false);
        _settingsOpen = true;
        ResetScrollers();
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
        if (ActiveReady && _active && !_settingsOpen && _activeDialog is null && _rename is null && !_closed
            && _voiceState != VoiceUiState.Draft)
            PaneHost.FocusActiveTerminal();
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

    private async Task<string?> ReadTerminalClipboardAsync(string paneId)
    {
        var target = InteractiveTarget(paneId);
        if (target is null)
            return null;

        var text = await ReadClipboardForTargetAsync(target, imagesOnly: false);
        return InteractiveTarget(paneId) == target ? text : null;
    }

    // Images win over text, as in the browser client: they upload to the pane's host and paste as paths.
    // Falls back to Win32 CF_UNICODETEXT via NativeClipboardService when unpackaged WinRT clipboard calls fail.
    private async Task<string?> ReadClipboardForTargetAsync(TerminalTarget target, bool imagesOnly)
    {
        DataPackageView? content = null;
        try
        {
            content = Clipboard.GetContent();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            if (!imagesOnly)
            {
                try
                {
                    var fallback = await NativeClipboardService.ReadTextAsync();
                    if (!string.IsNullOrEmpty(fallback))
                        return fallback;
                }
                catch (Exception fallbackError)
                {
                    Debug.WriteLine(fallbackError);
                }
            }
            ReportStatus("Could not read the Windows clipboard.", InfoBarSeverity.Warning);
            return null;
        }

        try
        {
            if (content.Contains(StandardDataFormats.Bitmap))
            {
                byte[]? png = null;
                try
                {
                    var reference = await content.GetBitmapAsync();
                    using var stream = await reference.OpenReadAsync();
                    png = await EncodePngAsync(stream);
                }
                catch (Exception bitmapError) when (!imagesOnly && bitmapError is not OperationCanceledException)
                {
                    Debug.WriteLine($"Clipboard bitmap decode failed, checking text fallback: {bitmapError}");
                }
                if (png is not null)
                    return await UploadAndReturnImagePathAsync(target, png, "png", "image/png");
            }

            if (content.Contains(StandardDataFormats.StorageItems))
            {
                var images = ImageFiles(await content.GetStorageItemsAsync());
                if (images.Count > 0)
                    return await UploadImageFilesAsync(target, images);
            }

            if (!imagesOnly)
            {
                if (content.Contains(StandardDataFormats.Text))
                {
                    var text = await content.GetTextAsync();
                    if (!string.IsNullOrEmpty(text))
                        return text;
                }
                var win32Text = await NativeClipboardService.ReadTextAsync();
                if (!string.IsNullOrEmpty(win32Text))
                    return win32Text;
            }
            return null;
        }
        catch (Exception exception) when (exception is COMException or UnauthorizedAccessException or FileNotFoundException)
        {
            Debug.WriteLine(exception);
            if (!imagesOnly)
            {
                try
                {
                    var fallback = await NativeClipboardService.ReadTextAsync();
                    if (!string.IsNullOrEmpty(fallback))
                        return fallback;
                }
                catch (Exception fallbackError)
                {
                    Debug.WriteLine(fallbackError);
                }
            }
            ReportStatus("Could not read the Windows clipboard.", InfoBarSeverity.Warning);
            return null;
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            ReportImageUploadFailure(target, exception);
            return null;
        }
    }

    private async Task PasteDroppedFilesAsync(string paneId, IReadOnlyList<IStorageItem> items)
    {
        if (InteractiveTarget(paneId) is not { } target)
            return;

        var images = ImageFiles(items);
        if (images.Count == 0)
        {
            ReportStatus("Only image files can be dropped onto the terminal.", InfoBarSeverity.Informational);
            return;
        }

        string paths;
        try
        {
            paths = await UploadImageFilesAsync(target, images);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            ReportImageUploadFailure(target, exception);
            return;
        }

        if (InteractiveTarget(paneId) == target)
            (AttachmentFor(target)?.Terminal ?? PaneHost.GetTerminal(paneId))?.PasteText(paths);
    }

    private List<StorageFile> ImageFiles(IReadOnlyList<IStorageItem> items)
    {
        var images = items.OfType<StorageFile>().Where(file => ImageFileTypes.Contains(file.FileType)).ToList();
        if (images.Count > MaxPastedImages)
        {
            ReportStatus($"Only the first {MaxPastedImages} images are pasted at once.", InfoBarSeverity.Informational);
            images.RemoveRange(MaxPastedImages, images.Count - MaxPastedImages);
        }
        return images;
    }

    private async Task<string> UploadImageFilesAsync(TerminalTarget target, IReadOnlyList<StorageFile> files)
    {
        var paths = new List<string>(files.Count);
        foreach (var file in files)
        {
            var type = file.FileType.ToLowerInvariant();
            byte[] bytes;
            string extension;
            string contentType;
            if (type == ".bmp")
            {
                using var stream = await file.OpenReadAsync();
                bytes = await EncodePngAsync(stream);
                (extension, contentType) = ("png", "image/png");
            }
            else
            {
                var properties = await file.GetBasicPropertiesAsync();
                if (properties.Size > (ulong)ThyraWsClient.MaxImageUploadBytes)
                    throw new InvalidOperationException($"{file.Name} is larger than Thyra's 25 MB upload limit.");
                var buffer = await FileIO.ReadBufferAsync(file);
                bytes = new byte[buffer.Length];
                using (var reader = DataReader.FromBuffer(buffer))
                    reader.ReadBytes(bytes);
                (extension, contentType) = type switch
                {
                    ".jpg" or ".jpeg" => ("jpg", "image/jpeg"),
                    ".webp" => ("webp", "image/webp"),
                    ".gif" => ("gif", "image/gif"),
                    _ => ("png", "image/png"),
                };
            }
            paths.Add(await UploadAndReturnImagePathAsync(target, bytes, extension, contentType));
        }
        return string.Join(" ", paths);
    }

    private async Task<string> UploadAndReturnImagePathAsync(
        TerminalTarget target, byte[] bytes, string extension, string contentType)
    {
        if (!IsCurrent(target.Scope) || _serverUrl is not { } serverUrl)
            throw new InvalidOperationException("connection changed during upload");
        var path = await _client.UploadImageAsync(serverUrl, ServerCookie.Normalize(_authCookie), target.Scope.Id,
            target.Scope.Generation, bytes, extension, contentType);
        if (!IsCurrent(target.Scope) || _serverUrl != serverUrl)
            throw new InvalidOperationException("connection changed during upload");
        return path;
    }

    private void ReportImageUploadFailure(TerminalTarget target, Exception exception)
    {
        if (!_closed && IsCurrent(target.Scope))
            ReportStatus($"Image upload failed: {exception.Message}", InfoBarSeverity.Warning);
    }

    private static async Task<byte[]> EncodePngAsync(IRandomAccessStream source)
    {
        var decoder = await BitmapDecoder.CreateAsync(source);
        var pixels = await decoder.GetPixelDataAsync(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Straight,
            new BitmapTransform(), ExifOrientationMode.RespectExifOrientation, ColorManagementMode.DoNotColorManage);
        using var output = new InMemoryRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, output);
        encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Straight, decoder.OrientedPixelWidth,
            decoder.OrientedPixelHeight, decoder.DpiX, decoder.DpiY, pixels.DetachPixelData());
        await encoder.FlushAsync();

        if (output.Size > (ulong)ThyraWsClient.MaxImageUploadBytes)
            throw new InvalidOperationException("The image is larger than Thyra's 25 MB upload limit.");
        var bytes = new byte[(int)output.Size];
        using var reader = new DataReader(output.GetInputStreamAt(0));
        await reader.LoadAsync((uint)bytes.Length);
        reader.ReadBytes(bytes);
        return bytes;
    }

    private bool PromptBusy => _promptSending || (InteractiveTarget() is { } target && _promptUploads.ContainsKey(target));

    private async Task SendPromptAsync()
    {
        if (PromptBusy || InteractiveTarget() is not { } target)
            return;
        var text = PromptText.Text;
        if (string.IsNullOrWhiteSpace(text))
            return;

        if (!PrepareInput(target.PaneId, "send prompts"))
            return;

        _promptSending = true;
        UpdateStatus();
        try
        {
            await RunAsync(async () =>
            {
                if (InteractiveTarget() != target)
                    return;
                await _inputBarrier;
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
        var shift = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift).HasFlag(CoreVirtualKeyStates.Down);
        if (args.Key == VirtualKey.V)
        {
            var ctrl = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control).HasFlag(CoreVirtualKeyStates.Down);
            var alt = InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Menu).HasFlag(CoreVirtualKeyStates.Down);
            if (((ctrl && !alt) || (alt && !ctrl && !shift)) && TryPastePromptImage())
                args.Handled = true;
            return;
        }

        if (args.Key != VirtualKey.Enter || shift)
            return;
        args.Handled = true;
        _ = SendPromptAsync();
    }

    private void PromptTextPaste(object sender, TextControlPasteEventArgs args)
    {
        if (TryPastePromptImage())
            args.Handled = true;
    }

    // Takes over the paste when the clipboard holds an image the TextBox cannot paste itself.
    private bool TryPastePromptImage()
    {
        DataPackageView content;
        try
        {
            content = Clipboard.GetContent();
        }
        catch (Exception exception) when (exception is COMException or UnauthorizedAccessException)
        {
            Debug.WriteLine(exception);
            return false;
        }

        bool hasImage = content.Contains(StandardDataFormats.Bitmap) ||
            (content.Contains(StandardDataFormats.StorageItems) && !content.Contains(StandardDataFormats.Text));
        if (!hasImage)
            return false;

        if (InteractiveTarget() is not { } target)
        {
            ReportStatus("Open a pane before pasting an image.", InfoBarSeverity.Informational);
            return true;
        }
        _ = PastePromptImageAsync(target);
        return true;
    }

    private async Task PastePromptImageAsync(TerminalTarget target)
    {
        // Keep the text editable throughout the upload. Enter must not send
        // a partial prompt or clear the draft before its paths arrive.
        _promptUploads[target] = _promptUploads.GetValueOrDefault(target) + 1;
        UpdateStatus();
        string? path;
        try
        {
            path = await ReadClipboardForTargetAsync(target, imagesOnly: true);
        }
        finally
        {
            if (--_promptUploads[target] == 0)
                _promptUploads.Remove(target);
            if (!_closed)
                UpdateStatus();
        }
        if (string.IsNullOrEmpty(path) || _closed || ActiveAttachment()?.Target != target)
            return;

        var text = PromptText.Text;
        int start = Math.Clamp(PromptText.SelectionStart, 0, text.Length);
        int length = Math.Clamp(PromptText.SelectionLength, 0, text.Length - start);
        var before = start > 0 && !char.IsWhiteSpace(text[start - 1]) ? " " : "";
        var after = start + length < text.Length && !char.IsWhiteSpace(text[start + length]) ? " " : "";
        var insert = before + path + after;
        PromptText.Text = string.Concat(text.AsSpan(0, start), insert, text.AsSpan(start + length));
        PromptText.SelectionStart = start + insert.Length;
        PromptText.SelectionLength = 0;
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
        bool paneCommand = !_settingsOpen && !IsTextInputSource(args.OriginalSource);

        if (args.Key == VirtualKey.Escape && !ctrl && !shift && !alt && !_settingsOpen
            && (_voiceState is VoiceUiState.Recording or VoiceUiState.Transcribing
                || (_voiceState != VoiceUiState.Idle && IsInside(args.OriginalSource, VoiceDictationBar))))
            CancelVoice();
        else if (args.Key == VirtualKey.Escape && _settingsOpen)
            HideSettings();
        else if (!_settingsOpen && ctrl && shift && !alt && args.Key == VirtualKey.M)
            ToggleVoice();
        else if (!_settingsOpen && ctrl && shift && !alt && args.Key == VirtualKey.I)
            ToggleInspector();
        else if (args.Key == VirtualKey.F11 && !ctrl && !shift && !alt)
            ToggleFullscreen();
        else if (ctrl && !alt && ((!shift && args.Key == backslash) || (shift && args.Key == VirtualKey.B)))
            ToggleSidebar();
        else if (ctrl && !alt && !shift && args.Key == comma)
            ShowSettings();
        else if (paneCommand && ctrl && shift && !alt && args.Key == VirtualKey.D && ActiveReady)
            _ = SplitActivePaneAsync("right");
        else if (paneCommand && ctrl && shift && !alt && args.Key == VirtualKey.E && ActiveReady)
            _ = SplitActivePaneAsync("down");
        else if (paneCommand && ctrl && shift && !alt && args.Key == VirtualKey.Z && ActiveReady && CanZoom())
            _ = ToggleZoomAsync();
        else if (paneCommand && ctrl && shift && !alt && args.Key == VirtualKey.W && ActiveReady)
            _ = CloseActivePaneAsync();
        else if (paneCommand && alt && !ctrl && !shift && PaneHost.IsSplit && ArrowDirection(args.Key) is { } direction)
            _ = FocusDirectionAsync(direction);
        else if (paneCommand && ctrl && shift && !alt && args.Key == VirtualKey.R && _paneId is { } renameId)
            BeginRename(renameId, fromTab: true);
        else if (paneCommand && !ctrl && !shift && !alt && args.Key == VirtualKey.F2 && !IsInsideTerminal(args.OriginalSource) && _paneId is { } paneId)
            BeginRename(paneId, fromTab: true);
        else
            return;

        args.Handled = true;
    }

    private static bool IsInsideTerminal(object? source)
    {
        for (var node = source as DependencyObject; node is not null; node = VisualTreeHelper.GetParent(node))
        {
            if (node is GpuTerminalControl)
                return true;
        }
        return false;
    }

    private static bool IsInside(object? source, DependencyObject container)
    {
        for (var node = source as DependencyObject; node is not null; node = VisualTreeHelper.GetParent(node))
        {
            if (ReferenceEquals(node, container))
                return true;
        }
        return false;
    }

    private static string? ArrowDirection(VirtualKey key) => key switch
    {
        VirtualKey.Left => "left",
        VirtualKey.Right => "right",
        VirtualKey.Up => "up",
        VirtualKey.Down => "down",
        _ => null,
    };

    // The terminal takes keys through a hidden TextBox, so a TextBox inside a terminal is not text entry.
    private static bool IsTextInputSource(object? source)
    {
        bool textInput = false;
        for (var node = source as DependencyObject; node is not null; node = VisualTreeHelper.GetParent(node))
        {
            if (node is GpuTerminalControl)
                return false;
            if (node is TextBox or PasswordBox or AutoSuggestBox or RichEditBox)
                textInput = true;
        }
        return textInput;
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

    private void JumpToLiveClicked(object sender, RoutedEventArgs args)
    {
        var terminal = ActiveTerminal();
        terminal?.JumpToLiveBottom();
        UpdateScrollbackBadge(terminal?.ScrolledLinesFromBottom ?? 0);
        RestoreFocus();
    }

    private async void SplitRightClicked(object sender, RoutedEventArgs args) => await SplitActivePaneAsync("right");
    private async void SplitDownClicked(object sender, RoutedEventArgs args) => await SplitActivePaneAsync("down");
    private async void ZoomPaneClicked(object sender, RoutedEventArgs args) => await ToggleZoomAsync();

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
        if (wasActive != _active)
        {
            QueuePresence();
            foreach (var state in AttachedSnapshot())
                _ = DisplayActivityAsync(state.Target, _active, reconnect: state.Target.PaneId != _paneId);
        }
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
        foreach (var state in AttachedSnapshot())
            _ = DisplayActivityAsync(state.Target, false);
        AppWindow.Hide();
        _app.QueueSave();
    }

    private async void WindowClosed(object sender, WindowEventArgs args)
    {
        _closed = true;
        _client.NetworkQualityChanged -= OnNetworkQualityChanged;
        _client.HelloReceived -= OnHello;
        _client.BridgeIdentityReceived -= OnBridgeIdentity;
        _client.CollaborationSnapshotReceived -= OnCollaborationSnapshot;
        _client.DisplayOwnersReceived -= OnDisplayOwners;
        PaneHost.PaneInputReady -= OnPaneInputReady;
        PaneHost.PanePasteTextReady -= OnPanePasteTextReady;
        PaneHost.PaneLinkActivated -= OnPaneLinkActivated;
        PaneHost.ResolveUpstreamLinkAsync = null;
        PaneHost.ResolveWorkspaceFileAsync = null;
        _inspectorPanel.CloseRequested -= OnInspectorCloseRequested;
        _inspectorPanel.PastePathRequested -= OnInspectorPastePath;
        _inspectorPanel.CopyTextRequested -= OnInspectorCopyText;
        _inspectorPanel.OpenUrlRequested -= OpenExternalUrl;
        _inspectorPanel.RichPreviewActiveChanged -= OnInspectorRichPreviewChanged;
        _inspectorPanel.DisposeWebView();
        _voiceRecorder.AudioLevelChanged -= OnVoiceLevel;
        _voiceRecorder.MaxDurationReached -= OnVoiceMaxDuration;
        _voiceCts?.Cancel();
        _voiceCts?.Dispose();
        _voiceCts = null;
        _voicePulse?.Stop();
        _voiceRecorder.Dispose();
        ClearAttachment();
        DropWarmTerminals();
        AppWindow.Changed -= WindowChanged;
        if (Shell.XamlRoot is { } root)
            root.Changed -= XamlRootChanged;
        _topologyDebounce.Stop();
        _reconcile.Stop();
        _resize.Stop();
        _presenceTimer.Stop();
        _typingIdle.Stop();
        _controlCountdown.Stop();
        _hintDismiss.Stop();
        _voiceDurationTimer.Stop();
        SettingsPanel.Dismiss();
        _activeDialog?.Hide();
        PaneHost.DisposeAll();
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
            X = _restoreBounds.X,
            Y = _restoreBounds.Y,
            Width = _restoreBounds.Width,
            Height = _restoreBounds.Height,
            IsMaximized = _wasMaximized,
            HasSavedPosition = true,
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
        SetVisible(BrandBadge, Shell.ActualWidth >= 640);
        double clientTitleWidth = Shell.ActualWidth - inset;
        _showSplitTools = clientTitleWidth >= 380;
        SetVisible(SplitRightButton, _showSplitTools);
        SetVisible(SplitDownButton, _showSplitTools);
        SetVisible(ToolbarDivider, _showSplitTools);
        SetVisible(TitleReconnect, clientTitleWidth >= 520);
        SetVisible(TitleFullscreen, clientTitleWidth >= 470);
        SetVisible(PromptToggle, clientTitleWidth >= 430);
        SetVisible(SchemeSwitcher, clientTitleWidth >= 340);
        // Voice and the inspector keep their shortcuts when the title bar is too narrow for their buttons.
        bool showTools = clientTitleWidth >= 720;
        SetVisible(VoiceButton, showTools);
        SetVisible(InspectorToggle, showTools);
        SetVisible(ToolsDivider, showTools);
        _showControlCluster = clientTitleWidth >= 860;
        _compactControlBadge = clientTitleWidth < 1000;
        UpdateSplitToolbar();
        RefreshPaneControlState();
        double extras = (showTools ? 72 : 0)
            + (ControlCluster.Visibility == Visibility.Visible ? (_compactControlBadge ? 130 : 200) : 0);
        double serverWidth = Math.Clamp(
            Shell.ActualWidth - inset - extras - (BrandBadge.Visibility == Visibility.Visible ? 430 : 360), 82, 185);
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
        if (_inspectorOpen)
            ApplyInspectorWidth();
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
        titleBar.ButtonHoverBackgroundColor = Color.FromArgb(24, foreground.R, foreground.G, foreground.B);
        titleBar.ButtonPressedBackgroundColor = Color.FromArgb(36, foreground.R, foreground.G, foreground.B);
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
        {
            foreach (var paneId in PaneHost.VisiblePaneIds)
                PaneHost.GetTerminal(paneId)?.RefreshDisplay();
        }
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

    private void OnHello(BridgePrincipalInfo principal) => OnUi(() =>
    {
        _ = RefreshBridgeIdentityAsync();
        _ = RefreshVoiceStatusAsync();
    });

    private void OnBridgeIdentity(BridgeIdentityInfo identity) => OnUi(() =>
    {
        _bridgeIdentity = identity;
        RefreshPaneControlState();
    });

    private void OnCollaborationSnapshot(string connectionId, CollaborationSnapshotInfo snapshot) => OnUi(() =>
    {
        if (_collaborationUnsupported || _scope?.Id != connectionId)
            return;
        _collabSnapshot = snapshot;
        RefreshPaneControlState();
    });

    private void OnDisplayOwners(string connectionId, IReadOnlyList<Wire.CollaborationDisplayOwner> owners) => OnUi(() =>
    {
        if (_collabSnapshot is not { } snapshot || _scope?.Id != connectionId
            || ReferenceEquals(snapshot.DisplayOwners, owners))
            return;
        _collabSnapshot = snapshot with { DisplayOwners = owners };
        RefreshPaneControlState();
    });

    private async Task RefreshBridgeIdentityAsync()
    {
        try
        {
            if (await _client.GetBridgeIdentityAsync() is { } identity && !_closed)
            {
                _bridgeIdentity = identity;
                RefreshPaneControlState();
            }
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Bridge identity unavailable: {exception.Message}");
        }
    }

    // Presence, the snapshot and view-only choices belong to one Herdr connection.
    private Task OnCollaborationScopeChangedAsync(string? previousConnectionId)
    {
        var scope = _scope;
        if (scope?.Id != previousConnectionId)
            _paneViewModes.Clear();
        _resizeDeferred.Clear();
        _collaborationUnsupported = false;
        _presencePaneId = null;
        _typing = false;
        _typingIdle.Stop();
        _presenceTimer.Stop();
        _collabSnapshot = scope is null ? null : _client.GetCachedCollaborationSnapshot(scope.Id);
        RefreshPaneControlState();
        return scope is null ? Task.CompletedTask : LoadCollaborationAsync(scope);
    }

    private async Task LoadCollaborationAsync(ConnectionScope scope)
    {
        try
        {
            var snapshot = await _client.GetCollaborationSnapshotAsync(scope.Id, scope.Generation);
            if (!IsCurrent(scope))
                return;
            _collabSnapshot = snapshot;
        }
        catch (BridgeRpcException exception) when (!IsStaleReply(exception))
        {
            // Servers without collaboration: every client types and resizes freely.
            Debug.WriteLine($"Collaboration unavailable: {exception.Message}");
            if (IsCurrent(scope))
            {
                _collaborationUnsupported = true;
                _collabSnapshot = null;
                RefreshPaneControlState();
            }
            return;
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Collaboration snapshot skipped: {exception.Message}");
        }
        if (!IsCurrent(scope))
            return;
        _presenceTimer.Start();
        QueuePresence();
        RefreshPaneControlState();
    }

    private void QueuePresence()
    {
        if (_closed || _collaborationUnsupported || _scope is not { } scope || !IsCurrent(scope))
            return;
        if (_presenceInFlight)
        {
            _presencePending = true;
            return;
        }
        _ = SendPresenceLoopAsync(scope);
    }

    private async Task SendPresenceLoopAsync(ConnectionScope scope)
    {
        _presenceInFlight = true;
        try
        {
            do
            {
                _presencePending = false;
                await SendPresenceAsync(scope);
            }
            while (_presencePending && IsCurrent(scope));
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Presence update skipped: {exception.Message}");
        }
        finally
        {
            _presenceInFlight = false;
        }
    }

    private Task<CollaborationSnapshotInfo> SendPresenceAsync(ConnectionScope scope)
    {
        var pane = _panes.FirstOrDefault(candidate => candidate.PaneId == _paneId);
        _presencePaneId = _paneId;
        var name = FirstText(_bridgeIdentity?.DisplayName, _client.Principal?.DisplayName) ?? _deviceDisplayName;
        return _client.UpdateCollaborationPresenceAsync(scope.Id, scope.Generation, ParticipantId, name,
            _bridgeIdentity?.Color ?? ParticipantColor, _active ? "active" : "idle",
            pane?.WorkspaceId, pane?.TabId, pane?.PaneId, _typing);
    }

    // The bridge grants claims only to registered participants.
    private async Task EnsurePresenceAsync(ConnectionScope scope)
    {
        try
        {
            await SendPresenceAsync(scope);
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Presence before claim failed: {exception.Message}");
        }
    }

    private void NoteTyping()
    {
        if (_collaborationUnsupported || _scope is null)
            return;
        _typingIdle.Stop();
        _typingIdle.Start();
        long now = Environment.TickCount64;
        if (_typing && now - _lastTypingPresenceMs < ThyraWsClient.TypingRefreshInterval.TotalMilliseconds)
            return;
        _typing = true;
        _lastTypingPresenceMs = now;
        QueuePresence();
    }

    private void OnTypingIdle()
    {
        if (!_typing)
            return;
        _typing = false;
        QueuePresence();
    }

    private PaneControlAccess AccessFor(string? paneId)
    {
        var access = PaneControlEvaluator.Evaluate(
            _collaborationUnsupported ? null : _collabSnapshot, paneId, ParticipantId,
            paneId is not null && Viewing(paneId), _bridgeIdentity?.PersonId, NowUnixMs());
        return access with { CanResize = _active && (access.CanResize || (_collaborationUnsupported && !access.Viewing)) };
    }

    // One status token plus the action that changes it, worded like the web pane header.
    private void RefreshPaneControlState()
    {
        if (_closed)
            return;

        var access = _currentControlAccess = AccessFor(_paneId);
        // A handoff must refit even unchanged viewports, including inactive splits.
        foreach (var state in AttachedSnapshot())
            if (!AccessFor(state.Target.PaneId).CanResize)
                _resizeDeferred.Add(state.Target.PaneId);
        if (_scope is not null && !_collaborationUnsupported && _presencePaneId != _paneId)
            QueuePresence();
        ResumeDeferredResizes();

        long now = NowUnixMs();
        bool isProtected = access.IsProtected(now);
        int protectedSeconds = isProtected ? (int)Math.Ceiling((access.ProtectedUntilLocalMs - now) / 1000.0) : 0;
        string display = access.DisplayName ?? "another device";
        bool available = !_switching && _scope is { } scope && IsCurrent(scope) && !_collaborationUnsupported
            && _collabSnapshot is not null && _paneId is not null && ActiveReady;

        string? label = null;
        var tone = AgentStatusKind.Unknown;
        var action = ControlAction.None;
        bool primary = false;
        string detail = "";
        if (!available)
        {
        }
        else if (access.ReadOnly)
        {
            label = "Viewing";
            detail = "You can watch this pane but not type in it.";
        }
        else if (access.ViewOnly && !LocalViewOnly && access.OwnerName is { } holder)
        {
            label = $"Held by {holder}";
            tone = AgentStatusKind.Working;
            action = ControlAction.TakeControl;
            primary = access.HasForeignDisplay;
            detail = $"{holder} controls this pane. Take control to type here.";
        }
        else if (access.ViewOnly || LocalViewOnly)
        {
            label = access.HasForeignDisplay ? $"Viewing - sized by {display}" : "Viewing";
            action = ControlAction.TakeControl;
            primary = true;
            detail = access.ViewOnly ? "Another collaborator controls this pane." : "Follow the current size. You can still type.";
        }
        else if (access.InputOnly)
        {
            label = "Typing";
            tone = AgentStatusKind.Done;
            action = ControlAction.DisplayHere;
            detail = $"You type here; {display} keeps the pane size.";
        }
        else if (access.HasForeignDisplay)
        {
            label = $"Viewing - sized by {display}";
            action = ControlAction.TakeControl;
            detail = "Take control to resize here.";
        }
        else if (access.DisplayMine)
        {
            label = "Controlled here";
            tone = AgentStatusKind.Idle;
            action = ControlAction.ViewOnly;
            detail = "This window sets the pane size. Other authorized windows can still type.";
        }
        else if (access.OwnerName is { } other)
        {
            label = $"Held by {other}";
            tone = AgentStatusKind.Working;
            action = ControlAction.TakeControl;
            primary = access.HasForeignDisplay;
            detail = $"{other} controls this pane. Typing here takes control.";
        }
        else
        {
            action = ControlAction.ViewOnly;
            detail = "Nobody controls this pane. Typing here takes control.";
        }
        if (access.HasForeignDisplay && action != ControlAction.DisplayHere)
            detail += $"\nDisplayed on {display}{(access.DisplayPinned ? " (pinned)" : "")}";
        else if (access.DisplayMine)
            detail += access.DisplayPinned ? "\nPinned to this device's screen" : "\nSized for this device's screen";
        if (isProtected && action == ControlAction.TakeControl)
            detail += $"\nTake control is available in {protectedSeconds}s";

        if (available && isProtected && action == ControlAction.TakeControl)
        {
            if (!_controlCountdown.IsRunning)
                _controlCountdown.Start();
        }
        else
        {
            _controlCountdown.Stop();
        }

        _controlAction = action;
        bool visible = available && _showControlCluster && (label is not null || action != ControlAction.None);
        SetVisible(ControlCluster, visible);
        SetVisible(ControlSeparator, visible && VoiceButton.Visibility == Visibility.Visible);
        if (!visible)
            return;

        SetVisible(ControlStatusBadge, label is not null);
        if (label is not null)
        {
            var profile = StatusVisuals.GetProfile(tone, IsDarkTheme);
            SetText(ControlStatusText, label);
            SetVisible(ControlStatusText, !_compactControlBadge);
            ControlStatusDot.Fill = AgentVisuals.GetBrush(profile.DotColor);
            ControlStatusBadge.Background = AgentVisuals.GetBrush(profile.BadgeBackground);
            ControlStatusBadge.BorderBrush = AgentVisuals.GetBrush(profile.BadgeBorder);
            ControlStatusText.Foreground = AgentVisuals.GetBrush(profile.BadgeTextColor);
        }
        var tooltip = label is null ? detail : $"{label}\n{detail}";
        if (_controlTooltip != tooltip)
        {
            _controlTooltip = tooltip;
            ToolTipService.SetToolTip(ControlStatusBadge, tooltip);
            AutomationProperties.SetName(ControlStatusBadge, tooltip.Replace('\n', ' '));
        }
        UpdateControlActionButton(action, access, primary, isProtected, protectedSeconds);
    }

    private void UpdateControlActionButton(
        ControlAction action, PaneControlAccess access, bool primary, bool isProtected, int protectedSeconds)
    {
        SetVisible(ControlActionButton, action != ControlAction.None);
        if (action == ControlAction.None)
            return;

        var (glyph, text, tooltip) = action switch
        {
            ControlAction.TakeControl => ("\uE7C9", "Take control", isProtected
                ? $"{access.OwnerName ?? PaneControlEvaluator.AnotherCollaborator} just took control. Try again in {protectedSeconds}s."
                : access.HasForeignDisplay
                    ? $"Take control and resize here instead of on {access.DisplayName ?? "another device"}"
                    : "Take control and resize here"),
            ControlAction.DisplayHere => ("\uE7F4", "Display here", "Size this pane for this device's screen"),
            _ => ("\uE7B3", "", "Switch to View mode"),
        };
        if (ControlActionGlyph.Glyph != glyph)
            ControlActionGlyph.Glyph = glyph;
        SetText(ControlActionText, text);
        bool iconOnly = text.Length == 0;
        SetVisible(ControlActionText, !iconOnly);
        double width = iconOnly ? 26 : double.NaN;
        if (!ControlActionButton.Width.Equals(width))
        {
            ControlActionButton.Width = width;
            ControlActionButton.Padding = iconOnly ? new Thickness(0) : new Thickness(9, 0, 10, 0);
        }
        if (_controlActionTooltip != tooltip)
        {
            _controlActionTooltip = tooltip;
            SetButtonLabel(ControlActionButton, tooltip);
        }
        SetEnabled(ControlActionButton, !_controlClaimInFlight && !(action == ControlAction.TakeControl && isProtected));

        var style = (primary, IsDarkTheme);
        if (_controlActionStyle == style)
            return;
        _controlActionStyle = style;
        if (primary)
        {
            ControlActionButton.Style = VoiceStopButton.Style;
            ControlActionButton.ClearValue(Control.BackgroundProperty);
            ControlActionButton.ClearValue(Control.BorderBrushProperty);
        }
        else
        {
            ControlActionButton.ClearValue(FrameworkElement.StyleProperty);
            ControlActionButton.Background = Brush("SubtleFillColorSecondaryBrush");
            ControlActionButton.BorderBrush = AgentVisuals.GetBrush(Colors.Transparent);
        }
    }

    // Panes attached or left at another device's size resize once this device may size them.
    private void ResumeDeferredResizes()
    {
        if (_resizeDeferred.Count == 0)
            return;
        foreach (var paneId in _resizeDeferred.ToArray())
            if (AccessFor(paneId).CanResize)
                RequestControlResize(paneId);
    }

    // Sends this device's grid even when it matches the last one sent: the pane may be at another device's size.
    private void RequestControlResize(string paneId)
    {
        if (AttachmentForPane(paneId) is { } state)
            state.Grid = default;
        _resizeDeferred.Remove(paneId);
        QueueResize();
    }

    private async void ControlActionClicked(object sender, RoutedEventArgs args)
    {
        switch (_controlAction)
        {
            case ControlAction.TakeControl:
                await TakeControlAsync();
                break;
            case ControlAction.DisplayHere:
                await DisplayHereAsync();
                break;
            case ControlAction.ViewOnly:
                await SetViewOnlyAsync();
                break;
        }
    }

    private void ControlStatusClicked(object sender, RoutedEventArgs args)
    {
        var access = _currentControlAccess;
        var menu = new MenuFlyout();
        foreach (var line in (_controlTooltip ?? "").Split('\n', StringSplitOptions.RemoveEmptyEntries))
            menu.Items.Add(new MenuFlyoutItem { Text = line, IsEnabled = false });
        if (menu.Items.Count > 0)
            menu.Items.Add(new MenuFlyoutSeparator());
        if (!access.ReadOnly && !access.InputOnly && (access.ViewOnly || !access.DisplayMine))
        {
            var take = new MenuFlyoutItem
            {
                Text = "Take control",
                Icon = new FontIcon { Glyph = "\uE7C9" },
                IsEnabled = !_controlClaimInFlight && !access.IsProtected(NowUnixMs()),
            };
            take.Click += async (_, _) => await TakeControlAsync();
            menu.Items.Add(take);
        }
        if (!access.ReadOnly && access.InputOnly)
        {
            var displayHere = new MenuFlyoutItem
            {
                Text = "Display here",
                Icon = new FontIcon { Glyph = "\uE7F4" },
                IsEnabled = !_controlClaimInFlight,
            };
            displayHere.Click += async (_, _) => await DisplayHereAsync();
            menu.Items.Add(displayHere);
        }
        var viewOnly = new ToggleMenuFlyoutItem
        {
            Text = "View mode",
            Icon = new FontIcon { Glyph = "\uE7B3" },
            IsChecked = LocalViewOnly,
        };
        viewOnly.Click += async (_, _) =>
        {
            if (LocalViewOnly)
                await TakeControlAsync();
            else
                await SetViewOnlyAsync();
        };
        menu.Items.Add(viewOnly);
        menu.ShowAt(ControlStatusBadge);
    }

    private async Task TakeControlAsync()
    {
        if (_scope is not { } scope || !IsCurrent(scope) || _paneId is not { } paneId || _controlClaimInFlight)
            return;
        var access = AccessFor(paneId);
        if (access.ReadOnly)
        {
            RefreshPaneControlState();
            return;
        }
        if (access.IsProtected(NowUnixMs()))
        {
            RefreshPaneControlState();
            ReportStatus($"{access.OwnerName ?? PaneControlEvaluator.AnotherCollaborator} just took control of this pane. "
                + "Try again in a few seconds.");
            return;
        }
        // Changing display mode does not move an existing input claim.
        if (!access.ViewOnly)
        {
            await DisplayHereAsync();
            return;
        }
        _controlClaimInFlight = true;
        RefreshPaneControlState();
        try
        {
            await EnsurePresenceAsync(scope);
            if (!IsCurrent(scope) || !_active || _paneId != paneId)
                return;
            var result = await _client.ClaimPaneControlAsync(scope.Id, scope.Generation, paneId, ParticipantId, takeDisplay: true);
            if (!IsCurrent(scope))
                return;
            if (!result.Granted)
            {
                ReportStatus("Another collaborator controls this pane. Try again when its protection ends.",
                    InfoBarSeverity.Warning);
                return;
            }
            _paneViewModes[paneId] = false;
            if (result.Snapshot is { } snapshot)
                _collabSnapshot = snapshot;
            if (!_active || !IsPaneVisible(paneId))
                await _client.UpdatePaneDisplayActivityAsync(scope.Id, scope.Generation, paneId, false);
            else
                RestoreFocus();
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            if (IsCurrent(scope) && IsRpcFailure(exception) && !IsStaleReply(exception))
                ReportStatus($"Could not take control: {exception.Message}", InfoBarSeverity.Warning);
        }
        finally
        {
            _controlClaimInFlight = false;
            RefreshPaneControlState();
        }
    }

    private async Task DisplayHereAsync()
    {
        if (_scope is not { } scope || !IsCurrent(scope) || _paneId is not { } paneId || _controlClaimInFlight)
            return;
        _controlClaimInFlight = true;
        RefreshPaneControlState();
        try
        {
            if (!_active)
                return;
            var owners = await _client.SetPaneDisplayOwnerAsync(scope.Id, scope.Generation, paneId, pinned: false);
            if (!IsCurrent(scope))
                return;
            _paneViewModes[paneId] = false;
            if (_collabSnapshot is { } snapshot)
                _collabSnapshot = snapshot with { DisplayOwners = owners };
            if (!_active || !IsPaneVisible(paneId))
                await _client.UpdatePaneDisplayActivityAsync(scope.Id, scope.Generation, paneId, false);
            else
                RequestControlResize(paneId);
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            if (IsCurrent(scope) && !IsStaleReply(exception))
                ReportStatus($"Could not display the pane here: {exception.Message}", InfoBarSeverity.Warning);
        }
        finally
        {
            _controlClaimInFlight = false;
            RefreshPaneControlState();
            RestoreFocus();
        }
    }

    private async Task SetViewOnlyAsync()
    {
        if (_scope is not { } scope || !IsCurrent(scope) || _paneId is not { } paneId)
            return;
        // Stop sizing immediately while keeping authorized input available.
        _paneViewModes[paneId] = true;
        RefreshPaneControlState();
        try
        {
            await _client.ClearPaneDisplayOwnerAsync(scope.Id, scope.Generation, paneId);
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Releasing {paneId} failed: {exception.Message}");
        }
        QueuePresence();
        RefreshPaneControlState();
    }

    private void FlashControlHint(string paneId, PaneControlAccess access, string verb)
    {
        long now = Environment.TickCount64;
        if (now - _lastControlHintMs < 2500)
            return;
        _lastControlHintMs = now;
        var message = access.ReadOnly ? $"Viewing only \u2014 you can't {verb} in this pane"
            : Viewing(paneId) ? $"View only \u2014 click Take control to {verb}"
            : $"{access.OwnerName ?? PaneControlEvaluator.AnotherCollaborator} controls this pane \u2014 click Take control to {verb}";
        _controlHint = message;
        ReportStatus(message);
        _hintDismiss.Stop();
        _hintDismiss.Start();
    }

    private void DismissControlHint()
    {
        if (_controlHint is not null && ShellStatus.IsOpen && ShellStatus.Message == _controlHint)
            ShellStatus.IsOpen = false;
        _controlHint = null;
    }

    private void WireVoice()
    {
        _voiceRecorder.AudioLevelChanged += OnVoiceLevel;
        _voiceRecorder.MaxDurationReached += OnVoiceMaxDuration;
    }

    private async Task RefreshVoiceStatusAsync()
    {
        if (_serverUrl is not { } url)
            return;
        try
        {
            var status = await _client.GetVoiceStatusAsync(url, ServerCookie.Normalize(_authCookie));
            if (_closed || _serverUrl != url)
                return;
            _voiceStatus = status;
            UpdateVoiceButton();
            if (_voiceState == VoiceUiState.Draft)
                SetVisible(VoiceCleanupButton, status.CleanupAvailable);
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"Voice status unavailable: {exception.Message}");
        }
    }

    // Runs on the capture thread every 50 ms; the UI applies only the latest level.
    private void OnVoiceLevel(double level)
    {
        Volatile.Write(ref _voicePendingLevel, level);
        if (Interlocked.Exchange(ref _voiceLevelQueued, 1) == 0)
            DispatcherQueue.TryEnqueue(ApplyVoiceLevel);
    }

    private void ApplyVoiceLevel()
    {
        Interlocked.Exchange(ref _voiceLevelQueued, 0);
        if (_closed)
            return;
        double level = Math.Clamp(Volatile.Read(ref _voicePendingLevel), 0, 1);
        // Rise at once, fall gently.
        _voiceLevel = level >= _voiceLevel ? level : _voiceLevel * 0.7 + level * 0.3;
        VoiceLevelFill.Width = _voiceState == VoiceUiState.Recording ? VoiceLevelTrackWidth * _voiceLevel : 0;
    }

    private void OnVoiceMaxDuration() => OnUi(() => _ = StopVoiceAndTranscribeAsync());

    private void VoiceButtonClicked(object sender, RoutedEventArgs args) => ToggleVoice();
    private async void VoiceStopClicked(object sender, RoutedEventArgs args) => await StopVoiceAndTranscribeAsync();
    private void VoiceCancelClicked(object sender, RoutedEventArgs args) => CancelVoice();
    private void VoiceInsertClicked(object sender, RoutedEventArgs args) => InsertVoiceDraft(submit: false);
    private void VoiceSendClicked(object sender, RoutedEventArgs args) => InsertVoiceDraft(submit: true);
    private async void VoiceCleanupClicked(object sender, RoutedEventArgs args) => await CleanupVoiceDraftAsync();

    private void VoiceDraftKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (args.Key != VirtualKey.Enter
            || InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Shift).HasFlag(CoreVirtualKeyStates.Down))
            return;
        args.Handled = true;
        InsertVoiceDraft(InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control).HasFlag(CoreVirtualKeyStates.Down));
    }

    private void ToggleVoice()
    {
        switch (_voiceState)
        {
            case VoiceUiState.Recording:
                _ = StopVoiceAndTranscribeAsync();
                break;
            case VoiceUiState.Transcribing:
                break;
            default:
                StartVoiceRecording();
                break;
        }
    }

    private void StartVoiceRecording()
    {
        if (_closed || _settingsOpen || _activeDialog is not null)
            return;
        if (_voiceStatus is { Available: false })
        {
            ShowVoiceError("Voice transcription is unavailable on this server.");
            return;
        }
        if (_serverUrl is null || _client.State != BridgeConnectionState.Connected)
        {
            ShowVoiceError("Connect to a Thyra server to use voice input.");
            return;
        }
        // A new recording adds to a draft that is still open.
        _voiceDraftText = _voiceState == VoiceUiState.Draft ? VoiceDraftBox.Text : null;
        try
        {
            _voiceRecorder.Start();
        }
        catch (Exception exception) when (exception is InvalidOperationException or ObjectDisposedException)
        {
            ShowVoiceError(exception.Message);
            return;
        }
        _voiceLevel = 0;
        VoiceLevelFill.Width = 0;
        SetVoiceState(VoiceUiState.Recording);
        _voiceDurationTimer.Start();
    }

    private async Task StopVoiceAndTranscribeAsync()
    {
        if (_voiceState != VoiceUiState.Recording || !_voiceRecorder.IsRecording)
            return;
        _voiceDurationTimer.Stop();
        var duration = _voiceRecorder.Duration;
        byte[] wav;
        try
        {
            wav = _voiceRecorder.StopAndBuildWav();
        }
        catch (InvalidOperationException exception)
        {
            ShowVoiceError(exception.Message);
            return;
        }
        if (duration < TimeSpan.FromMilliseconds(300))
        {
            RestoreVoiceDraftOr("The recording was too short. Press Ctrl+Shift+M, speak, then press it again.");
            return;
        }
        if (_serverUrl is not { } url)
        {
            ShowVoiceError("Connect to a Thyra server to use voice input.");
            return;
        }

        var cts = RenewVoiceCts();
        SetVoiceState(VoiceUiState.Transcribing);
        string text;
        try
        {
            text = await _client.TranscribeVoiceWavAsync(url, ServerCookie.Normalize(_authCookie), wav, cts.Token);
        }
        catch (OperationCanceledException) when (cts.IsCancellationRequested)
        {
            return;
        }
        catch (Exception exception)
        {
            if (cts == _voiceCts && !_closed)
                ShowVoiceError(exception.Message);
            return;
        }
        if (cts != _voiceCts || _closed)
            return;
        _voiceCts = null;
        cts.Dispose();
        if (text.Length == 0)
        {
            RestoreVoiceDraftOr("No speech was detected.");
            return;
        }
        ShowVoiceDraft(string.IsNullOrWhiteSpace(_voiceDraftText) ? text : $"{_voiceDraftText.TrimEnd()} {text}");
    }

    private async Task CleanupVoiceDraftAsync()
    {
        var text = VoiceDraftBox.Text;
        if (_voiceState != VoiceUiState.Draft || string.IsNullOrWhiteSpace(text) || _serverUrl is not { } url)
            return;
        var cts = RenewVoiceCts();
        SetEnabled(VoiceCleanupButton, false);
        VoiceCleanupButton.Content = "Cleaning up\u2026";
        try
        {
            var result = await _client.CleanupVoiceTextAsync(url, ServerCookie.Normalize(_authCookie), text,
                cancellationToken: cts.Token);
            if (cts == _voiceCts && _voiceState == VoiceUiState.Draft && VoiceDraftBox.Text == text
                && result.Text.Length > 0)
            {
                VoiceDraftBox.Text = result.Text;
                VoiceDraftBox.SelectionStart = result.Text.Length;
            }
        }
        catch (OperationCanceledException) when (cts.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            if (cts == _voiceCts && !_closed)
                ReportStatus($"Voice cleanup failed: {exception.Message}", InfoBarSeverity.Warning);
        }
        finally
        {
            if (cts == _voiceCts)
            {
                _voiceCts = null;
                cts.Dispose();
            }
            if (!_closed)
            {
                VoiceCleanupButton.Content = "Clean up";
                SetEnabled(VoiceCleanupButton, true);
            }
        }
    }

    private void InsertVoiceDraft(bool submit)
    {
        if (_voiceState != VoiceUiState.Draft)
            return;
        var text = VoiceDraftBox.Text.Trim();
        if (text.Length == 0)
        {
            CancelVoice();
            return;
        }
        if (_paneId is not { } paneId || InteractiveTarget(paneId) is not { } target)
        {
            ReportStatus("Open a pane to insert the dictated text.");
            return;
        }
        if (!PrepareInput(paneId, "paste"))
            return;
        _inputBarrier = SendPasteAfterAsync(_inputBarrier, target, text, submit);
        CancelVoice();
    }

    private void CancelVoice()
    {
        CancelVoiceWork();
        if (_voiceRecorder.IsRecording)
            _voiceRecorder.Cancel();
        _voiceDurationTimer.Stop();
        _voiceDraftText = null;
        VoiceDraftBox.Text = "";
        SetVoiceState(VoiceUiState.Idle);
        RestoreFocus();
    }

    private CancellationTokenSource RenewVoiceCts()
    {
        CancelVoiceWork();
        return _voiceCts = new CancellationTokenSource();
    }

    private void CancelVoiceWork()
    {
        _voiceCts?.Cancel();
        _voiceCts?.Dispose();
        _voiceCts = null;
    }

    private void RestoreVoiceDraftOr(string error)
    {
        if (string.IsNullOrWhiteSpace(_voiceDraftText))
            ShowVoiceError(error);
        else
            ShowVoiceDraft(_voiceDraftText);
    }

    private void ShowVoiceDraft(string text)
    {
        _voiceDraftText = null;
        VoiceDraftBox.Text = text;
        SetVisible(VoiceCleanupButton, _voiceStatus?.CleanupAvailable == true);
        SetVoiceState(VoiceUiState.Draft);
        // The box was collapsed until now; focus it once it has a template.
        DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () =>
        {
            if (_closed || _voiceState != VoiceUiState.Draft)
                return;
            VoiceDraftBox.Focus(FocusState.Programmatic);
            VoiceDraftBox.SelectionStart = VoiceDraftBox.Text.Length;
        });
    }

    private void ShowVoiceError(string message)
    {
        _voiceDurationTimer.Stop();
        SetText(VoiceErrorText, message);
        VoiceErrorGlyph.Foreground = AgentVisuals.GetBrush(StatusVisuals.GetProfile(AgentStatusKind.Blocked, IsDarkTheme).DotColor);
        SetVoiceState(VoiceUiState.Error);
    }

    private void SetVoiceState(VoiceUiState state)
    {
        _voiceState = state;
        SetVisible(VoiceDictationBar, state != VoiceUiState.Idle);
        SetVisible(VoiceRecordingPanel, state == VoiceUiState.Recording);
        SetVisible(VoiceBusyPanel, state == VoiceUiState.Transcribing);
        SetVisible(VoiceDraftPanel, state == VoiceUiState.Draft);
        SetVisible(VoiceErrorPanel, state == VoiceUiState.Error);
        VoiceBusyRing.IsActive = state == VoiceUiState.Transcribing;
        if (state == VoiceUiState.Recording)
        {
            VoiceRecordingDot.Fill = AgentVisuals.GetBrush(StatusVisuals.GetProfile(AgentStatusKind.Blocked, IsDarkTheme).DotColor);
            UpdateVoiceRecordingText();
            if (StatusVisuals.AnimationsEnabled)
                (_voicePulse ??= CreatePulse(VoiceRecordingDot)).Begin();
        }
        else
        {
            _voicePulse?.Stop();
            VoiceRecordingDot.Opacity = 1;
        }
        ApplyVoiceBarSurface();
        UpdateVoiceButton();
    }

    private void UpdateVoiceRecordingText()
    {
        if (_voiceState != VoiceUiState.Recording)
            return;
        var elapsed = _voiceRecorder.Duration;
        int remaining = VoiceWav.MaxSeconds - (int)elapsed.TotalSeconds;
        SetText(VoiceRecordingText, remaining <= 30
            ? $"Listening\u2026 {(int)elapsed.TotalMinutes}:{elapsed.Seconds:00} \u00b7 {Math.Max(0, remaining)}s left"
            : $"Listening\u2026 {(int)elapsed.TotalMinutes}:{elapsed.Seconds:00}");
    }

    private static Storyboard CreatePulse(UIElement target)
    {
        var animation = new DoubleAnimation
        {
            From = 1,
            To = 0.3,
            Duration = new Duration(TimeSpan.FromMilliseconds(700)),
            AutoReverse = true,
            RepeatBehavior = RepeatBehavior.Forever,
        };
        Storyboard.SetTarget(animation, target);
        Storyboard.SetTargetProperty(animation, "Opacity");
        var storyboard = new Storyboard();
        storyboard.Children.Add(animation);
        return storyboard;
    }

    private void ApplyVoiceBarSurface()
    {
        if (_voiceState == VoiceUiState.Idle)
            return;
        var (background, border, _, _) = StatusVisuals.FloatingSurface(IsDarkTheme);
        VoiceDictationBar.Background = AgentVisuals.GetBrush(background);
        VoiceDictationBar.BorderBrush = AgentVisuals.GetBrush(border);
    }

    private void UpdateVoiceButton()
    {
        bool recording = _voiceState == VoiceUiState.Recording;
        if (recording)
        {
            var red = StatusVisuals.GetProfile(AgentStatusKind.Blocked, IsDarkTheme);
            VoiceButton.Background = AgentVisuals.GetBrush(red.BadgeBackground);
            VoiceButtonGlyph.Foreground = AgentVisuals.GetBrush(red.DotColor);
        }
        else
        {
            VoiceButton.ClearValue(Control.BackgroundProperty);
            VoiceButtonGlyph.ClearValue(IconElement.ForegroundProperty);
        }
        bool unavailable = _voiceStatus is { Available: false };
        VoiceButton.Opacity = unavailable && !recording ? 0.55 : 1;
        SetEnabled(VoiceButton, _voiceState != VoiceUiState.Transcribing);
        var tooltip = recording ? "Stop and transcribe (Ctrl+Shift+M)"
            : _voiceState == VoiceUiState.Transcribing ? "Transcribing\u2026"
            : unavailable ? "Voice input is unavailable: this server has no transcription configured"
            : "Voice input (Ctrl+Shift+M)";
        if (_voiceButtonTooltip == tooltip)
            return;
        _voiceButtonTooltip = tooltip;
        SetButtonLabel(VoiceButton, tooltip);
    }

    private void WireInspector()
    {
        InspectorHost.Child = _inspectorPanel;
        _inspectorPanel.SetLoader(ListInspectorFilesAsync, ReadInspectorFileAsync);
        _inspectorPanel.SetBinaryLoader(DownloadInspectorFileBytesAsync);
        _inspectorPanel.CloseRequested += OnInspectorCloseRequested;
        _inspectorPanel.PastePathRequested += OnInspectorPastePath;
        _inspectorPanel.CopyTextRequested += OnInspectorCopyText;
        _inspectorPanel.OpenUrlRequested += OpenExternalUrl;
        _inspectorPanel.RichPreviewActiveChanged += OnInspectorRichPreviewChanged;
        SyncInspectorServerContext();
    }

    private void SyncInspectorServerContext()
    {
        var scope = _scope;
        _inspectorPanel.SetServerContext(
            _serverUrl,
            ServerCookie.Normalize(_authCookie),
            scope?.Id,
            scope?.Generation ?? 0);
    }

    private async Task<Wire.FileExplorerList?> ListInspectorFilesAsync(
        string workspaceId, string? path, bool showHidden, CancellationToken cancellationToken)
    {
        if (_scope is not { } scope || !IsCurrent(scope))
            return null;
        return await _client.ListWorkspaceFilesAsync(scope.Id, scope.Generation, workspaceId, path, showHidden,
            cancellationToken);
    }

    private async Task<string?> ReadInspectorFileAsync(string workspaceId, string path, CancellationToken cancellationToken)
    {
        if (_scope is not { } scope || !IsCurrent(scope))
            throw new InvalidOperationException("Thyra is disconnected.");
        return await _client.ReadWorkspaceFileTextAsync(scope.Id, scope.Generation, workspaceId, path, cancellationToken);
    }

    private async Task<(byte[] Bytes, string? ContentType)> DownloadInspectorFileBytesAsync(
        string workspaceId, string path, CancellationToken cancellationToken)
    {
        if (_scope is not { } scope || !IsCurrent(scope) || string.IsNullOrWhiteSpace(_serverUrl))
            throw new InvalidOperationException("Thyra is disconnected.");
        return await _client.DownloadWorkspaceFileBytesAsync(
            _serverUrl, ServerCookie.Normalize(_authCookie), scope.Id, scope.Generation, workspaceId, path,
            cancellationToken);
    }

    private async Task<Wire.TerminalLinkResolveResult?> ResolveUpstreamLinkAsync(
        string paneId, int row, int col, string? linkFrame, CancellationToken cancellationToken)
    {
        if (string.IsNullOrEmpty(linkFrame))
            return null;
        var state = AttachmentForPane(paneId);
        if (state is not { Ready: true, PendingReset: false } || !IsCurrent(state.Target.Scope))
            return null;
        return await _client.ResolveTerminalLinkAsync(
            state.Target.Scope.Id, state.Target.Scope.Generation, state.Target.TerminalId,
            linkFrame, row, col, cancellationToken);
    }

    private async Task<string?> ResolveWorkspaceFileAsync(
        string paneId, string candidate, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(candidate) || _scope is not { } scope || !IsCurrent(scope))
            return null;
        var workspaceId = WorkspaceForPane(paneId)?.WorkspaceId;
        if (string.IsNullOrEmpty(workspaceId))
            return null;
        try
        {
            var resolved = await _client.ResolveWorkspaceFilesAsync(
                scope.Id, scope.Generation, workspaceId, new[] { candidate }, cancellationToken);
            return resolved.TryGetValue(candidate, out var path) ? path : null;
        }
        catch (Exception exception) when (exception is BridgeRpcException or TimeoutException or OperationCanceledException)
        {
            return null;
        }
    }

    private void OnPaneLinkActivated(string paneId, TerminalLinkTarget link)
    {
        if (_closed)
            return;
        if (link.Kind == TerminalLinkKind.HttpUrl)
        {
            OpenExternalUrl(link.Value);
            return;
        }
        OpenInspectorFileForPane(paneId, link.Value, link.Line);
    }

    private void OpenExternalUrl(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
            return;
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch (Exception exception)
        {
            Debug.WriteLine(exception);
            ReportStatus($"Could not open link: {exception.Message}", InfoBarSeverity.Warning);
        }
    }

    private void OpenInspectorFileForPane(string paneId, string path, int? line)
    {
        if (string.IsNullOrWhiteSpace(path))
            return;
        SyncInspectorServerContext();
        if (!_inspectorOpen)
        {
            _inspectorOpen = true;
            ApplyInspectorWidth();
            SetVisible(InspectorHost, true);
            UpdateInspectorButton();
        }
        SyncInspectorWorkspace(paneId);
        _inspectorPanel.OpenFile(path, line);
    }

    private void OnInspectorRichPreviewChanged(bool active)
    {
        if (_inspectorRichPreview == active)
            return;
        _inspectorRichPreview = active;
        if (_inspectorOpen)
            ApplyInspectorWidth();
    }

    private void OnInspectorCloseRequested() => SetInspectorOpen(false);

    private void OnInspectorPastePath(string path)
    {
        if (_paneId is not { } paneId)
            return;
        OnPanePasteTextReady(paneId, path);
        RestoreFocus();
    }

    private void OnInspectorCopyText(string text) => _ = WriteClipboardAsync(text);

    private void InspectorToggleClicked(object sender, RoutedEventArgs args) => ToggleInspector();

    private void ToggleInspector() => SetInspectorOpen(!_inspectorOpen);

    private void SetInspectorOpen(bool open)
    {
        if (_inspectorOpen == open)
            return;
        _inspectorOpen = open;
        if (open)
            ApplyInspectorWidth();
        else
            InspectorColumn.Width = new GridLength(0);
        SetVisible(InspectorHost, open);
        UpdateInspectorButton();
        if (!open)
        {
            RestoreFocus();
            return;
        }
        SyncInspectorServerContext();
        if (!SyncInspectorWorkspace())
            _inspectorPanel.Refresh();
    }

    private void ApplyInspectorWidth()
    {
        double shellWidth = Shell.ActualWidth;
        double width;
        if (_inspectorRichPreview && shellWidth > 0)
        {
            double maxAllowed = Math.Max(InspectorWidth, shellWidth - 360);
            double desired = Math.Clamp(shellWidth * 0.52, 440, 760);
            width = Math.Min(desired, maxAllowed);
        }
        else
        {
            width = Math.Clamp(shellWidth * 0.4, 240, InspectorWidth);
        }
        if (InspectorColumn.Width.Value != width)
            InspectorColumn.Width = new GridLength(width);
        if (_inspectorPanel.Width != width)
            _inspectorPanel.Width = width;
    }

    private WorkspaceInfo? WorkspaceForPane(string? paneId)
    {
        var pane = _panes.FirstOrDefault(candidate => candidate.PaneId == paneId);
        return _workspaces.FirstOrDefault(candidate => candidate.WorkspaceId == pane?.WorkspaceId)
            ?? _workspaces.FirstOrDefault(candidate => candidate.Focused)
            ?? _workspaces.FirstOrDefault();
    }

    // True when the panel switched workspaces, which also reloads it.
    private bool SyncInspectorWorkspace(string? preferredPaneId = null)
    {
        if (!_inspectorOpen)
            return false;
        SyncInspectorServerContext();
        var workspace = WorkspaceForPane(preferredPaneId ?? _paneId);
        var key = (ScopeId: _scope?.Id, WorkspaceId: workspace?.WorkspaceId, Label: workspace?.Label,
            Branch: workspace?.GitBranch, Cwd: workspace?.Cwd);
        if (_inspectorKey == key)
            return false;
        var previous = _inspectorKey;
        _inspectorKey = key;
        bool scopeChanged = previous?.ScopeId != key.ScopeId;
        // Workspace ids repeat across connections.
        if (scopeChanged && previous?.WorkspaceId == key.WorkspaceId)
            _inspectorPanel.SetWorkspace(null, null, null, null);
        _inspectorPanel.SetWorkspace(key.WorkspaceId, key.Label, key.Branch, key.Cwd);
        return scopeChanged || previous?.WorkspaceId != key.WorkspaceId;
    }

    private void UpdateInspectorButton()
    {
        if (_inspectorOpen)
        {
            var accent = new Windows.UI.ViewManagement.UISettings().GetColorValue(Windows.UI.ViewManagement.UIColorType.Accent);
            InspectorToggle.Background = AgentVisuals.GetBrush(AgentVisuals.WithAlpha(accent, 0x2E));
            InspectorGlyph.Foreground = Brush("AccentTextFillColorPrimaryBrush");
        }
        else
        {
            InspectorToggle.ClearValue(Control.BackgroundProperty);
            InspectorGlyph.ClearValue(IconElement.ForegroundProperty);
        }
        SetButtonLabel(InspectorToggle, _inspectorOpen
            ? "Close Workspace Inspector (Ctrl+Shift+I)"
            : "Workspace Inspector (Ctrl+Shift+I)");
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr window);
}
