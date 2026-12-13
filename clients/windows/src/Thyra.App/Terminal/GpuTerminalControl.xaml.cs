using Wire = Thyra.Core.Protocol.Generated;
using System.Buffers;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SharpGen.Runtime;
using Thyra.Core.Models;
using Thyra.Core.Protocol;
using Thyra.Core.Terminal;
using Thyra.Core.Themes;
using Windows.ApplicationModel.DataTransfer;
using Windows.Foundation;
using IStorageItem = Windows.Storage.IStorageItem;
using VirtualKey = Windows.System.VirtualKey;
using Windows.UI.Core;

namespace Thyra.App.Terminal;

public sealed partial class GpuTerminalControl : UserControl
{
    private const double MinFontSize = 6;
    private const double MaxFontSize = 72;
    private const int WheelNotch = 120;
    private const uint DefaultWheelScrollLines = 3;
    private const uint SpiGetWheelScrollLines = 0x0068;
    private const uint WheelPageScroll = uint.MaxValue;
    private static readonly TimeSpan WheelSettingsRefresh = TimeSpan.FromSeconds(2);
    private const double ScrollbarHoldSeconds = 0.90;
    private const double ScrollbarFadeSeconds = 0.35;
    private static readonly TimeSpan FrameTimerLead = TimeSpan.FromMilliseconds(16);
    private static readonly TimeSpan FramePacingTolerance = TimeSpan.FromMilliseconds(1);
    // Voice typing and IMEs read the surrounding text, so committed input stays in the sink until typing pauses.
    private static readonly TimeSpan ImeContextHold = TimeSpan.FromSeconds(3);
    private const double ImeSinkMinWidth = 120;
    private const int MaxHeldFrameBytes = 8 * 1024 * 1024;
    private const int RetainedHeldFrameCapacity = 1024 * 1024;
    private const double MouseClickSlop = 4;
    private const double TouchClickSlop = 16;
    private static readonly TimeSpan LinkProbeDebounce = TimeSpan.FromMilliseconds(45);
    private static readonly TimeSpan LinkActivationTimeout = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan LinkMenuTimeout = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan WorkspaceFileCacheTtl = TimeSpan.FromSeconds(15);
    private const int WorkspaceFileCacheCapacity = 64;

    private readonly AlacrittyTerminalEngine _terminal;
    private readonly DispatcherQueue _dispatcher;
    private readonly DispatcherQueueTimer _imeContextTimer;
    private readonly DispatcherQueueTimer _blinkTimer;
    private readonly DispatcherQueueTimer _frameTimer;
    private readonly DispatcherQueueTimer _scrollbarHoldTimer;
    private readonly DispatcherQueueHandler _queueFrame;
    private readonly Action _scheduleFrame;
    private readonly RenderBackendPolicy _backendPolicy = new();
    private readonly SmoothScrollEngine _smoothScroll = new();
    private readonly ScrollbackRowCache _scrollCache = new();
    private readonly Lock _historyGate = new();
    // Orders frame delivery against the selection hold; taken before the engine and history locks.
    private readonly Lock _feedGate = new();
    private readonly MenuFlyout _menu = new();
    private readonly MenuFlyoutItem _copyItem = new() { Text = "Copy" };
    private readonly MenuFlyoutItem _pasteItem = new() { Text = "Paste" };
    private readonly MenuFlyoutItem _clearItem = new() { Text = "Clear Selection" };
    private readonly MenuFlyoutItem _openLinkItem = new() { Visibility = Visibility.Collapsed };
    private readonly MenuFlyoutItem _copyLinkItem = new() { Visibility = Visibility.Collapsed };
    private readonly MenuFlyoutSeparator _linkSeparator = new() { Visibility = Visibility.Collapsed };
    private readonly DispatcherQueueTimer _linkProbeTimer;
    private readonly DispatcherQueueHandler _refreshLinkHover;
    private readonly Dictionary<string, (string? Path, long Stamp)> _workspaceFileCache = new(StringComparer.Ordinal);

    private TerminalThemePalette _palette;
    private D2DTerminalRenderer? _renderer;
    private ThyraTermMeta _meta;
    private string _fontFamily = "Cascadia Mono";
    private double _fontSize = 14;
    private double _baseFontSize = 14;
    private double _lineHeight = 1.25;
    private double _backgroundOpacity = 0.88;
    private bool _loaded;
    private volatile bool _disposed;
    private bool _renderingSubscribed;
    private int _frameQueued;
    private bool _visualDirty = true;
    private PowerMonitor? _power;
    private RenderBackend? _backend;
    private TerminalRenderMode _renderMode;
    private bool _enableLigatures = true;
    private bool _enableClearType = true;
    private bool _softwareRecoveryPending;
    private long? _lastFrameStart;
    private double _frameMilliseconds;
    private string _rendererSummary = "Alacritty \u00b7 Direct2D starting";
    private bool _graphicsFailed;
    private ulong? _drawnGeneration;
    private bool _focused;
    private bool _blinkOn = true;
    private bool _composing;
    private bool _textCommitQueued;
    private bool _clearingText;
    private uint _inputRevision;
    private bool _pasteInFlight;
    private long _lastPasteShortcutTicks;
    private int _reportedButtons;
    private int _wheelRemainder;
    private int _zoomWheelRemainder;
    private uint _wheelScrollLines = DefaultWheelScrollLines;
    private long _wheelScrollLinesReadAt;
    private TerminalCellPosition? _lastMousePosition;
    private string _imeSent = string.Empty;
    private int _imeSentCells;
    private string? _imeFontFamily;
    private TerminalCellPosition? _selectionAnchor;
    private TerminalCellPosition? _selectionOrigin;
    private TerminalSelection? _selection;
    private string? _selectionText;
    private int _clickCount;
    private ulong _lastClickTimestamp;
    private Point _lastClickPoint;
    private ArrayBufferWriter<byte> _heldFrame = new();
    private bool _holdFrames;
    private bool _heldEngineFrame;
    private bool _heldHistorySet;
    private bool _heldReset;
    private bool? _heldMouseReporting;
    private Wire.TerminalHistoryViewport? _heldHistory;
    private Wire.TerminalHistoryViewport? _latestHistory;
    private Wire.TerminalHistoryViewport? _presentedHistory;
    private bool _pendingHistoryReset;
    private long _historySeq;
    private int _scrolledLinesFromBottom;
    private int _notifiedScrolledFromBottom;
    private int _cacheEpoch;
    private ulong[] _prevFrameHashes = [];
    private ulong[]? _sharedLiveHashes;
    private int _sharedCols = 80;
    private int _sharedRows = 24;
    private int _prevFrameCols;
    private int _prevFrameRows;
    private ThyraTermCell[] _prevCellsBuffer = [];
    private int _prevCellsCount;
    private byte[] _prevUtf8Buffer = [];
    private int _prevUtf8Count;
    private bool _hasPrevSnapshot;
    private long? _lastAnimationTick;
    private bool _scrollbarVisible;
    private bool _scrollbarFading;
    private double _scrollbarFadeElapsed;
    private float _scrollbarOpacity;
    private float _lastDrawnScrollOffsetPx;
    private float _lastDrawnScrollbarOpacity;
    private long _lastDrawnCacheVersion;
    private float _cellHeightPx = 18f;
    private static readonly TimeSpan TuiWheelWindow = TimeSpan.FromMilliseconds(700);
    private readonly TuiRegionSmoothScrollEngine _tuiSmoothScroll = new();
    private readonly TuiRegionSmoothState _tuiSmoothState = new();
    private long _lastTuiWheelTicks;
    private int _lastTuiWheelSign;
    private ulong[] _tuiPrevHashes = [];
    private byte[] _tuiPrevNonBlank = [];
    private ulong[] _tuiCurrHashes = [];
    private byte[] _tuiCurrNonBlank = [];
    private int _tuiPrevCols;
    private int _tuiPrevRows;
    private float _lastDrawnTuiOffsetPx;
    private Point? _pointerPosition;
    private string? _linkFrame;
    private TerminalLinkTarget? _hoveredLink;
    private bool _hoveredLinkFromUpstream;
    private (int Col, int Row)? _hoveredLinkCell;
    private bool _ctrlHeld;
    private TerminalLinkTarget? _pendingLocalLink;
    private CancellationTokenSource? _linkProbeCts;
    private bool _linkProbeAgain;
    private int _linkProbeVersion;
    private CancellationTokenSource? _linkActivationCts;
    private CancellationTokenSource? _linkMenuCts;
    private int _linkMenuVersion;
    private TerminalLinkTarget? _menuLink;
    private InputCursor? _handCursor;
    private InputCursor? _ibeamCursor;
    private InputCursor? _arrowCursor;
    private InputSystemCursorShape? _cursorShape;

    public GpuTerminalControl()
    {
        InitializeComponent();
        _palette = TerminalThemePresets.Resolve(null, ActualTheme != ElementTheme.Light);
        _terminal = new AlacrittyTerminalEngine(Columns, Rows);
        _terminal.SetPalette(_palette);
        _dispatcher = DispatcherQueue;
        _queueFrame = SubscribeFrame;
        _scheduleFrame = ScheduleFrame;
        _frameTimer = _dispatcher.CreateTimer();
        _frameTimer.IsRepeating = false;
        _frameTimer.Tick += OnFrameTimer;
        _scrollbarHoldTimer = _dispatcher.CreateTimer();
        _scrollbarHoldTimer.IsRepeating = false;
        _scrollbarHoldTimer.Interval = TimeSpan.FromSeconds(ScrollbarHoldSeconds);
        _scrollbarHoldTimer.Tick += OnScrollbarHoldTick;
        ActualThemeChanged += (_, _) => Invalidate();
        _blinkTimer = _dispatcher.CreateTimer();
        _blinkTimer.Interval = TimeSpan.FromMilliseconds(530);
        _blinkTimer.Tick += OnBlink;
        _imeContextTimer = _dispatcher.CreateTimer();
        _imeContextTimer.IsRepeating = false;
        _imeContextTimer.Interval = ImeContextHold;
        _imeContextTimer.Tick += OnImeContextTimer;
        _linkProbeTimer = _dispatcher.CreateTimer();
        _linkProbeTimer.IsRepeating = false;
        _linkProbeTimer.Interval = LinkProbeDebounce;
        _linkProbeTimer.Tick += OnLinkProbeTimer;
        _refreshLinkHover = () =>
        {
            if (_ctrlHeld)
                UpdateLinkHover(screenChanged: true);
        };

        Loaded += OnLoaded;
        Unloaded += OnUnloaded;
        GpuPanel.SizeChanged += (_, _) => Invalidate();
        GpuPanel.CompositionScaleChanged += (_, _) => Invalidate();
        TerminalRoot.GotFocus += OnGotFocus;
        TerminalRoot.PreviewKeyDown += OnKeyDown;
        TerminalRoot.PreviewKeyUp += OnKeyUp;
        ImeSink.LostFocus += OnImeLostFocus;
        ImeSink.Paste += OnImePaste;
        ImeSink.TextChanged += (_, _) => QueueTextCommit();
        ImeSink.TextCompositionStarted += (_, _) => BeginComposition();
        ImeSink.TextCompositionChanged += (_, _) => BeginComposition();
        ImeSink.TextCompositionEnded += (_, _) =>
        {
            _composing = false;
            QueueTextCommit();
        };

        TerminalRoot.PointerPressed += OnPointerPressed;
        TerminalRoot.PointerMoved += OnPointerMoved;
        TerminalRoot.PointerReleased += OnPointerReleased;
        TerminalRoot.PointerCaptureLost += OnPointerCaptureLost;
        TerminalRoot.PointerCanceled += OnPointerCaptureLost;
        TerminalRoot.PointerExited += (_, _) =>
        {
            _lastMousePosition = null;
            _pointerPosition = null;
            ClearLinkHover();
        };
        TerminalRoot.PointerWheelChanged += OnWheel;
        TerminalRoot.ContextRequested += (_, args) => args.Handled = true;
        TerminalRoot.AllowDrop = true;
        TerminalRoot.DragOver += OnDragOver;
        TerminalRoot.Drop += OnDrop;

        _copyItem.Click += (_, _) => CopySelection();
        _pasteItem.Click += async (_, _) => await PasteFromClipboardAsync();
        _clearItem.Click += (_, _) => ClearSelection();
        var resetItem = new MenuFlyoutItem { Text = "Reset Terminal" };
        resetItem.Click += (_, _) => ResetTerminal();
        _openLinkItem.Click += (_, _) =>
        {
            if (_menuLink is { } link && !_disposed)
                LinkActivated?.Invoke(link);
        };
        _copyLinkItem.Click += (_, _) =>
        {
            if (_menuLink is { } link && !_disposed)
                CopyRequested?.Invoke(link.Value);
        };
        _menu.Items.Add(_openLinkItem);
        _menu.Items.Add(_copyLinkItem);
        _menu.Items.Add(_linkSeparator);
        _menu.Items.Add(_copyItem);
        _menu.Items.Add(_pasteItem);
        _menu.Items.Add(_clearItem);
        _menu.Items.Add(new MenuFlyoutSeparator());
        _menu.Items.Add(resetItem);
        _menu.Closed += (_, _) =>
        {
            _linkMenuVersion++;
            _linkMenuCts?.Cancel();
            _linkMenuCts = null;
            FocusTerminal();
        };

        if (_terminal.Error is { } error)
            ShowStatus(error);
    }

    internal Func<bool>? AcceptsInput { get; set; }
    private bool CanSendInput => !_disposed && AcceptsInput?.Invoke() != false;

    public event Action<byte[]>? InputReady;
    public event Action<int, int>? GridSizeChanged;
    public event Action<int>? ScrollRequested;
    public event Action<int>? ScrolledFromBottomChanged;
    public event Action<string>? CopyRequested;
    public event Func<Task<string?>>? PasteRequested;
    /// <summary>
    /// Receives pasted text for mode-aware delivery to the pane. Without a handler, the text is written to the
    /// PTY directly and is bracketed only when the local grid reports bracketed paste mode.
    /// </summary>
    public event Action<string>? PasteTextReady;
    public event Func<IReadOnlyList<IStorageItem>, Task>? FilesDropped;
    /// <summary>Raised on Ctrl+Click over a link or from the link entries of the context menu.</summary>
    public event Action<TerminalLinkTarget>? LinkActivated;

    /// <summary>
    /// Resolves the link under (row, col) of the frame identified by the link frame token through Herdr, which
    /// knows OSC 8 hyperlinks and URLs wrapped across rows.
    /// </summary>
    public Func<int, int, string?, CancellationToken, Task<Wire.TerminalLinkResolveResult?>>? ResolveUpstreamLinkAsync { get; set; }

    /// <summary>Returns the workspace path a file candidate resolves to, or null when no such file exists.</summary>
    public Func<string, CancellationToken, Task<string?>>? ResolveWorkspaceFileAsync { get; set; }

    /// <summary>Stores the <c>link_frame</c> token of the frame being displayed.</summary>
    public void SetLinkFrame(string? linkFrame)
    {
        if (!_dispatcher.HasThreadAccess)
        {
            _dispatcher.TryEnqueue(() => SetLinkFrame(linkFrame));
            return;
        }
        if (_disposed || _linkFrame == linkFrame)
            return;
        _linkFrame = linkFrame;
        if (_ctrlHeld)
            UpdateLinkHover(screenChanged: true);
    }

    public int Columns { get; private set; } = 80;
    public int Rows { get; private set; } = 24;
    public int ScrolledLinesFromBottom => Volatile.Read(ref _scrolledLinesFromBottom);
    internal double TerminalFontSize => _fontSize;
    public bool IsGpuReady => _terminal.Error is null && _renderer?.IsHardware == true;

    public event Action<string>? RendererSummaryChanged;
    internal event Action? FontZoomChanged;

    public string RendererSummary => _terminal.Error ?? _rendererSummary;

    public string DiagnosticsSummary
    {
        get
        {
            if (_backend is not { } backend || _renderer is not { IsReady: true } renderer)
                return RendererSummary;

            string cap = backend switch
            {
                RenderBackend.PowerSaver => " \u00b7 30 fps cap",
                RenderBackend.Cpu or RenderBackend.GpuFallback => " \u00b7 60 fps cap",
                _ => "",
            };
            return $"{BackendLabel(backend)} \u00b7 {_frameMilliseconds:F1} ms/frame \u00b7 Atlas {renderer.AtlasKilobytes} KB \u00b7 {Columns}x{Rows}{cap}";
        }
    }

    public void FeedAnsi(ReadOnlySpan<byte> bytes) => FeedFrame(bytes);

    public void FeedFrame(byte[] ansiBytes, bool reset = false) =>
        FeedFrame(ansiBytes, reset, history: null);

    public void FeedFrame(byte[] ansiBytes, bool reset, Wire.TerminalHistoryViewport? history) =>
        FeedFrame(ansiBytes.AsSpan(), mouseReporting: null, resetBeforeFeed: reset, history: history);

    public void FeedFrame(ReadOnlySpan<byte> ansiBytes, bool? mouseReporting = null, bool resetBeforeFeed = false,
        Wire.TerminalHistoryViewport? history = null)
    {
        if (_disposed || _terminal.Error is not null)
            return;

        lock (_feedGate)
        {
            if (_holdFrames && HoldFrame(ansiBytes, mouseReporting, resetBeforeFeed, history))
                return;
            ApplyFrame(ansiBytes, mouseReporting, resetBeforeFeed, history);
        }
    }

    // A drag selection keeps the grid it started on: frames are held in arrival order and presented on release.
    private bool HoldFrame(ReadOnlySpan<byte> ansiBytes, bool? mouseReporting, bool resetBeforeFeed,
        Wire.TerminalHistoryViewport? history)
    {
        if (ansiBytes.IsEmpty && mouseReporting is null && !resetBeforeFeed)
        {
            if (history is not null)
            {
                _heldHistory = history;
                _heldHistorySet = true;
            }
            return true;
        }

        if (resetBeforeFeed)
        {
            _heldFrame.ResetWrittenCount();
            _heldReset = true;
        }
        else if (_heldFrame.WrittenCount + ansiBytes.Length > MaxHeldFrameBytes)
        {
            _holdFrames = false;
            FlushHeldFramesLocked();
            return false;
        }

        _heldFrame.Write(ansiBytes);
        _heldMouseReporting = mouseReporting;
        _heldHistory = history;
        _heldEngineFrame = true;
        _heldHistorySet = true;
        return true;
    }

    private void HoldFrames()
    {
        lock (_feedGate)
            _holdFrames = true;
    }

    private void ReleaseHeldFrames()
    {
        lock (_feedGate)
        {
            _holdFrames = false;
            FlushHeldFramesLocked();
        }
    }

    private void DiscardHeldFrames()
    {
        lock (_feedGate)
            ClearHeldFramesLocked();
    }

    private void FlushHeldFramesLocked()
    {
        if (!_heldEngineFrame && !_heldHistorySet)
            return;

        bool engineFrame = _heldEngineFrame;
        bool reset = _heldReset;
        bool? mouseReporting = _heldMouseReporting;
        var history = _heldHistory;
        try
        {
            if (_disposed || _terminal.Error is not null)
                return;
            if (engineFrame)
                ApplyFrame(_heldFrame.WrittenSpan, mouseReporting, reset, history);
            else
                ApplyFrame(ReadOnlySpan<byte>.Empty, mouseReporting: null, resetBeforeFeed: false, history);
        }
        finally
        {
            ClearHeldFramesLocked();
        }
    }

    private void ClearHeldFramesLocked()
    {
        if (_heldFrame.Capacity > RetainedHeldFrameCapacity)
            _heldFrame = new ArrayBufferWriter<byte>();
        else
            _heldFrame.ResetWrittenCount();
        _heldEngineFrame = false;
        _heldHistorySet = false;
        _heldReset = false;
        _heldMouseReporting = null;
        _heldHistory = null;
    }

    private void ApplyFrame(ReadOnlySpan<byte> ansiBytes, bool? mouseReporting, bool resetBeforeFeed,
        Wire.TerminalHistoryViewport? history)
    {
        if (ansiBytes.IsEmpty && mouseReporting is null && !resetBeforeFeed)
        {
            if (history is null)
                return;

            lock (_historyGate)
            {
                _latestHistory = history;
                _historySeq++;
            }
            UpdateScrolledFromBottom(history);
            _scheduleFrame();
            return;
        }

        bool callbackRan = false;
        _terminal.FeedFrame(ansiBytes, mouseReporting, resetBeforeFeed, () =>
        {
            callbackRan = true;
            lock (_historyGate)
            {
                if (resetBeforeFeed)
                    _pendingHistoryReset = true;
                _latestHistory = history;
                _historySeq++;
            }
            UpdateScrolledFromBottom(history);
            _scheduleFrame();
        });

        if (!callbackRan && history is not null)
        {
            lock (_historyGate)
            {
                _latestHistory = history;
                _historySeq++;
            }
            UpdateScrolledFromBottom(history);
            _scheduleFrame();
        }
    }

    public void IngestHistoryAnsi(string ansiText, Wire.TerminalHistoryViewport? currentHistory = null)
    {
        if (_disposed || string.IsNullOrEmpty(ansiText) || _terminal.Error is not null)
            return;

        int epoch = Volatile.Read(ref _cacheEpoch);
        var palette = Volatile.Read(ref _palette);

        Wire.TerminalHistoryViewport? history;
        ulong[]? liveHashes;
        int cols;
        int rows;
        lock (_historyGate)
        {
            history = currentHistory ?? _latestHistory;
            cols = history is { Cols: > 0 } ? (int)history.Cols : Math.Max(2, _sharedCols);
            rows = history is { Rows: > 0 } ? (int)history.Rows : Math.Max(1, _sharedRows);
            liveHashes = _sharedLiveHashes;
        }

        byte[] utf8 = Encoding.UTF8.GetBytes(ansiText);
        int currentTop = (int)(history?.Top ?? 0);
        int currentTotal = (int)(history?.Total ?? 0);
        int revision = (int)(history?.Revision ?? 0);

        _ = Task.Run(() =>
        {
            if (_disposed || Volatile.Read(ref _cacheEpoch) != epoch)
                return;

            int added = _scrollCache.IngestHistoryAnsi(
                utf8,
                cols,
                currentTop,
                currentTotal,
                revision,
                palette,
                liveHashes,
                rows,
                isStillValid: () => !_disposed && Volatile.Read(ref _cacheEpoch) == epoch);

            if (added > 0 && !_disposed && Volatile.Read(ref _cacheEpoch) == epoch &&
                Math.Abs(_smoothScroll.VisualOffsetPx) >= 0.05)
            {
                _scheduleFrame();
            }
        });
    }

    public void JumpToLiveBottom()
    {
        if (_disposed)
            return;
        if (!_dispatcher.HasThreadAccess)
        {
            _dispatcher.TryEnqueue(JumpToLiveBottom);
            return;
        }

        _smoothScroll.SnapToZero(animate: true);
        int fromBottom = ScrolledLinesFromBottom;
        if (fromBottom > 0)
            ScrollRequested?.Invoke(-fromBottom);
        _lastAnimationTick ??= Stopwatch.GetTimestamp();
        Invalidate();
    }

    private void UpdateScrolledFromBottom(Wire.TerminalHistoryViewport? history)
    {
        int fromBottom = history is { Total: > 0 } h
            ? (int)Math.Max(0, h.Total - h.Rows - h.Top)
            : 0;
        int previous = Interlocked.Exchange(ref _scrolledLinesFromBottom, fromBottom);
        if (previous == fromBottom)
            return;

        if (_dispatcher.HasThreadAccess)
            NotifyScrolledFromBottom();
        else
            _dispatcher.TryEnqueue(NotifyScrolledFromBottom);
    }

    private void NotifyScrolledFromBottom()
    {
        if (_disposed)
            return;
        int current = Volatile.Read(ref _scrolledLinesFromBottom);
        if (current == _notifiedScrolledFromBottom)
            return;
        _notifiedScrolledFromBottom = current;
        ScrolledFromBottomChanged?.Invoke(current);
    }

    public void ResetTerminal()
    {
        if (_disposed)
            return;
        DiscardHeldFrames();
        _terminal.Reset();
        _smoothScroll.Reset();
        _scrollCache.Clear();
        Interlocked.Increment(ref _cacheEpoch);
        lock (_historyGate)
        {
            _latestHistory = null;
            _pendingHistoryReset = true;
            _sharedLiveHashes = null;
            _historySeq++;
        }
        UpdateScrolledFromBottom(null);
        if (!_dispatcher.HasThreadAccess)
        {
            _dispatcher.TryEnqueue(ResetView);
            return;
        }

        ResetView();
    }

    private void ResetView()
    {
        if (_disposed)
            return;
        _smoothScroll.Reset();
        _scrollCache.Clear();
        _presentedHistory = null;
        _prevFrameHashes = [];
        _hasPrevSnapshot = false;
        ResetTuiSmoothScroll();
        _tuiPrevRows = 0;
        _lastAnimationTick = null;
        _linkFrame = null;
        _workspaceFileCache.Clear();
        StopScrollbar();
        ResetInputState();
        Invalidate();
    }

    internal void ResetFontZoom() => SetFontZoom(_baseFontSize);

    private void SetFontZoom(double size)
    {
        if (_fontSize == size)
            return;
        _fontSize = size;
        _smoothScroll.Reset();
        ResetTuiSmoothScroll();
        FontZoomChanged?.Invoke();
        Invalidate();
    }

    internal void RefreshDisplay()
    {
        if (_renderer?.DisplayChanged() == true)
            Invalidate();
    }

    internal void ResetInputState()
    {
        _inputRevision++;
        _reportedButtons = 0;
        _lastMousePosition = null;
        _wheelRemainder = 0;
        _zoomWheelRemainder = 0;
        _smoothScroll.Reset();
        ResetTuiSmoothScroll();
        _clickCount = 0;
        ClearLinkHover();
        CancelLinkRequests();
        ClearSelection();
        TerminalRoot.ReleasePointerCaptures();
        ClearImeText();
    }

    public void ApplyAppearance(TerminalThemePalette palette, string fontFamily, double fontSize,
        double lineHeight, double backgroundOpacity, bool enableLigatures = true, bool enableClearType = true,
        TerminalRenderMode renderMode = TerminalRenderMode.Auto)
    {
        if (!_dispatcher.HasThreadAccess)
        {
            _dispatcher.TryEnqueue(() => ApplyAppearance(palette, fontFamily, fontSize, lineHeight, backgroundOpacity,
                enableLigatures, enableClearType, renderMode));
            return;
        }
        if (_disposed)
            return;

        if (_palette != palette)
        {
            Volatile.Write(ref _palette, palette);
            _terminal.SetPalette(palette);
            _scrollCache.Clear();
            Interlocked.Increment(ref _cacheEpoch);
            _hasPrevSnapshot = false;
            ResetTuiSmoothScroll();
            _tuiPrevRows = 0;
        }
        string family = string.IsNullOrWhiteSpace(fontFamily) ? "Cascadia Mono" : fontFamily.Trim();
        double size = ClampFinite(fontSize, MinFontSize, MaxFontSize, 14);
        double clampedLineHeight = ClampFinite(lineHeight, 0.5, 3, 1.25);
        bool metricsChanged = _fontFamily != family || _baseFontSize != size || _lineHeight != clampedLineHeight;
        if (_fontFamily != family || _baseFontSize != size)
            _fontSize = size;
        if (metricsChanged)
        {
            _smoothScroll.Reset();
            ResetTuiSmoothScroll();
        }
        _fontFamily = family;
        _baseFontSize = size;
        _lineHeight = clampedLineHeight;
        _backgroundOpacity = ClampFinite(backgroundOpacity, 0, 1, 0.88);
        _enableLigatures = enableLigatures;
        _enableClearType = enableClearType;
        if (_renderMode != renderMode)
        {
            _renderMode = renderMode;
            _graphicsFailed = false;
            _softwareRecoveryPending = false;
        }
        Invalidate();
    }

    private static double ClampFinite(double value, double min, double max, double fallback) =>
        double.IsFinite(value) ? Math.Clamp(value, min, max) : fallback;

    public void FocusTerminal()
    {
        if (_loaded && !_disposed)
            ImeSink.Focus(FocusState.Programmatic);
    }

    public void CopySelection()
    {
        if (_disposed || _selection is not { } selection || CopyRequested is not { } copy)
            return;

        // The text captured when the selection ended is what was highlighted, even if frames have moved it since.
        string text = _selectionText ?? ExtractDisplayedText(selection);
        if (text.Length == 0)
            return;
        copy(text);
        ClearSelection();
    }

    public async Task PasteFromClipboardAsync()
    {
        if (!CanSendInput || _pasteInFlight || PasteRequested is not { } request)
            return;

        uint revision = _inputRevision;
        _pasteInFlight = true;
        try
        {
            var text = await request();
            if (!string.IsNullOrEmpty(text) && revision == _inputRevision)
                PasteText(text);
        }
        catch (Exception error) when (error is COMException || error is UnauthorizedAccessException)
        {
            Debug.WriteLine(error);
        }
        finally
        {
            _pasteInFlight = false;
        }
    }

    public void PasteText(string text)
    {
        if (!_dispatcher.HasThreadAccess)
        {
            _dispatcher.TryEnqueue(() => PasteText(text));
            return;
        }
        if (string.IsNullOrEmpty(text) || !CanSendInput)
            return;

        CommitText();
        ClearImeText();
        DeliverPaste(text);
    }

    /// <summary>Writes pasted text straight to the PTY, bypassing <see cref="PasteTextReady"/>.</summary>
    internal void PasteTextDirect(string text)
    {
        if (!_dispatcher.HasThreadAccess)
        {
            _dispatcher.TryEnqueue(() => PasteTextDirect(text));
            return;
        }
        if (string.IsNullOrEmpty(text) || !CanSendInput)
            return;
        RefreshMeta();
        Send(VtInputEncoder.EncodePaste(text, _meta.BracketedPaste != 0));
    }

    private void DeliverPaste(string text)
    {
        RefreshMeta();
        SnapScrollOnTyping();
        ClearSelection();
        if (PasteTextReady is { } pasteHandler)
        {
            pasteHandler(text);
            if (!_disposed)
                RestartBlink();
        }
        else
        {
            Send(VtInputEncoder.EncodePaste(text, _meta.BracketedPaste != 0));
        }
    }

    // Shift+Insert, the touch menu and IME paste reach the sink directly; AcceptsReturn would keep only the first line.
    private void OnImePaste(object sender, TextControlPasteEventArgs args)
    {
        args.Handled = true;
        // Skip if PreviewKeyDown already handled this same Ctrl+V / Shift+Insert chord.
        if (_lastPasteShortcutTicks != 0 &&
            Stopwatch.GetElapsedTime(_lastPasteShortcutTicks, Stopwatch.GetTimestamp()).TotalMilliseconds < 120)
            return;
        _ = PasteFromClipboardAsync();
    }

    private void OnDragOver(object sender, DragEventArgs args)
    {
        if (!CanSendInput || FilesDropped is null || !args.DataView.Contains(StandardDataFormats.StorageItems))
        {
            args.AcceptedOperation = DataPackageOperation.None;
            return;
        }

        args.AcceptedOperation = DataPackageOperation.Copy;
        if (args.DragUIOverride is { } overlay)
        {
            overlay.Caption = "Paste image path";
            overlay.IsCaptionVisible = true;
            overlay.IsGlyphVisible = true;
        }
        args.Handled = true;
    }

    private async void OnDrop(object sender, DragEventArgs args)
    {
        if (!CanSendInput || FilesDropped is not { } handler || !args.DataView.Contains(StandardDataFormats.StorageItems))
            return;

        args.Handled = true;
        IReadOnlyList<IStorageItem> items;
        var deferral = args.GetDeferral();
        try
        {
            items = await args.DataView.GetStorageItemsAsync();
        }
        catch (Exception error) when (error is COMException || error is UnauthorizedAccessException)
        {
            Debug.WriteLine(error);
            return;
        }
        finally
        {
            deferral.Complete();
        }

        if (items.Count == 0 || _disposed)
            return;
        FocusTerminal();
        try
        {
            await handler(items);
        }
        catch (Exception error) when (error is COMException || error is UnauthorizedAccessException)
        {
            Debug.WriteLine(error);
        }
    }

    private void OnLoaded(object sender, RoutedEventArgs args)
    {
        if (_disposed)
            return;
        _loaded = true;
        _graphicsFailed = false;
        _softwareRecoveryPending = false;
        _power ??= new PowerMonitor(_dispatcher, CheckBackend);
        Invalidate();
    }

    private void OnUnloaded(object sender, RoutedEventArgs args)
    {
        _loaded = false;
        _power?.Dispose();
        _power = null;
        _backend = null;
        StopScrollbar();
        _lastAnimationTick = null;
        _lastDrawnScrollOffsetPx = 0f;
        _lastDrawnScrollbarOpacity = 0f;
        _lastDrawnCacheVersion = 0;
        _pointerPosition = null;
        ResetInputState();
        ReleaseCursors();
        _focused = false;
        _blinkTimer.Stop();
        CancelFrame();
        _renderer?.Dispose();
        _renderer = null;
        _drawnGeneration = null;
        PublishSummary("Alacritty \u00b7 Direct2D starting");
    }

    public void DisposeTerminal()
    {
        if (!_dispatcher.HasThreadAccess)
        {
            _dispatcher.TryEnqueue(DisposeTerminal);
            return;
        }
        if (_disposed)
            return;
        _disposed = true;
        _power?.Dispose();
        _power = null;
        _frameTimer.Tick -= OnFrameTimer;
        _scrollbarHoldTimer.Stop();
        _scrollbarHoldTimer.Tick -= OnScrollbarHoldTick;
        _blinkTimer.Stop();
        _blinkTimer.Tick -= OnBlink;
        _imeContextTimer.Stop();
        _imeContextTimer.Tick -= OnImeContextTimer;
        CancelFrame();
        lock (_feedGate)
        {
            _holdFrames = false;
            ClearHeldFramesLocked();
        }
        ClearLinkHover();
        CancelLinkRequests();
        _linkProbeTimer.Tick -= OnLinkProbeTimer;
        ReleaseCursors();
        _workspaceFileCache.Clear();
        LinkActivated = null;
        ResolveUpstreamLinkAsync = null;
        ResolveWorkspaceFileAsync = null;
        PasteTextReady = null;
        _smoothScroll.Reset();
        _scrollCache.Clear();
        Interlocked.Increment(ref _cacheEpoch);
        _menu.Hide();
        _renderer?.Dispose();
        _renderer = null;
        _terminal.Dispose();
    }

    private void ShowStatus(string error)
    {
        StatusText.Text = error;
        StatusText.Visibility = Visibility.Visible;
    }

    private void Invalidate()
    {
        _visualDirty = true;
        ScheduleFrame();
    }

    private void ScheduleFrame()
    {
        if (_disposed || Interlocked.Exchange(ref _frameQueued, 1) != 0)
            return;

        if (_dispatcher.HasThreadAccess)
            SubscribeFrame();
        else if (!_dispatcher.TryEnqueue(_queueFrame))
            Interlocked.Exchange(ref _frameQueued, 0);
    }

    private void SubscribeFrame()
    {
        if (!_loaded || _disposed || _graphicsFailed || _terminal.Error is not null)
        {
            Interlocked.Exchange(ref _frameQueued, 0);
            return;
        }
        if (_renderingSubscribed || _frameTimer.IsRunning)
            return;

        var remaining = TimeUntilNextFrame();
        if (remaining > FrameTimerLead)
            ArmFrameTimer(remaining - FrameTimerLead);
        else
            SubscribeCompositionFrame();
    }

    private TimeSpan TimeUntilNextFrame() =>
        _backend is { } backend && _lastFrameStart is long start
            ? RenderBackendPolicy.FrameInterval(backend) - Stopwatch.GetElapsedTime(start)
            : TimeSpan.Zero;

    private void ArmFrameTimer(TimeSpan delay)
    {
        _frameTimer.Interval = delay;
        _frameTimer.Start();
    }

    private void SubscribeCompositionFrame()
    {
        CompositionTarget.Rendering += OnRender;
        _renderingSubscribed = true;
    }

    private void OnFrameTimer(DispatcherQueueTimer sender, object args)
    {
        sender.Stop();
        SubscribeFrame();
    }

    private void UnsubscribeFrame()
    {
        if (!_renderingSubscribed)
            return;
        CompositionTarget.Rendering -= OnRender;
        _renderingSubscribed = false;
    }

    private void CancelFrame()
    {
        _frameTimer.Stop();
        UnsubscribeFrame();
        Interlocked.Exchange(ref _frameQueued, 0);
    }

    private RenderBackend ChooseBackend() =>
        _backendPolicy.Choose(_renderMode, _power?.EnergySaver == true, Stopwatch.GetTimestamp());

    private void CheckBackend()
    {
        if (!_disposed && _loaded && !_graphicsFailed && ChooseBackend() != _backend)
            Invalidate();
    }

    private static string BackendLabel(RenderBackend backend) => backend switch
    {
        RenderBackend.Hardware => "Direct2D GPU",
        RenderBackend.PowerSaver => "CPU (Power Saver)",
        RenderBackend.GpuFallback => "CPU (GPU Fallback)",
        _ => "CPU",
    };

    private void PublishSummary(string summary)
    {
        if (_rendererSummary == summary)
            return;
        _rendererSummary = summary;
        RendererSummaryChanged?.Invoke(summary);
    }

    private void OnRender(object? sender, object args)
    {
        UnsubscribeFrame();
        if (!_loaded || _disposed || GpuPanel.ActualWidth <= 0 || GpuPanel.ActualHeight <= 0)
        {
            _lastAnimationTick = null;
            Interlocked.Exchange(ref _frameQueued, 0);
            return;
        }

        var remaining = TimeUntilNextFrame();
        if (remaining > FramePacingTolerance)
        {
            // Subscribe ahead of the deadline so the next compositor pass can present.
            // Large waits use a timer and never keep the composition callback active.
            if (remaining > FrameTimerLead)
                ArmFrameTimer(remaining - FrameTimerLead);
            else
                SubscribeCompositionFrame();
            return;
        }

        Interlocked.Exchange(ref _frameQueued, 0);
        bool redraw = _visualDirty;
        _visualDirty = false;
        var backend = ChooseBackend();
        bool switching = _backend != backend;
        try
        {
            _renderer ??= new D2DTerminalRenderer(GpuPanel, CompositionHost);
            if (switching)
            {
                // The two software reasons share a device. Crossing the hardware boundary
                // detaches and releases the old swap chain before allocating its replacement.
                if (_backend is null || (_backend == RenderBackend.Hardware) != (backend == RenderBackend.Hardware))
                    _renderer.ReleaseGraphics();
                _backend = backend;
                _lastFrameStart = null;
                _frameMilliseconds = 0;
                _backendPolicy.ResetTiming();
            }

            float scaleX = GpuPanel.CompositionScaleX;
            float scaleY = GpuPanel.CompositionScaleY;
            _renderer.SetFont(_fontFamily, (float)_fontSize, (float)_lineHeight, scaleX, scaleY, _enableLigatures);
            _renderer.Resize(GpuPanel.ActualWidth, GpuPanel.ActualHeight, scaleX, scaleY, _backgroundOpacity < 0.999,
                backend == RenderBackend.Hardware);
            _cellHeightPx = _renderer.CellHeightPx;
            UpdateGrid(_renderer);

            Wire.TerminalHistoryViewport? nextHistory = null;
            bool pendingReset = false;
            ThyraTermMeta capturedMeta = default;
            ReadOnlySpan<ThyraTermCell> cells = default;
            ReadOnlySpan<byte> utf8 = default;
            ReadOnlySpan<ulong> rowHashes = default;
            TerminalFrameColors? colors = null;
            bool captured = false;

            for (int attempt = 0; attempt < 4; attempt++)
            {
                long seqBefore;
                lock (_historyGate)
                    seqBefore = _historySeq;

                if (_disposed || !_terminal.CaptureFrame(out capturedMeta, out cells, out utf8, out rowHashes, out colors))
                    return;

                lock (_historyGate)
                {
                    if (_historySeq == seqBefore || attempt == 3)
                    {
                        nextHistory = _latestHistory;
                        pendingReset = _pendingHistoryReset;
                        _pendingHistoryReset = false;
                        captured = true;
                        break;
                    }
                }
            }

            if (!captured)
                return;

            _meta = capturedMeta;
            bool frameChanged = pendingReset || _drawnGeneration != _meta.Generation || nextHistory != _presentedHistory;
            // Runs after this pass because the hover scan takes its own engine snapshot.
            if (frameChanged && _ctrlHeld)
                _dispatcher.TryEnqueue(_refreshLinkHover);
            if (pendingReset)
            {
                _scrollCache.Clear();
                Interlocked.Increment(ref _cacheEpoch);
                _smoothScroll.Reset();
                StopScrollbar();
                ResetTuiSmoothScroll();
                TrackTuiRegionScroll(cells, utf8, (int)_meta.Cols, (int)_meta.Rows, nextHistory, detect: false);
                _presentedHistory = nextHistory;
                SavePrevSnapshot(cells, utf8, rowHashes, (int)_meta.Cols, (int)_meta.Rows);
                if (nextHistory is not null && nextHistory.Cols == (int)_meta.Cols && nextHistory.Rows == (int)_meta.Rows)
                    _scrollCache.CaptureViewport(nextHistory, cells, utf8, rowHashes);
            }
            else if (frameChanged)
            {
                int cols = (int)_meta.Cols;
                int rows = (int)_meta.Rows;
                if (cols == _prevFrameCols && rows == _prevFrameRows &&
                    _prevFrameHashes.Length == rows && rowHashes.Length == rows)
                {
                    int deltaRows = ScrollShiftDetector.Detect(_presentedHistory, nextHistory, _prevFrameHashes, rowHashes);
                    if (deltaRows != 0)
                    {
                        if (_hasPrevSnapshot)
                        {
                            _scrollCache.RecordShiftOverscan(
                                deltaRows,
                                _prevCellsBuffer.AsSpan(0, _prevCellsCount),
                                _prevUtf8Buffer.AsSpan(0, _prevUtf8Count),
                                _prevFrameHashes,
                                rows,
                                cols);
                        }

                        _smoothScroll.TryReconcileServerScrollShift(deltaRows, _renderer.CellHeightPx);
                    }
                }
                else if (_prevFrameCols > 0 && (cols != _prevFrameCols || rows != _prevFrameRows))
                {
                    _scrollCache.Clear();
                    Interlocked.Increment(ref _cacheEpoch);
                    _smoothScroll.Reset();
                }

                if (nextHistory is not null && nextHistory.Cols == cols && nextHistory.Rows == rows)
                {
                    _scrollCache.CaptureViewport(nextHistory, cells, utf8, rowHashes);
                    if (_presentedHistory is not null && _presentedHistory.Top != nextHistory.Top && nextHistory.Total > nextHistory.Rows)
                        TouchScrollbar(nextHistory);
                }

                // Runs before SavePrevSnapshot so the previous frame's cells are still available as exiting rows.
                TrackTuiRegionScroll(cells, utf8, cols, rows, nextHistory, detect: true);
                SavePrevSnapshot(cells, utf8, rowHashes, cols, rows);
                _presentedHistory = nextHistory;
            }

            long now = Stopwatch.GetTimestamp();
            double dt = _lastAnimationTick is long prevTick
                ? Stopwatch.GetElapsedTime(prevTick, now).TotalSeconds
                : 0.0;

            bool atTop = nextHistory is { Total: > 0 } ht && ht.Top <= 0;
            bool atBottom = nextHistory is { Total: > 0 } hb && hb.Top + hb.Rows >= hb.Total;

            if (_smoothScroll.IsAnimating)
                _smoothScroll.Step(dt > 0.0 ? dt : (1.0 / 120.0), _renderer.CellHeightPx, atTop, atBottom);

            if (_tuiSmoothScroll.Active && !_tuiSmoothScroll.Tick(now))
                _tuiSmoothState.Clear();
            bool tuiActive = _tuiSmoothScroll.Active;
            float tuiOffsetPx = tuiActive ? (float)_tuiSmoothScroll.OffsetPx : 0f;
            if (tuiActive)
            {
                _tuiSmoothState.OffsetPx = tuiOffsetPx;
                _tuiSmoothState.RegionTop = _tuiSmoothScroll.RegionTop;
                _tuiSmoothState.RegionBottom = _tuiSmoothScroll.RegionBottom;
            }

            if (_scrollbarFading)
            {
                _scrollbarFadeElapsed += dt > 0.0 ? Math.Clamp(dt, 0.001, 0.050) : (1.0 / 120.0);
                if (_scrollbarFadeElapsed >= ScrollbarFadeSeconds)
                {
                    _scrollbarOpacity = 0f;
                    _scrollbarFading = false;
                    _scrollbarVisible = false;
                }
                else
                {
                    float t = (float)(_scrollbarFadeElapsed / ScrollbarFadeSeconds);
                    _scrollbarOpacity = Math.Clamp(1f - t * t * (3f - 2f * t), 0f, 1f);
                }
            }

            bool keepAnimating = _smoothScroll.IsAnimating || _scrollbarFading || tuiActive;
            _lastAnimationTick = keepAnimating ? now : null;

            float scrollOffsetPx = (float)_smoothScroll.VisualOffsetPx;
            long cacheVersion = _scrollCache.Version;
            bool scrollOrBarChanged =
                MathF.Round(scrollOffsetPx) != MathF.Round(_lastDrawnScrollOffsetPx) ||
                MathF.Round(tuiOffsetPx) != MathF.Round(_lastDrawnTuiOffsetPx) ||
                MathF.Abs(scrollOffsetPx - _lastDrawnScrollOffsetPx) >= 0.05f ||
                MathF.Abs(_scrollbarOpacity - _lastDrawnScrollbarOpacity) >= 0.001f ||
                (_scrollbarOpacity == 0f && _lastDrawnScrollbarOpacity > 0f) ||
                (MathF.Abs(scrollOffsetPx) >= 0.05f && cacheVersion != _lastDrawnCacheVersion);

            if (!redraw && !switching && !_visualDirty && !frameChanged && !scrollOrBarChanged && _drawnGeneration == _meta.Generation)
            {
                if (keepAnimating)
                    ScheduleFrame();
                return;
            }

            if (_drawnGeneration != _meta.Generation)
                _blinkOn = true;
            TerminalSelection? selection = _selection is { } range
                ? IncludeWideCells(range, cells, (int)_meta.Cols)
                : null;
            long start = Stopwatch.GetTimestamp();
            if (_renderer.Draw(_meta, cells, utf8, rowHashes, _palette, colors, (float)_backgroundOpacity,
                selection, _focused, !_focused || _blinkOn, _enableClearType,
                scrollOffsetPx, _scrollCache, nextHistory, _scrollbarOpacity, tuiActive ? _tuiSmoothState : null,
                _hoveredLink?.Regions))
            {
                var elapsed = Stopwatch.GetElapsedTime(start);
                _lastFrameStart = start;
                _frameMilliseconds = _frameMilliseconds == 0
                    ? elapsed.TotalMilliseconds
                    : 0.85 * _frameMilliseconds + 0.15 * elapsed.TotalMilliseconds;
                if (backend == RenderBackend.Hardware && _backendPolicy.ObserveFrame(start, elapsed))
                    RecoverGraphics(backend);
            }
            _lastDrawnScrollOffsetPx = scrollOffsetPx;
            _lastDrawnTuiOffsetPx = tuiOffsetPx;
            _lastDrawnScrollbarOpacity = _scrollbarOpacity;
            _lastDrawnCacheVersion = cacheVersion;
            UpdateImePosition();
            UpdateBlinkTimer();
            _drawnGeneration = _meta.Generation;
            _softwareRecoveryPending = false;
            StatusText.Visibility = Visibility.Collapsed;
            if (_backend == backend && switching)
                PublishSummary($"Alacritty \u00b7 {BackendLabel(backend)}");
            if (keepAnimating)
                ScheduleFrame();
        }
        catch (Exception error) when (error is SharpGenException or System.Runtime.InteropServices.COMException or
            DllNotFoundException or EntryPointNotFoundException || D2DTerminalRenderer.IsDeviceLoss(error))
        {
            Debug.WriteLine(error);
            if (backend == RenderBackend.Hardware || (D2DTerminalRenderer.IsDeviceLoss(error) && !_softwareRecoveryPending))
            {
                RecoverGraphics(backend);
                return;
            }

            _renderer?.Dispose();
            _renderer = null;
            _backend = null;
            _blinkTimer.Stop();
            StopScrollbar();
            _lastAnimationTick = null;
            _graphicsFailed = true;
            CancelFrame();
            string message = $"Direct2D initialization or rendering failed (0x{error.HResult:X8}).";
            ShowStatus(message);
            PublishSummary(message);
        }
    }

    private void SavePrevSnapshot(
        ReadOnlySpan<ThyraTermCell> cells, ReadOnlySpan<byte> utf8, ReadOnlySpan<ulong> rowHashes, int cols, int rows)
    {
        if (_prevCellsBuffer.Length < cells.Length)
            _prevCellsBuffer = new ThyraTermCell[Math.Max(cells.Length, 256)];
        cells.CopyTo(_prevCellsBuffer);
        _prevCellsCount = cells.Length;

        if (_prevUtf8Buffer.Length < utf8.Length)
            _prevUtf8Buffer = new byte[Math.Max(utf8.Length, 1024)];
        utf8.CopyTo(_prevUtf8Buffer);
        _prevUtf8Count = utf8.Length;

        ulong[] hashes = rowHashes.Length > 0 ? rowHashes.ToArray() : [];
        _prevFrameHashes = hashes;
        _prevFrameCols = cols;
        _prevFrameRows = rows;
        _hasPrevSnapshot = true;

        lock (_historyGate)
        {
            _sharedLiveHashes = hashes.Length > 0 ? hashes : null;
            _sharedCols = cols;
            _sharedRows = rows;
        }
    }

    // Full-screen TUIs (Claude Code) scroll their own region on mouse reports or arrow keys; there is no
    // primary scrollback to smooth, so the region shift is detected from consecutive frames instead.
    private bool UsesTuiRegionScroll(Wire.TerminalHistoryViewport? history) =>
        (_meta.MouseMode > 0 && _meta.SgrMouse != 0) || history is not { Total: > 0 } h || h.Total <= h.Rows;

    /// <param name="linesUp">Positive = wheel scrolled up into older content.</param>
    private void NoteTuiWheel(int linesUp)
    {
        _lastTuiWheelTicks = Stopwatch.GetTimestamp();
        _lastTuiWheelSign = linesUp > 0 ? -1 : 1;
    }

    private void ResetTuiSmoothScroll()
    {
        _lastTuiWheelTicks = 0;
        _lastTuiWheelSign = 0;
        if (!_tuiSmoothScroll.Active && _tuiSmoothState.ExitingRowCount == 0)
            return;
        _tuiSmoothScroll.Reset();
        _tuiSmoothState.Clear();
        Invalidate();
    }

    private void TrackTuiRegionScroll(ReadOnlySpan<ThyraTermCell> cells, ReadOnlySpan<byte> utf8, int cols, int rows,
        Wire.TerminalHistoryViewport? history, bool detect)
    {
        if (cols <= 0 || rows <= 0 || cells.Length < cols * rows || !UsesTuiRegionScroll(history))
        {
            if (_tuiSmoothScroll.Active)
                ResetTuiSmoothScroll();
            _tuiPrevRows = 0;
            return;
        }

        if (_tuiCurrHashes.Length < rows)
        {
            _tuiCurrHashes = new ulong[rows];
            _tuiCurrNonBlank = new byte[rows];
        }
        var currHashes = _tuiCurrHashes.AsSpan(0, rows);
        var currNonBlank = _tuiCurrNonBlank.AsSpan(0, rows);
        ComputeTuiRowSignatures(cells, utf8, cols, currHashes, currNonBlank);

        long now = Stopwatch.GetTimestamp();
        bool sameGrid = cols == _tuiPrevCols && rows == _tuiPrevRows;
        if (!sameGrid)
        {
            if (_tuiSmoothScroll.Active)
                ResetTuiSmoothScroll();
        }
        else if (detect && _lastTuiWheelTicks != 0 &&
                 Stopwatch.GetElapsedTime(_lastTuiWheelTicks, now) <= TuiWheelWindow &&
                 _hasPrevSnapshot && _prevFrameCols == cols && _prevFrameRows == rows &&
                 _prevCellsCount >= cols * rows &&
                 ScrollShiftDetector.DetectTuiScrollRegionShift(
                     _tuiPrevHashes.AsSpan(0, rows), currHashes,
                     _tuiPrevNonBlank.AsSpan(0, rows), currNonBlank, _lastTuiWheelSign) is { } shift)
        {
            double cellHeightPx = Math.Max(1f, _cellHeightPx);
            bool continuing = _tuiSmoothScroll.OnServerShift(shift, cellHeightPx, now);
            if (_tuiSmoothScroll.Active)
            {
                int lines = Math.Abs(shift.ShiftLines);
                int direction = Math.Sign(shift.ShiftLines);
                int regionTop = _tuiSmoothScroll.RegionTop;
                int regionBottom = _tuiSmoothScroll.RegionBottom;
                int firstRow = direction < 0 ? regionBottom - lines + 1 : regionTop;
                int visibleRows = (int)Math.Ceiling(Math.Abs(_tuiSmoothScroll.OffsetPx) / cellHeightPx - 1e-6);
                _tuiSmoothState.CaptureExiting(
                    _prevCellsBuffer.AsSpan(0, _prevCellsCount), _prevUtf8Buffer.AsSpan(0, _prevUtf8Count),
                    cols, firstRow, lines, direction, continuing,
                    Math.Clamp(visibleRows, 1, TuiRegionSmoothScrollEngine.MaxOffsetRows));
                _tuiSmoothState.OffsetPx = (float)_tuiSmoothScroll.OffsetPx;
                _tuiSmoothState.RegionTop = regionTop;
                _tuiSmoothState.RegionBottom = regionBottom;
                _lastAnimationTick ??= now;
            }
            else
            {
                _tuiSmoothState.Clear();
            }
        }

        if (_tuiPrevHashes.Length < rows)
        {
            _tuiPrevHashes = new ulong[rows];
            _tuiPrevNonBlank = new byte[rows];
        }
        currHashes.CopyTo(_tuiPrevHashes);
        currNonBlank.CopyTo(_tuiPrevNonBlank);
        _tuiPrevCols = cols;
        _tuiPrevRows = rows;
    }

    /// <summary>
    /// One pass per row: an FNV-1a hash of what the row looks like (glyphs, colors, attributes) and whether
    /// it shows anything besides the default background.
    /// </summary>
    private static void ComputeTuiRowSignatures(
        ReadOnlySpan<ThyraTermCell> cells, ReadOnlySpan<byte> utf8, int cols, Span<ulong> hashes, Span<byte> nonBlank)
    {
        const ulong offsetBasis = 14695981039346656037UL;
        const ulong prime = 1099511628211UL;
        for (int row = 0; row < hashes.Length; row++)
        {
            ulong hash = offsetBasis;
            bool any = false;
            var line = cells.Slice(row * cols, cols);
            for (int column = 0; column < line.Length; column++)
            {
                var cell = line[column];
                bool glyph = false;
                if (cell.Utf8Len > 0 && (cell.Flags & ThyraCellFlags.Hidden) == 0 &&
                    cell.Utf8Offset + cell.Utf8Len <= (uint)utf8.Length)
                {
                    var text = utf8.Slice((int)cell.Utf8Offset, cell.Utf8Len);
                    if (text.Length != 1 || text[0] != (byte)' ')
                    {
                        glyph = true;
                        foreach (byte b in text)
                            hash = (hash ^ b) * prime;
                    }
                }

                bool hasBg = (cell.Flags & ThyraCellFlags.HasBg) != 0;
                hash = (hash ^ cell.Flags) * prime;
                if (glyph || (cell.Flags & ~ThyraCellFlags.HasBg) != 0)
                    hash = (hash ^ cell.FgArgb) * prime;
                if (hasBg)
                    hash = (hash ^ cell.BgArgb) * prime;
                hash = (hash ^ 0x9E) * prime;
                any |= glyph || hasBg;
            }
            hashes[row] = hash;
            nonBlank[row] = any ? (byte)1 : (byte)0;
        }
    }

    private void TouchScrollbar(Wire.TerminalHistoryViewport? history)
    {
        if (history is not { Total: > 0 } h || h.Total <= h.Rows)
            return;

        _scrollbarVisible = true;
        _scrollbarFading = false;
        _scrollbarFadeElapsed = 0.0;
        _scrollbarOpacity = 1f;
        _scrollbarHoldTimer.Stop();
        _scrollbarHoldTimer.Start();
    }

    private void OnScrollbarHoldTick(DispatcherQueueTimer sender, object args)
    {
        sender.Stop();
        if (_disposed || !_scrollbarVisible)
            return;

        if (_smoothScroll.IsAnimating)
        {
            sender.Start();
            return;
        }

        _scrollbarFading = true;
        _scrollbarFadeElapsed = 0.0;
        _lastAnimationTick ??= Stopwatch.GetTimestamp();
        ScheduleFrame();
    }

    private void StopScrollbar()
    {
        _scrollbarHoldTimer.Stop();
        _scrollbarVisible = false;
        _scrollbarFading = false;
        _scrollbarFadeElapsed = 0.0;
        _scrollbarOpacity = 0f;
    }

    private void SnapScrollOnTyping()
    {
        ResetTuiSmoothScroll();
        if (Math.Abs(_smoothScroll.VisualOffsetPx) >= 0.05 ||
            Math.Abs(_smoothScroll.TargetOffsetPx) >= 0.05 ||
            _smoothScroll.IsAnimating)
        {
            _smoothScroll.SnapToZero(animate: true);
            _lastAnimationTick ??= Stopwatch.GetTimestamp();
            Invalidate();
        }
    }

    private void RecoverGraphics(RenderBackend backend)
    {
        if (backend == RenderBackend.Hardware)
            _backendPolicy.RecordFailure(Stopwatch.GetTimestamp());
        else
            _softwareRecoveryPending = true;
        _renderer?.ReleaseGraphics();
        _backend = null;
        _lastFrameStart = null;
        Invalidate();
    }

    private void UpdateGrid(D2DTerminalRenderer renderer)
    {
        var (cols, rows) = renderer.GridSize();
        if (cols == Columns && rows == Rows)
            return;

        Columns = cols;
        Rows = rows;
        _terminal.Resize(cols, rows);
        _smoothScroll.Reset();
        _scrollCache.Clear();
        Interlocked.Increment(ref _cacheEpoch);
        _presentedHistory = null;
        _prevFrameHashes = [];
        _prevFrameCols = 0;
        _prevFrameRows = 0;
        _hasPrevSnapshot = false;
        _lastDrawnScrollOffsetPx = 0f;
        ResetTuiSmoothScroll();
        _tuiPrevRows = 0;
        lock (_historyGate)
        {
            _sharedLiveHashes = null;
            _sharedCols = cols;
            _sharedRows = rows;
        }
        ClearSelection();
        ClearLinkHover();
        _lastMousePosition = null;
        GridSizeChanged?.Invoke(cols, rows);
    }

    private void UpdateImePosition()
    {
        var renderer = _renderer!;
        double cursorX = renderer.GridLeft + Math.Min(_meta.CursorCol, (uint)(Columns - 1)) * renderer.CellWidth;
        // The sink still holds text the PTY has echoed, so its caret, which anchors the IME candidate window and
        // the voice typing badge, sits after that text.
        double sentWidth = _imeSentCells * renderer.CellWidth;
        double x = Math.Max(renderer.GridLeft, cursorX - sentWidth);
        double offsetDip = _smoothScroll.VisualOffsetPx / renderer.ScaleY;
        double maxY = renderer.GridTop + Math.Max(0, Rows - 1) * renderer.CellHeight;
        double y = Math.Clamp(
            renderer.GridTop + Math.Min(_meta.CursorRow, (uint)(Rows - 1)) * renderer.CellHeight + offsetDip,
            renderer.GridTop,
            maxY);
        Canvas.SetLeft(ImeSink, x);
        Canvas.SetTop(ImeSink, y);
        double width = Math.Max(ImeSinkMinWidth, sentWidth + ImeSinkMinWidth);
        if (ImeSink.Width != width)
            ImeSink.Width = width;
        ImeSink.Height = renderer.CellHeight;
        ImeSink.FontSize = _fontSize;
        if (_imeFontFamily != _fontFamily)
        {
            _imeFontFamily = _fontFamily;
            ImeSink.FontFamily = new FontFamily(_fontFamily);
        }
    }

    private void OnGotFocus(object sender, RoutedEventArgs args)
    {
        if (TerminalRoot.FocusState != FocusState.Unfocused)
            FocusTerminal();
        if (ImeSink.FocusState == FocusState.Unfocused)
            return;

        _focused = true;
        RestartBlink();
    }

    private void OnImeLostFocus(object sender, RoutedEventArgs args)
    {
        _composing = false;
        CommitText();
        ClearImeText();
        ClearLinkHover();
        _focused = false;
        _blinkTimer.Stop();
        _blinkOn = true;
        Invalidate();
    }

    private void UpdateBlinkTimer()
    {
        bool shouldBlink = _focused && _meta.CursorVisible != 0 && _meta.CursorShape != 4 && !_graphicsFailed;
        if (shouldBlink && !_blinkTimer.IsRunning)
            _blinkTimer.Start();
        else if (!shouldBlink && _blinkTimer.IsRunning)
            _blinkTimer.Stop();
    }

    private void OnBlink(DispatcherQueueTimer sender, object args)
    {
        _blinkOn = !_blinkOn;
        Invalidate();
    }

    private void RestartBlink()
    {
        _blinkOn = true;
        _blinkTimer.Stop();
        UpdateBlinkTimer();
        Invalidate();
    }

    private void QueueTextCommit()
    {
        if (_composing || _textCommitQueued || _clearingText || _disposed)
            return;
        _textCommitQueued = _dispatcher.TryEnqueue(CommitText);
    }

    private void BeginComposition()
    {
        _composing = true;
        _imeContextTimer.Stop();
    }

    // The sink keeps what it has sent so text services can revise it in place: a revision deletes the changed
    // tail and types its replacement.
    private void CommitText()
    {
        _textCommitQueued = false;
        if (_disposed || _composing || _clearingText)
            return;

        string text = ImeSink.Text;
        if (text == _imeSent)
            return;

        int common = CommonPrefixLength(_imeSent, text);
        int removed = common < _imeSent.Length ? new StringInfo(_imeSent[common..]).LengthInTextElements : 0;
        string inserted = text[common..];
        if (!CanSendInput)
        {
            ClearImeText();
            return;
        }

        SnapScrollOnTyping();
        ClearSelection();
        if (removed > 0)
        {
            var erase = new byte[removed];
            erase.AsSpan().Fill(0x7f);
            Send(erase);
        }

        if (inserted.AsSpan().IndexOfAny('\r', '\n') >= 0)
        {
            ClearImeText();
            DeliverPaste(inserted);
            return;
        }

        SetImeSent(text);
        if (inserted.Length != 0)
            Send(VtInputEncoder.EncodeText(inserted));
        _imeContextTimer.Stop();
        _imeContextTimer.Start();
    }

    // Compares whole text elements, so a combining mark added to sent text retypes the element it modifies.
    private static int CommonPrefixLength(string sent, string text)
    {
        int common = 0;
        while (common < sent.Length && common < text.Length)
        {
            int length = StringInfo.GetNextTextElementLength(sent.AsSpan(common));
            if (length != StringInfo.GetNextTextElementLength(text.AsSpan(common)) ||
                !sent.AsSpan(common, length).SequenceEqual(text.AsSpan(common, length)))
                break;
            common += length;
        }
        return common;
    }

    private void SetImeSent(string text)
    {
        _imeSent = text;
        _imeSentCells = DisplayCells(text);
    }

    private void ClearImeText()
    {
        _imeContextTimer.Stop();
        SetImeSent(string.Empty);
        if (ImeSink.Text.Length == 0)
            return;
        _clearingText = true;
        try
        {
            ImeSink.Text = string.Empty;
        }
        finally
        {
            _clearingText = false;
        }
    }

    // Drops the retained context once input pauses, so later revisions never reach text the app has consumed.
    private void ResetImeContext()
    {
        if (_composing)
            return;
        CommitText();
        ClearImeText();
    }

    private void OnImeContextTimer(DispatcherQueueTimer sender, object args)
    {
        sender.Stop();
        if (_disposed)
            return;
        if (_composing)
        {
            sender.Start();
            return;
        }
        ResetImeContext();
    }

    private static int DisplayCells(string text)
    {
        int cells = 0;
        foreach (var rune in text.EnumerateRunes())
        {
            var category = Rune.GetUnicodeCategory(rune);
            if (category is UnicodeCategory.NonSpacingMark or UnicodeCategory.EnclosingMark or UnicodeCategory.Format)
                continue;
            cells += IsWide(rune.Value) ? 2 : 1;
        }
        return cells;
    }

    private static bool IsWide(int value) => value is
        >= 0x1100 and <= 0x115F or >= 0x2E80 and <= 0x303E or >= 0x3041 and <= 0x33FF or
        >= 0x3400 and <= 0x4DBF or >= 0x4E00 and <= 0x9FFF or >= 0xA000 and <= 0xA4CF or
        >= 0xAC00 and <= 0xD7A3 or >= 0xF900 and <= 0xFAFF or >= 0xFE30 and <= 0xFE4F or
        >= 0xFF00 and <= 0xFF60 or >= 0xFFE0 and <= 0xFFE6 or >= 0x1F300 and <= 0x1F64F or
        >= 0x1F900 and <= 0x1F9FF or >= 0x20000 and <= 0x3FFFD;

    private async void OnKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (IsControlKey(args.Key))
            UpdateLinkHover(ctrlDown: true);
        if (_disposed)
            return;

        var modifiers = KeyModifiers();
        if (modifiers.Ctrl && modifiers.Alt && IsDown(VirtualKey.RightMenu))
            return; // AltGr belongs to Windows text input.

        int key = (int)args.Key;
        // Copy and font zoom work even in view-only panes and never wait on stale IME composition state.
        if (modifiers.Ctrl && !modifiers.Alt)
        {
            if ((key == (int)VirtualKey.C && (modifiers.Shift || _selection is not null)) ||
                (key == (int)VirtualKey.Insert && !modifiers.Shift && _selection is not null))
            {
                args.Handled = true;
                CopySelection();
                return;
            }
            if (key is 0xbb or 0x6b or 0x6d or 0x30 or 0x60 || (key == 0xbd && !modifiers.Shift))
            {
                args.Handled = true;
                SetFontZoom(key is 0x30 or 0x60 ? _baseFontSize :
                    Math.Clamp(_fontSize + (key is 0xbd or 0x6d ? -1 : 1), MinFontSize, MaxFontSize));
                return;
            }
        }
        else if (!modifiers.Ctrl && !modifiers.Alt && !modifiers.Shift && key == (int)VirtualKey.Escape &&
                 _selection is not null)
        {
            args.Handled = true;
            ClearSelection();
            return;
        }

        if (!CanSendInput)
            return;

        // Explicit paste chords clear any stale IME composition flag so Chinese/CJK IMEs never swallow Ctrl+V.
        if ((modifiers.Ctrl && !modifiers.Alt && key == (int)VirtualKey.V) ||
            (!modifiers.Ctrl && modifiers.Alt && !modifiers.Shift && key == (int)VirtualKey.V) ||
            (!modifiers.Ctrl && !modifiers.Alt && modifiers.Shift && key == (int)VirtualKey.Insert))
        {
            args.Handled = true;
            _composing = false;
            _lastPasteShortcutTicks = Stopwatch.GetTimestamp();
            CommitText();
            await PasteFromClipboardAsync();
            return;
        }

        if (_composing)
            return;

        // Printable keys stay with TextBox so keyboard layouts, dead keys and IMEs can compose them.
        if (!modifiers.Ctrl && !modifiers.Alt && key is not (0x08 or 0x09 or 0x0d or 0x1b or
            >= 0x21 and <= 0x28 or 0x2d or 0x2e or >= 0x70 and <= 0x7b))
            return;

        RefreshMeta();
        var input = VtInputEncoder.EncodeKey(key, modifiers.Ctrl, modifiers.Shift, modifiers.Alt, _meta.AppCursor != 0);
        if (input is null)
            return;

        args.Handled = true;
        ResetImeContext();
        ClearSelection();
        SnapScrollOnTyping();
        Send(input);
    }

    private void OnKeyUp(object sender, KeyRoutedEventArgs args)
    {
        if (IsControlKey(args.Key))
            UpdateLinkHover(ctrlDown: false);
    }

    private static bool IsControlKey(VirtualKey key) =>
        key is VirtualKey.Control or VirtualKey.LeftControl or VirtualKey.RightControl;

    private static (bool Ctrl, bool Shift, bool Alt) KeyModifiers() =>
        (IsDown(VirtualKey.Control), IsDown(VirtualKey.Shift), IsDown(VirtualKey.Menu));

    private static bool IsDown(VirtualKey key) =>
        (InputKeyboardSource.GetKeyStateForCurrentThread(key) & CoreVirtualKeyStates.Down) != 0;

    private void RefreshMeta()
    {
        if (_terminal.CaptureSnapshot(out var meta, out _, out _))
            _meta = meta;
    }

    private void Send(byte[] bytes)
    {
        if (CanSendInput && bytes.Length != 0)
        {
            InputReady?.Invoke(bytes);
            if (!_disposed)
                RestartBlink();
        }
    }

    private bool ReportsMouse(bool shift) => !shift && _meta.MouseMode > 0 && _meta.SgrMouse != 0;

    private TerminalCellPosition CellAt(Point point)
    {
        float width = Math.Max(1, _renderer?.CellWidth ?? 8);
        float height = Math.Max(1, _renderer?.CellHeight ?? 18);
        float scaleY = _renderer?.ScaleY ?? MathF.Max(0.5f, GpuPanel.CompositionScaleY);
        double offsetDip = _smoothScroll.VisualOffsetPx / scaleY;
        return new(
            Math.Clamp((int)Math.Floor((point.X - (_renderer?.GridLeft ?? D2DTerminalRenderer.PaddingX)) / width), 0, Columns - 1),
            Math.Clamp((int)Math.Floor((point.Y - offsetDip - (_renderer?.GridTop ?? D2DTerminalRenderer.PaddingY)) / height), 0, Rows - 1));
    }

    private static int MouseButton(PointerUpdateKind update) => update switch
    {
        PointerUpdateKind.LeftButtonPressed or PointerUpdateKind.LeftButtonReleased => 0,
        PointerUpdateKind.MiddleButtonPressed or PointerUpdateKind.MiddleButtonReleased => 1,
        PointerUpdateKind.RightButtonPressed or PointerUpdateKind.RightButtonReleased => 2,
        _ => -1,
    };

    private void OnPointerPressed(object sender, PointerRoutedEventArgs args)
    {
        if (_disposed)
            return;
        var point = args.GetCurrentPoint(TerminalRoot);
        int button = MouseButton(point.Properties.PointerUpdateKind);
        if (button == 0 && TryActivateLinkOnPress(point.Position))
        {
            args.Handled = true;
            return;
        }
        if (button < 0)
            return;

        FocusTerminal();
        RefreshMeta();

        ResetTuiSmoothScroll();
        ResetImeContext();
        var modifiers = KeyModifiers();
        if (CanSendInput && _selectionAnchor is null && ReportsMouse(modifiers.Shift))
        {
            var position = CellAt(point.Position);
            if (button == 0)
                ClearSelection();
            _reportedButtons |= 1 << button;
            _lastMousePosition = position;
            TerminalRoot.CapturePointer(args.Pointer);
            ReportMouse(button, position, true, modifiers);
        }
        else if (button == 0 && _reportedButtons == 0)
        {
            StartSelection(args.Pointer, point, modifiers.Shift);
        }
        args.Handled = true;
    }

    private void StartSelection(Pointer pointer, PointerPoint point, bool extend)
    {
        ClearLinkHover();
        // Selection is hit-tested against the drawn grid, so a fractional scroll settles before the anchor is chosen.
        if (Math.Abs(_smoothScroll.VisualOffsetPx) >= 0.05 || Math.Abs(_smoothScroll.TargetOffsetPx) >= 0.05 ||
            _smoothScroll.IsAnimating)
        {
            _smoothScroll.Reset();
            Invalidate();
        }

        var position = CellAt(point.Position);
        int clicks = CountClicks(point);
        if (clicks == 2)
        {
            SelectWord(position);
            return;
        }
        if (clicks >= 3)
        {
            SelectLine(position);
            return;
        }

        var anchor = extend && _selection is not null && _selectionOrigin is { } origin ? origin : position;
        if (anchor == position)
            ClearSelection();
        else
            SetSelection(TerminalSelection.Between(anchor, position, Columns));
        _selectionAnchor = anchor;
        _selectionOrigin = anchor;
        _selectionText = null;
        HoldFrames();
        TerminalRoot.CapturePointer(pointer);
    }

    private void EndSelectionDrag()
    {
        if (_selectionAnchor is null)
            return;
        _selectionAnchor = null;
        // Read the text while the grid it was selected on is still displayed, then present the held frames.
        _selectionText = _selection is { } selection ? ExtractDisplayedText(selection) : null;
        ReleaseHeldFrames();
    }

    private int CountClicks(PointerPoint point)
    {
        ulong now = point.Timestamp;
        ulong limit = (ulong)GetDoubleClickTime() * 1000;
        double slop = point.PointerDeviceType == PointerDeviceType.Mouse ? MouseClickSlop : TouchClickSlop;
        var position = point.Position;
        bool repeat = _clickCount > 0 && now >= _lastClickTimestamp && now - _lastClickTimestamp <= limit &&
            Math.Abs(position.X - _lastClickPoint.X) <= slop && Math.Abs(position.Y - _lastClickPoint.Y) <= slop;
        _clickCount = repeat ? _clickCount % 3 + 1 : 1;
        _lastClickTimestamp = now;
        _lastClickPoint = position;
        return _clickCount;
    }

    [DllImport("user32.dll")]
    private static extern uint GetDoubleClickTime();

    private void OnPointerMoved(object sender, PointerRoutedEventArgs args)
    {
        if (_disposed)
            return;
        var pointer = args.GetCurrentPoint(TerminalRoot).Position;
        _pointerPosition = pointer;
        RefreshMeta();
        UpdateLinkHover();
        UpdateCursor();

        var position = CellAt(pointer);
        if (_selectionAnchor is { } anchor)
        {
            if (_selection is not null || anchor != position)
                SetSelection(TerminalSelection.Between(anchor, position, Columns));
            args.Handled = true;
            return;
        }
        if (!CanSendInput || position == _lastMousePosition)
            return;

        var modifiers = KeyModifiers();
        if (!ReportsMouse(modifiers.Shift) || _meta.MouseMode < 2)
            return;
        int button = _reportedButtons == 0 ? 3 : System.Numerics.BitOperations.TrailingZeroCount((uint)_reportedButtons);
        if (button == 3 && _meta.MouseMode != 3)
            return;
        _lastMousePosition = position;
        ReportMouse(32 + button, position, true, modifiers);
        args.Handled = true;
    }

    private void OnPointerReleased(object sender, PointerRoutedEventArgs args)
    {
        if (_disposed)
            return;
        RefreshMeta();

        var point = args.GetCurrentPoint(TerminalRoot);
        int button = MouseButton(point.Properties.PointerUpdateKind);
        if (button < 0)
            return;

        var position = CellAt(point.Position);
        if ((_reportedButtons & (1 << button)) != 0)
        {
            _reportedButtons &= ~(1 << button);
            _lastMousePosition = position;
            if (CanSendInput && ReportsMouse(shift: false))
                ReportMouse(button, position, false, KeyModifiers());
        }
        else if (button == 0 && _selectionAnchor is { } anchor)
        {
            if (_selection is not null || anchor != position)
                SetSelection(TerminalSelection.Between(anchor, position, Columns));
            EndSelectionDrag();
        }
        else if (button == 2 && (!CanSendInput || !ReportsMouse(IsDown(VirtualKey.Shift))))
        {
            _copyItem.IsEnabled = _selection is not null && CopyRequested is not null;
            _pasteItem.IsEnabled = CanSendInput && PasteRequested is not null;
            _clearItem.IsEnabled = _selection is not null;
            PrepareLinkMenu(point.Position);
            _menu.ShowAt(TerminalRoot, new FlyoutShowOptions { Position = point.Position });
        }

        if (_reportedButtons == 0 && _selectionAnchor is null)
            TerminalRoot.ReleasePointerCapture(args.Pointer);
        args.Handled = true;
    }

    private void OnPointerCaptureLost(object sender, PointerRoutedEventArgs args)
    {
        EndSelectionDrag();
        if (_reportedButtons == 0)
            return;

        int pressed = _reportedButtons;
        _reportedButtons = 0;
        RefreshMeta();
        if (!ReportsMouse(shift: false))
            return;

        var point = CellAt(args.GetCurrentPoint(TerminalRoot).Position);
        var modifiers = KeyModifiers();
        for (int button = 0; button < 3; button++)
        {
            if ((pressed & (1 << button)) != 0)
                ReportMouse(button, point, false, modifiers);
        }
    }

    private void OnWheel(object sender, PointerRoutedEventArgs args)
    {
        if (_disposed)
            return;

        var point = args.GetCurrentPoint(TerminalRoot);
        if (point.Properties.IsHorizontalMouseWheel)
            return;

        int rawDelta = point.Properties.MouseWheelDelta;
        if (rawDelta == 0)
            return;

        var modifiers = KeyModifiers();
        if (modifiers.Ctrl && !modifiers.Shift && !modifiers.Alt)
        {
            // Precision touchpads send pinch as many small Ctrl+wheel deltas; zoom once per detent.
            if (Math.Sign(_zoomWheelRemainder) != Math.Sign(rawDelta))
                _zoomWheelRemainder = 0;
            _zoomWheelRemainder += rawDelta;
            if (Math.Abs(_zoomWheelRemainder) >= WheelNotch)
            {
                _zoomWheelRemainder = 0;
                SetFontZoom(Math.Clamp(_fontSize + (rawDelta > 0 ? 1 : -1), MinFontSize, MaxFontSize));
            }
            args.Handled = true;
            return;
        }
        _zoomWheelRemainder = 0;

        if (!CanSendInput)
            return;
        if (_selectionAnchor is not null)
        {
            // Frames are held while dragging, so a scroll could not be shown and would move the hit-test grid.
            args.Handled = true;
            return;
        }

        RefreshMeta();
        if (ReportsMouse(modifiers.Shift))
        {
            _wheelRemainder += rawDelta;
            int steps = _wheelRemainder / WheelNotch;
            _wheelRemainder %= WheelNotch;
            var position = CellAt(point.Position);
            for (int i = 0; i < Math.Abs(steps); i++)
                ReportMouse(steps > 0 ? 64 : 65, position, true, modifiers);
            if (steps != 0)
                NoteTuiWheel(steps);
            args.Handled = true;
            return;
        }

        if (_presentedHistory is { Total: > 0 } history && history.Total > history.Rows)
        {
            _wheelRemainder = 0;
            double cellHeightPx = _renderer is { IsReady: true } renderer
                ? renderer.CellHeightPx
                : Math.Max(1f, _cellHeightPx);

            int linesAbove = (int)Math.Max(0, history.Top);
            int linesBelow = (int)Math.Max(0, history.Total - history.Rows - history.Top);

            int linesToSend = _smoothScroll.OnWheelDelta(rawDelta, cellHeightPx, WheelLinesPerNotch(), linesAbove, linesBelow);
            if (linesToSend != 0)
                ScrollRequested?.Invoke(linesToSend);

            bool hadScrollbar = _scrollbarOpacity > 0.01f;
            TouchScrollbar(history);
            if (_smoothScroll.IsAnimating || _scrollbarOpacity > 0.01f || hadScrollbar)
            {
                _lastAnimationTick ??= Stopwatch.GetTimestamp();
                ScheduleFrame();
            }
        }
        else
        {
            // Alternate-screen / full-screen TUIs without scrollback history: accumulate fractional
            // deltas cleanly into whole-line scroll events without speculatively shifting fixed chrome.
            if (Math.Sign(_wheelRemainder) != Math.Sign(rawDelta))
                _wheelRemainder = 0;
            double linesPerNotch = WheelLinesPerNotch();
            int notchPerLine = Math.Max(1, (int)Math.Round(WheelNotch / Math.Max(1.0, linesPerNotch)));
            _wheelRemainder += rawDelta;
            int linesToSend = _wheelRemainder / notchPerLine;
            _wheelRemainder %= notchPerLine;
            if (linesToSend != 0)
            {
                NoteTuiWheel(linesToSend);
                ScrollRequested?.Invoke(linesToSend);
            }
        }

        args.Handled = true;
    }

    private double WheelLinesPerNotch()
    {
        long now = Stopwatch.GetTimestamp();
        if (_wheelScrollLinesReadAt == 0 || Stopwatch.GetElapsedTime(_wheelScrollLinesReadAt, now) >= WheelSettingsRefresh)
        {
            _wheelScrollLinesReadAt = now;
            _wheelScrollLines = SystemParametersInfoW(SpiGetWheelScrollLines, 0, out uint lines, 0)
                ? lines
                : DefaultWheelScrollLines;
        }

        return _wheelScrollLines switch
        {
            WheelPageScroll => Math.Max(1, Rows),
            0 => DefaultWheelScrollLines,
            var configured => configured,
        };
    }

    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SystemParametersInfoW(uint action, uint param, out uint value, uint winIni);

    private void ReportMouse(int button, TerminalCellPosition position, bool pressed, (bool Ctrl, bool Shift, bool Alt) modifiers) =>
        Send(VtInputEncoder.EncodeSgrMouse(button, position.Column + 1, position.Row + 1, pressed,
            modifiers.Ctrl, modifiers.Shift, modifiers.Alt));

    private void SelectWord(TerminalCellPosition position)
    {
        if (!_terminal.CaptureSnapshot(out var meta, out var cells, out var utf8))
            return;
        int cols = (int)meta.Cols;
        if (cols <= 0 || position.Row >= (int)meta.Rows || position.Column >= cols ||
            cells.Length < (position.Row + 1) * cols)
            return;

        var row = cells.Slice(position.Row * cols, cols);
        int start = position.Column;
        if (start > 0 && (row[start].Flags & ThyraCellFlags.WideSpacer) != 0 &&
            (row[start - 1].Flags & ThyraCellFlags.Wide) != 0)
            start--;

        int end = start;
        int kind = WordKind(row[start], utf8);
        if (kind != 2)
        {
            while (start > 0 && WordKind(row[start - 1], utf8) == kind)
                start--;
            while (end + 1 < row.Length && WordKind(row[end + 1], utf8) == kind)
                end++;
        }
        SelectRange(new(start, position.Row), new(end, position.Row));
    }

    private void SelectLine(TerminalCellPosition position) =>
        SelectRange(new(0, position.Row), new(Math.Max(0, Columns - 1), position.Row));

    private void SelectRange(TerminalCellPosition start, TerminalCellPosition end)
    {
        if (_selectionAnchor is not null)
            EndSelectionDrag();
        var selection = TerminalSelection.Between(start, end, Columns);
        _selectionOrigin = start;
        SetSelection(selection);
        _selectionText = ExtractDisplayedText(selection);
    }

    // Selections are indexed by the control's grid; the snapshot can briefly lag a resize.
    private string ExtractDisplayedText(TerminalSelection selection)
    {
        int columns = Math.Max(1, Columns);
        if (!_terminal.CaptureSnapshot(out var meta, out var cells, out var utf8))
            return string.Empty;
        int cols = (int)meta.Cols;
        int rows = (int)meta.Rows;
        if (cols <= 0 || rows <= 0 || cells.Length < cols * rows)
            return string.Empty;

        int startRow = Math.Max(0, selection.Start) / columns;
        int endRow = Math.Max(0, selection.End) / columns;
        if (startRow >= rows)
            return string.Empty;
        var start = new TerminalCellPosition(Math.Min(Math.Max(0, selection.Start) % columns, cols - 1), startRow);
        var end = endRow >= rows
            ? new TerminalCellPosition(cols - 1, rows - 1)
            : new TerminalCellPosition(Math.Min(Math.Max(0, selection.End) % columns, cols - 1), endRow);
        return ExtractSelectionText(cells, utf8, cols, TerminalSelection.Between(start, end, cols));
    }

    /// <summary>
    /// Reads a selection from the drawn cells: wide-character spacers are skipped, trailing blanks are trimmed
    /// per row and rows are joined with CRLF.
    /// </summary>
    private static string ExtractSelectionText(ReadOnlySpan<ThyraTermCell> cells, ReadOnlySpan<byte> utf8, int cols,
        TerminalSelection selection)
    {
        if (cols <= 0 || cells.Length < cols)
            return string.Empty;
        selection = IncludeWideCells(selection, cells, cols);
        int startRow = selection.Start / cols;
        int endRow = selection.End / cols;
        var text = new StringBuilder();
        var line = new StringBuilder(cols);
        for (int row = startRow; row <= endRow; row++)
        {
            int first = row == startRow ? selection.Start % cols : 0;
            int last = row == endRow ? selection.End % cols : cols - 1;
            line.Clear();
            for (int col = first; col <= last; col++)
            {
                var cell = cells[row * cols + col];
                if ((cell.Flags & ThyraCellFlags.WideSpacer) == 0)
                    AppendCellText(line, cell, utf8);
            }

            int length = line.Length;
            while (length > 0 && line[length - 1] is ' ' or '\t')
                length--;
            if (row != startRow)
                text.Append("\r\n");
            text.Append(line, 0, length);
        }
        return text.ToString();
    }

    private static void AppendCellText(StringBuilder line, ThyraTermCell cell, ReadOnlySpan<byte> utf8)
    {
        if (cell.Utf8Len == 0 || (long)cell.Utf8Offset + cell.Utf8Len > utf8.Length)
        {
            line.Append(' ');
            return;
        }
        var bytes = D2DTerminalRenderer.Utf8(cell, utf8);
        if (bytes.Length == 1 && bytes[0] < 0x80)
            line.Append((char)bytes[0]);
        else
            line.Append(Encoding.UTF8.GetString(bytes));
    }

    private static int WordKind(ThyraTermCell cell, ReadOnlySpan<byte> utf8)
    {
        if ((cell.Flags & ThyraCellFlags.WideSpacer) != 0)
            return 1;
        if (cell.Utf8Len == 0 || (cell.Flags & ThyraCellFlags.Hidden) != 0)
            return 0;
        if (Rune.DecodeFromUtf8(D2DTerminalRenderer.Utf8(cell, utf8), out var rune, out _) != System.Buffers.OperationStatus.Done)
            return 2;
        if (Rune.IsWhiteSpace(rune))
            return 0;
        return Rune.IsLetterOrDigit(rune) || rune.Value == '_' ? 1 : 2;
    }

    private static TerminalSelection IncludeWideCells(TerminalSelection selection, ReadOnlySpan<ThyraTermCell> cells, int cols)
    {
        if (cols <= 0 || cells.Length == 0)
            return selection;
        int last = cells.Length - 1;
        int start = Math.Clamp(selection.Start, 0, last);
        int end = Math.Clamp(selection.End, 0, last);
        if (start > end)
            (start, end) = (end, start);
        if (start % cols != 0 && (cells[start].Flags & ThyraCellFlags.WideSpacer) != 0 &&
            (cells[start - 1].Flags & ThyraCellFlags.Wide) != 0)
            start--;
        if (end % cols != cols - 1 && end < last && (cells[end].Flags & ThyraCellFlags.Wide) != 0 &&
            (cells[end + 1].Flags & ThyraCellFlags.WideSpacer) != 0)
            end++;
        return new(start, end);
    }

    private void SetSelection(TerminalSelection? selection)
    {
        if (_selection == selection)
            return;
        _selection = selection;
        Invalidate();
    }

    private void ClearSelection()
    {
        bool dragging = _selectionAnchor is not null;
        _selectionAnchor = null;
        _selectionText = null;
        SetSelection(null);
        if (dragging)
            ReleaseHeldFrames();
    }

    private bool UpstreamLinksAvailable => ResolveUpstreamLinkAsync is not null && _linkFrame is not null;

    /// <summary>
    /// Tracks the link under the pointer while Ctrl is held. A local scan answers at once; Herdr (OSC 8 and
    /// wrapped URLs) and the workspace file check answer after a short debounce and replace the local result.
    /// </summary>
    private void UpdateLinkHover(bool screenChanged = false, bool? ctrlDown = null)
    {
        if (_disposed || _pointerPosition is not { } pointer || _selectionAnchor is not null || _reportedButtons != 0 ||
            !(ctrlDown ?? IsDown(VirtualKey.Control)) || IsDown(VirtualKey.Menu))
        {
            ClearLinkHover();
            return;
        }

        var position = CellAt(pointer);
        var cell = (position.Column, position.Row);
        bool cellChanged = !_ctrlHeld || _hoveredLinkCell != cell;
        if (!cellChanged && !screenChanged)
            return;
        _ctrlHeld = true;
        _hoveredLinkCell = cell;
        if (cellChanged)
        {
            // Moving within the hovered link keeps it, along with any probe still upgrading it.
            if (!screenChanged && Covers(_hoveredLink, cell))
            {
                UpdateCursor();
                return;
            }
            CancelLinkProbe();
        }

        var local = FindLocalLink(position.Column, position.Row);
        // A Herdr link outlives screen updates until the re-probe against the new frame answers.
        bool keepUpstream = !cellChanged && _hoveredLinkFromUpstream && UpstreamLinksAvailable && Covers(_hoveredLink, cell);
        if (!keepUpstream)
            SetHoveredLink(ImmediateLink(local), fromUpstream: false);
        ScheduleLinkProbe(local);
        UpdateCursor();
    }

    private void ScheduleLinkProbe(TerminalLinkTarget? local)
    {
        if (!UpstreamLinksAvailable && !NeedsFileCheck(local))
            return;
        _pendingLocalLink = local;
        // Screen updates never restart a running debounce or cancel a probe in flight, so a busy pane still resolves.
        if (_linkProbeCts is not null)
            _linkProbeAgain = true;
        else if (!_linkProbeTimer.IsRunning)
            _linkProbeTimer.Start();
    }

    private void OnLinkProbeTimer(DispatcherQueueTimer sender, object args)
    {
        sender.Stop();
        if (!_disposed && _ctrlHeld && _hoveredLinkCell is { } cell)
            _ = ProbeLinkAsync(cell.Col, cell.Row, _pendingLocalLink, _linkProbeVersion);
    }

    private async Task ProbeLinkAsync(int col, int row, TerminalLinkTarget? local, int version)
    {
        var cts = new CancellationTokenSource();
        _linkProbeCts = cts;
        try
        {
            var (link, fromUpstream) = await ResolveLinkAsync(col, row, local, cts.Token);
            if (cts.IsCancellationRequested || version != _linkProbeVersion || !_ctrlHeld)
                return;
            SetHoveredLink(link, fromUpstream);
            UpdateCursor();
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
        }
        finally
        {
            bool current = ReferenceEquals(_linkProbeCts, cts);
            if (current)
                _linkProbeCts = null;
            cts.Dispose();
            if (current && _linkProbeAgain && version == _linkProbeVersion && _ctrlHeld && !_disposed)
            {
                _linkProbeAgain = false;
                _linkProbeTimer.Start();
            }
        }
    }

    private void CancelLinkProbe()
    {
        _linkProbeTimer.Stop();
        _linkProbeCts?.Cancel();
        _linkProbeCts = null;
        _linkProbeAgain = false;
        _linkProbeVersion++;
    }

    private void CancelLinkRequests()
    {
        _linkActivationCts?.Cancel();
        _linkActivationCts = null;
        _linkMenuCts?.Cancel();
        _linkMenuCts = null;
        _linkMenuVersion++;
    }

    private void ClearLinkHover()
    {
        if (_ctrlHeld || _linkProbeCts is not null || _linkProbeTimer.IsRunning)
            CancelLinkProbe();
        _ctrlHeld = false;
        _hoveredLinkCell = null;
        _pendingLocalLink = null;
        SetHoveredLink(null, fromUpstream: false);
        UpdateCursor();
    }

    private void SetHoveredLink(TerminalLinkTarget? link, bool fromUpstream)
    {
        _hoveredLinkFromUpstream = link is not null && fromUpstream;
        if (SameLink(_hoveredLink, link))
            return;
        _hoveredLink = link;
        Invalidate();
    }

    /// <summary>
    /// Resolves the link at a cell: Herdr's answer wins, then a verified workspace file, then the local URL match.
    /// </summary>
    private async Task<(TerminalLinkTarget? Link, bool FromUpstream)> ResolveLinkAsync(int col, int row,
        TerminalLinkTarget? local, CancellationToken ct)
    {
        Task<TerminalLinkTarget?>? fileTask = local is { Kind: TerminalLinkKind.FilePath }
            ? ResolveFileLinkAsync(local, ct)
            : null;
        if (ResolveUpstreamLinkAsync is { } upstream && _linkFrame is { } frame)
        {
            Wire.TerminalLinkResolveResult? info = null;
            try
            {
                info = await upstream(row, col, frame, ct);
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                Debug.WriteLine(error);
            }
            ct.ThrowIfCancellationRequested();
            if (info is not null && await FromUpstreamAsync(info, row, col, ct) is { } resolved)
                return (resolved, true);
        }
        if (fileTask is not null && await fileTask is { } file)
            return (file, false);
        return (local is { Kind: TerminalLinkKind.HttpUrl } ? local : null, false);
    }

    private async Task<TerminalLinkTarget?> FromUpstreamAsync(Wire.TerminalLinkResolveResult info, int row, int col,
        CancellationToken ct)
    {
        IReadOnlyList<TerminalLinkRegion> regions = info.Regions is { Count: > 0 }
            ? info.Regions.Select(r => new TerminalLinkRegion((int)r.Row, (int)r.StartCol, (int)r.EndCol)).ToArray()
            : new[] { new TerminalLinkRegion(row, col, col) };
        if (!string.IsNullOrWhiteSpace(info.Uri))
        {
            if (TerminalLinkDetector.NormalizeHyperlinkUrl(info.Uri) is { } url)
                return new TerminalLinkTarget(TerminalLinkKind.HttpUrl, url, null, regions);
            if (TerminalLinkDetector.TryParseFileUriPath(info.Uri) is { } path)
            {
                string? resolved = null;
                try
                {
                    resolved = await ResolveWorkspaceFileCachedAsync(path, ct);
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                    Debug.WriteLine(error);
                }
                return new TerminalLinkTarget(TerminalLinkKind.FilePath, resolved ?? path, null, regions);
            }
        }
        if (!string.IsNullOrWhiteSpace(info.Url) && TerminalLinkDetector.SanitizeHttpUrl(info.Url) is { } wrapped)
            return new TerminalLinkTarget(TerminalLinkKind.HttpUrl, wrapped, null, regions);
        return null;
    }

    private async Task<TerminalLinkTarget?> ResolveFileLinkAsync(TerminalLinkTarget local, CancellationToken ct)
    {
        try
        {
            string? path = await ResolveWorkspaceFileCachedAsync(local.Value, ct);
            return path is null ? null : local with { Value = path };
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            Debug.WriteLine(error);
            return null;
        }
    }

    private async Task<string?> ResolveWorkspaceFileCachedAsync(string candidate, CancellationToken ct)
    {
        if (TryGetCachedFile(candidate, out var cached))
            return cached;
        if (ResolveWorkspaceFileAsync is not { } resolve)
            return null;
        string? path = await resolve(candidate, ct);
        if (!_disposed)
            CacheFile(candidate, path);
        return path;
    }

    private bool NeedsFileCheck(TerminalLinkTarget? local) =>
        local is { Kind: TerminalLinkKind.FilePath } && ResolveWorkspaceFileAsync is not null &&
        !TryGetCachedFile(local.Value, out _);

    // URLs are usable as matched; file paths only once the workspace has confirmed them.
    private TerminalLinkTarget? ImmediateLink(TerminalLinkTarget? local) => local switch
    {
        { Kind: TerminalLinkKind.HttpUrl } => local,
        TerminalLinkTarget { Kind: TerminalLinkKind.FilePath } file when TryGetCachedFile(file.Value, out var path) &&
            path is not null => file with { Value = path },
        _ => null,
    };

    private bool TryGetCachedFile(string candidate, out string? path)
    {
        if (_workspaceFileCache.TryGetValue(candidate, out var entry))
        {
            if (Stopwatch.GetElapsedTime(entry.Stamp) < WorkspaceFileCacheTtl)
            {
                path = entry.Path;
                return true;
            }
            _workspaceFileCache.Remove(candidate);
        }
        path = null;
        return false;
    }

    private void CacheFile(string candidate, string? path)
    {
        if (_workspaceFileCache.Count >= WorkspaceFileCacheCapacity && !_workspaceFileCache.ContainsKey(candidate))
        {
            string? oldest = null;
            long oldestStamp = long.MaxValue;
            foreach (var (key, entry) in _workspaceFileCache)
            {
                if (entry.Stamp < oldestStamp)
                    (oldest, oldestStamp) = (key, entry.Stamp);
            }
            if (oldest is not null)
                _workspaceFileCache.Remove(oldest);
        }
        _workspaceFileCache[candidate] = (path, Stopwatch.GetTimestamp());
    }

    private TerminalLinkTarget? FindLocalLink(int column, int row)
    {
        if (!_terminal.CaptureSnapshot(out var meta, out var cells, out var utf8))
            return null;
        int cols = (int)meta.Cols;
        if (cols <= 0 || row < 0 || row >= (int)meta.Rows || column < 0 || column >= cols ||
            cells.Length < (row + 1) * cols)
            return null;

        var line = cells.Slice(row * cols, cols);
        if (column > 0 && (line[column].Flags & ThyraCellFlags.WideSpacer) != 0)
            column--;
        var text = new StringBuilder(cols);
        var charToCol = new List<int>(cols);
        for (int col = 0; col < cols; col++)
        {
            var cell = line[col];
            if ((cell.Flags & ThyraCellFlags.WideSpacer) != 0)
                continue;
            int start = text.Length;
            if ((cell.Flags & ThyraCellFlags.Hidden) != 0)
                text.Append(' ');
            else
                AppendCellText(text, cell, utf8);
            for (int i = start; i < text.Length; i++)
                charToCol.Add(col);
        }
        return TerminalLinkDetector.FindLinkAtColumn(text.ToString(), row, column, charToCol.ToArray());
    }

    private static bool Covers(TerminalLinkTarget? link, (int Col, int Row) cell)
    {
        if (link is null)
            return false;
        var regions = link.Regions;
        for (int i = 0; i < regions.Count; i++)
        {
            var region = regions[i];
            if (region.Row == cell.Row && cell.Col >= region.StartCol && cell.Col <= region.EndCol)
                return true;
        }
        return false;
    }

    private static bool SameLink(TerminalLinkTarget? a, TerminalLinkTarget? b)
    {
        if (ReferenceEquals(a, b))
            return true;
        if (a is null || b is null || a.Kind != b.Kind || a.Line != b.Line || a.Value != b.Value ||
            a.Regions.Count != b.Regions.Count)
            return false;
        for (int i = 0; i < a.Regions.Count; i++)
        {
            if (a.Regions[i] != b.Regions[i])
                return false;
        }
        return true;
    }

    /// <summary>
    /// Ctrl+Click opens a link known at once; otherwise a one-shot resolve opens it when it answers. The press is
    /// kept from selection and the PTY unless an app reporting the mouse may want a Ctrl+Click that is no link.
    /// </summary>
    private bool TryActivateLinkOnPress(Point position)
    {
        var modifiers = KeyModifiers();
        if (!modifiers.Ctrl || modifiers.Alt || _selectionAnchor is not null || _reportedButtons != 0)
            return false;

        _pointerPosition = position;
        RefreshMeta();
        var at = CellAt(position);
        if (_hoveredLink is { } hovered && Covers(hovered, (at.Column, at.Row)))
        {
            LinkActivated?.Invoke(hovered);
            return true;
        }

        var local = FindLocalLink(at.Column, at.Row);
        if (ImmediateLink(local) is { } immediate)
        {
            LinkActivated?.Invoke(immediate);
            return true;
        }

        bool fileCandidate = NeedsFileCheck(local);
        if (!fileCandidate && !UpstreamLinksAvailable)
            return false;
        _ = ActivateWhenResolvedAsync(at.Column, at.Row, local);
        return fileCandidate || !ReportsMouse(modifiers.Shift);
    }

    private async Task ActivateWhenResolvedAsync(int col, int row, TerminalLinkTarget? local)
    {
        _linkActivationCts?.Cancel();
        var cts = new CancellationTokenSource(LinkActivationTimeout);
        _linkActivationCts = cts;
        try
        {
            var (link, fromUpstream) = await ResolveLinkAsync(col, row, local, cts.Token);
            if (link is null || cts.IsCancellationRequested || _disposed)
                return;
            if (_ctrlHeld && _hoveredLinkCell == (col, row))
            {
                SetHoveredLink(link, fromUpstream);
                UpdateCursor();
            }
            LinkActivated?.Invoke(link);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
        }
        finally
        {
            if (ReferenceEquals(_linkActivationCts, cts))
                _linkActivationCts = null;
            cts.Dispose();
        }
    }

    private void PrepareLinkMenu(Point position)
    {
        _linkMenuCts?.Cancel();
        _linkMenuCts = null;
        int version = ++_linkMenuVersion;
        var at = CellAt(position);
        TerminalLinkTarget? local = null;
        var link = _hoveredLink is { } hovered && Covers(hovered, (at.Column, at.Row)) ? hovered : null;
        if (link is null)
        {
            local = FindLocalLink(at.Column, at.Row);
            link = ImmediateLink(local);
        }
        ShowLinkMenuItems(link);
        if (link is null && (NeedsFileCheck(local) || UpstreamLinksAvailable))
            _ = ResolveMenuLinkAsync(at.Column, at.Row, local, version);
    }

    // The link entries appear in the open menu once the link resolves; closing the menu drops the request.
    private async Task ResolveMenuLinkAsync(int col, int row, TerminalLinkTarget? local, int version)
    {
        var cts = new CancellationTokenSource(LinkMenuTimeout);
        _linkMenuCts = cts;
        try
        {
            var (link, _) = await ResolveLinkAsync(col, row, local, cts.Token);
            if (link is not null && version == _linkMenuVersion && !_disposed)
                ShowLinkMenuItems(link);
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
        }
        finally
        {
            if (ReferenceEquals(_linkMenuCts, cts))
                _linkMenuCts = null;
            cts.Dispose();
        }
    }

    private void ShowLinkMenuItems(TerminalLinkTarget? link)
    {
        _menuLink = link;
        var visibility = link is null ? Visibility.Collapsed : Visibility.Visible;
        _openLinkItem.Visibility = visibility;
        _copyLinkItem.Visibility = visibility;
        _linkSeparator.Visibility = visibility;
        if (link is null)
            return;
        bool file = link.Kind == TerminalLinkKind.FilePath;
        _openLinkItem.Text = file ? "Open in Inspector" : "Open link";
        _copyLinkItem.Text = file ? "Copy path" : "Copy link";
        _openLinkItem.IsEnabled = LinkActivated is not null;
        _copyLinkItem.IsEnabled = CopyRequested is not null;
    }

    private void UpdateCursor()
    {
        if (_disposed || !_loaded || _pointerPosition is null)
            return;
        var shape = _hoveredLink is not null ? InputSystemCursorShape.Hand
            : ReportsMouse(shift: false) ? InputSystemCursorShape.Arrow
            : InputSystemCursorShape.IBeam;
        if (_cursorShape == shape)
            return;
        _cursorShape = shape;
        ProtectedCursor = shape switch
        {
            InputSystemCursorShape.Hand => _handCursor ??= InputSystemCursor.Create(shape),
            InputSystemCursorShape.Arrow => _arrowCursor ??= InputSystemCursor.Create(shape),
            _ => _ibeamCursor ??= InputSystemCursor.Create(shape),
        };
    }

    private void ReleaseCursors()
    {
        if (_cursorShape is not null)
            ProtectedCursor = null;
        _cursorShape = null;
        (_handCursor as IDisposable)?.Dispose();
        (_ibeamCursor as IDisposable)?.Dispose();
        (_arrowCursor as IDisposable)?.Dispose();
        _handCursor = null;
        _ibeamCursor = null;
        _arrowCursor = null;
    }
}
