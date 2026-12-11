using System.Diagnostics;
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
using Thyra.Core.Themes;
using Windows.Foundation;
using VirtualKey = Windows.System.VirtualKey;
using Windows.UI.Core;

namespace Thyra.App.Terminal;

public sealed partial class GpuTerminalControl : UserControl
{
    private const double MinFontSize = 6;
    private const double MaxFontSize = 72;
    private const int WheelNotch = 120;
    private const int LinesPerNotch = 3;
    private static readonly TimeSpan FrameTimerLead = TimeSpan.FromMilliseconds(16);
    private static readonly TimeSpan FramePacingTolerance = TimeSpan.FromMilliseconds(1);

    private readonly AlacrittyTerminalEngine _terminal;
    private readonly DispatcherQueue _dispatcher;
    private readonly DispatcherQueueTimer _blinkTimer;
    private readonly DispatcherQueueTimer _frameTimer;
    private readonly DispatcherQueueHandler _queueFrame;
    private readonly Action _scheduleFrame;
    private readonly RenderBackendPolicy _backendPolicy = new();
    private readonly MenuFlyout _menu = new();
    private readonly MenuFlyoutItem _copyItem = new() { Text = "Copy" };
    private readonly MenuFlyoutItem _pasteItem = new() { Text = "Paste" };
    private readonly MenuFlyoutItem _clearItem = new() { Text = "Clear Selection" };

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
    private int _reportedButtons;
    private int _wheelRemainder;
    private TerminalCellPosition? _lastMousePosition;
    private TerminalCellPosition? _selectionAnchor;
    private TerminalSelection? _selection;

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
        ActualThemeChanged += (_, _) => Invalidate();
        _blinkTimer = _dispatcher.CreateTimer();
        _blinkTimer.Interval = TimeSpan.FromMilliseconds(530);
        _blinkTimer.Tick += OnBlink;

        Loaded += OnLoaded;
        Unloaded += OnUnloaded;
        GpuPanel.SizeChanged += (_, _) => Invalidate();
        GpuPanel.CompositionScaleChanged += (_, _) => Invalidate();
        TerminalRoot.GotFocus += OnGotFocus;
        ImeSink.LostFocus += OnImeLostFocus;
        ImeSink.PreviewKeyDown += OnKeyDown;
        ImeSink.TextChanged += (_, _) => QueueTextCommit();
        ImeSink.TextCompositionStarted += (_, _) => _composing = true;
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
        TerminalRoot.PointerExited += (_, _) => _lastMousePosition = null;
        TerminalRoot.DoubleTapped += OnDoubleTapped;
        TerminalRoot.PointerWheelChanged += OnWheel;
        TerminalRoot.ContextRequested += (_, args) => args.Handled = true;

        _copyItem.Click += (_, _) => CopySelection();
        _pasteItem.Click += async (_, _) => await PasteFromClipboardAsync();
        _clearItem.Click += (_, _) => ClearSelection();
        var resetItem = new MenuFlyoutItem { Text = "Reset Terminal" };
        resetItem.Click += (_, _) => ResetTerminal();
        _menu.Items.Add(_copyItem);
        _menu.Items.Add(_pasteItem);
        _menu.Items.Add(_clearItem);
        _menu.Items.Add(new MenuFlyoutSeparator());
        _menu.Items.Add(resetItem);
        _menu.Closed += (_, _) => FocusTerminal();

        if (_terminal.Error is { } error)
            ShowStatus(error);
    }

    internal Func<bool>? AcceptsInput { get; set; }
    private bool CanSendInput => !_disposed && AcceptsInput?.Invoke() != false;

    public event Action<byte[]>? InputReady;
    public event Action<int, int>? GridSizeChanged;
    public event Action<int>? ScrollRequested;
    public event Action<string>? CopyRequested;
    public event Func<Task<string?>>? PasteRequested;

    public int Columns { get; private set; } = 80;
    public int Rows { get; private set; } = 24;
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

    public void FeedFrame(ReadOnlySpan<byte> ansiBytes, bool? mouseReporting = null, bool resetBeforeFeed = false)
    {
        if (_disposed || _terminal.Error is not null || (ansiBytes.IsEmpty && mouseReporting is null && !resetBeforeFeed))
            return;

        _terminal.FeedFrame(ansiBytes, mouseReporting, resetBeforeFeed, _scheduleFrame);
    }

    public void ResetTerminal()
    {
        if (_disposed)
            return;
        _terminal.Reset();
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
        ResetInputState();
        Invalidate();
    }

    internal void ResetFontZoom() => SetFontZoom(_baseFontSize);

    private void SetFontZoom(double size)
    {
        if (_fontSize == size)
            return;
        _fontSize = size;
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
        ClearSelection();
        TerminalRoot.ReleasePointerCaptures();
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
            _palette = palette;
            _terminal.SetPalette(palette);
        }
        string family = string.IsNullOrWhiteSpace(fontFamily) ? "Cascadia Mono" : fontFamily.Trim();
        double size = ClampFinite(fontSize, MinFontSize, MaxFontSize, 14);
        if (_fontFamily != family || _baseFontSize != size)
            _fontSize = size;
        _fontFamily = family;
        _baseFontSize = size;
        _lineHeight = ClampFinite(lineHeight, 0.5, 3, 1.25);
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
        if (_disposed || _selection is not { } selection ||
            !_terminal.CaptureSnapshot(out var meta, out var cells, out _))
            return;

        int cols = (int)meta.Cols;
        selection = IncludeWideCells(selection, cells, cols);
        var text = _terminal.ExtractText(selection.Start % cols, selection.Start / cols,
            selection.End % cols, selection.End / cols);
        if (text.Length != 0)
            CopyRequested?.Invoke(text);
    }

    public async Task PasteFromClipboardAsync()
    {
        if (!CanSendInput || PasteRequested is not { } request)
            return;

        uint revision = _inputRevision;
        try
        {
            var text = await request();
            if (!string.IsNullOrEmpty(text) && revision == _inputRevision && CanSendInput)
            {
                RefreshMeta();
                Send(VtInputEncoder.EncodePaste(text, _meta.BracketedPaste != 0));
            }
        }
        catch (Exception error) when (error is System.Runtime.InteropServices.COMException || error is UnauthorizedAccessException)
        {
            System.Diagnostics.Debug.WriteLine(error);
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
        ResetInputState();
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
        _blinkTimer.Stop();
        _blinkTimer.Tick -= OnBlink;
        CancelFrame();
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
            UpdateGrid(_renderer);
            if (_disposed || !_terminal.CaptureFrame(out _meta, out var cells, out var utf8, out var rowHashes, out var colors))
                return;
            if (!redraw && !switching && !_visualDirty && _drawnGeneration == _meta.Generation)
                return;

            if (_drawnGeneration != _meta.Generation)
                _blinkOn = true;
            TerminalSelection? selection = _selection is { } range
                ? IncludeWideCells(range, cells, (int)_meta.Cols)
                : null;
            long start = Stopwatch.GetTimestamp();
            if (_renderer.Draw(_meta, cells, utf8, rowHashes, _palette, colors, (float)_backgroundOpacity,
                selection, _focused, !_focused || _blinkOn, _enableClearType))
            {
                var elapsed = Stopwatch.GetElapsedTime(start);
                _lastFrameStart = start;
                _frameMilliseconds = _frameMilliseconds == 0
                    ? elapsed.TotalMilliseconds
                    : 0.85 * _frameMilliseconds + 0.15 * elapsed.TotalMilliseconds;
                if (backend == RenderBackend.Hardware && _backendPolicy.ObserveFrame(start, elapsed))
                    RecoverGraphics(backend);
            }
            UpdateImePosition();
            UpdateBlinkTimer();
            _drawnGeneration = _meta.Generation;
            _softwareRecoveryPending = false;
            StatusText.Visibility = Visibility.Collapsed;
            if (_backend == backend && switching)
                PublishSummary($"Alacritty \u00b7 {BackendLabel(backend)}");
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
            _graphicsFailed = true;
            CancelFrame();
            string message = $"Direct2D initialization or rendering failed (0x{error.HResult:X8}).";
            ShowStatus(message);
            PublishSummary(message);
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
        ClearSelection();
        _lastMousePosition = null;
        GridSizeChanged?.Invoke(cols, rows);
    }

    private void UpdateImePosition()
    {
        var renderer = _renderer!;
        double x = renderer.GridLeft + Math.Min(_meta.CursorCol, (uint)(Columns - 1)) * renderer.CellWidth;
        double y = renderer.GridTop + Math.Min(_meta.CursorRow, (uint)(Rows - 1)) * renderer.CellHeight;
        Canvas.SetLeft(ImeSink, x);
        Canvas.SetTop(ImeSink, y);
        ImeSink.Height = renderer.CellHeight;
        ImeSink.FontSize = _fontSize;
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

    private void CommitText()
    {
        _textCommitQueued = false;
        if (_disposed || _composing || _clearingText || ImeSink.Text.Length == 0)
            return;

        string text = ImeSink.Text;
        _clearingText = true;
        try
        {
            ImeSink.Text = string.Empty;
        }
        finally
        {
            _clearingText = false;
        }
        Send(VtInputEncoder.EncodeText(text));
    }

    private async void OnKeyDown(object sender, KeyRoutedEventArgs args)
    {
        if (_composing || !CanSendInput)
            return;

        var modifiers = KeyModifiers();
        if (modifiers.Ctrl && modifiers.Alt && IsDown(VirtualKey.RightMenu))
            return; // AltGr belongs to Windows text input.

        int key = (int)args.Key;
        if (modifiers.Ctrl && !modifiers.Alt)
        {
            if (key == (int)VirtualKey.C && (modifiers.Shift || _selection is not null))
            {
                args.Handled = true;
                CopySelection();
                return;
            }
            if (key == (int)VirtualKey.V)
            {
                args.Handled = true;
                CommitText();
                await PasteFromClipboardAsync();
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

        // Printable keys stay with TextBox so keyboard layouts, dead keys and IMEs can compose them.
        if (!modifiers.Ctrl && !modifiers.Alt && key is not (0x08 or 0x09 or 0x0d or 0x1b or
            >= 0x21 and <= 0x28 or 0x2d or 0x2e or >= 0x70 and <= 0x7b))
            return;

        RefreshMeta();
        var input = VtInputEncoder.EncodeKey(key, modifiers.Ctrl, modifiers.Shift, modifiers.Alt, _meta.AppCursor != 0);
        if (input is null)
            return;

        args.Handled = true;
        CommitText();
        Send(input);
    }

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
        return new(
            Math.Clamp((int)Math.Floor((point.X - (_renderer?.GridLeft ?? D2DTerminalRenderer.PaddingX)) / width), 0, Columns - 1),
            Math.Clamp((int)Math.Floor((point.Y - (_renderer?.GridTop ?? D2DTerminalRenderer.PaddingY)) / height), 0, Rows - 1));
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
        if (!CanSendInput)
            return;

        FocusTerminal();
        RefreshMeta();
        var point = args.GetCurrentPoint(TerminalRoot);
        int button = MouseButton(point.Properties.PointerUpdateKind);
        if (button < 0)
            return;

        var position = CellAt(point.Position);
        var modifiers = KeyModifiers();
        if (_selectionAnchor is null && ReportsMouse(modifiers.Shift))
        {
            _reportedButtons |= 1 << button;
            _lastMousePosition = position;
            TerminalRoot.CapturePointer(args.Pointer);
            ReportMouse(button, position, true, modifiers);
        }
        else if (button == 0 && _reportedButtons == 0)
        {
            ClearSelection();
            _selectionAnchor = position;
            TerminalRoot.CapturePointer(args.Pointer);
        }
        args.Handled = true;
    }

    private void OnPointerMoved(object sender, PointerRoutedEventArgs args)
    {
        if (!CanSendInput)
            return;
        RefreshMeta();

        var position = CellAt(args.GetCurrentPoint(TerminalRoot).Position);
        if (_selectionAnchor is { } anchor)
        {
            if (_selection is not null || anchor != position)
                SetSelection(TerminalSelection.Between(anchor, position, Columns));
            args.Handled = true;
            return;
        }
        if (position == _lastMousePosition)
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
        if (!CanSendInput)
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
            if (ReportsMouse(shift: false))
                ReportMouse(button, position, false, KeyModifiers());
        }
        else if (button == 0 && _selectionAnchor is { } anchor)
        {
            if (_selection is not null || anchor != position)
                SetSelection(TerminalSelection.Between(anchor, position, Columns));
            _selectionAnchor = null;
        }
        else if (button == 2 && !ReportsMouse(IsDown(VirtualKey.Shift)))
        {
            _copyItem.IsEnabled = _selection is not null && CopyRequested is not null;
            _pasteItem.IsEnabled = PasteRequested is not null;
            _clearItem.IsEnabled = _selection is not null;
            _menu.ShowAt(TerminalRoot, new FlyoutShowOptions { Position = point.Position });
        }

        if (_reportedButtons == 0 && _selectionAnchor is null)
            TerminalRoot.ReleasePointerCapture(args.Pointer);
        args.Handled = true;
    }

    private void OnPointerCaptureLost(object sender, PointerRoutedEventArgs args)
    {
        _selectionAnchor = null;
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
        if (!CanSendInput)
            return;

        RefreshMeta();
        var point = args.GetCurrentPoint(TerminalRoot);
        if (point.Properties.IsHorizontalMouseWheel)
            return;

        _wheelRemainder += point.Properties.MouseWheelDelta;
        int steps = _wheelRemainder / WheelNotch;
        _wheelRemainder %= WheelNotch;
        var modifiers = KeyModifiers();
        if (ReportsMouse(modifiers.Shift))
        {
            var position = CellAt(point.Position);
            for (int i = 0; i < Math.Abs(steps); i++)
                ReportMouse(steps > 0 ? 64 : 65, position, true, modifiers);
        }
        else if (steps != 0)
            ScrollRequested?.Invoke(steps * LinesPerNotch);
        args.Handled = true;
    }

    private void ReportMouse(int button, TerminalCellPosition position, bool pressed, (bool Ctrl, bool Shift, bool Alt) modifiers) =>
        Send(VtInputEncoder.EncodeSgrMouse(button, position.Column + 1, position.Row + 1, pressed,
            modifiers.Ctrl, modifiers.Shift, modifiers.Alt));

    private void OnDoubleTapped(object sender, DoubleTappedRoutedEventArgs args)
    {
        if (!CanSendInput)
            return;

        RefreshMeta();
        if (ReportsMouse(IsDown(VirtualKey.Shift)) ||
            !_terminal.CaptureSnapshot(out var meta, out var cells, out var utf8))
            return;

        var position = CellAt(args.GetPosition(TerminalRoot));
        var row = cells.Slice(position.Row * (int)meta.Cols, (int)meta.Cols);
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
        _selectionAnchor = null;
        SetSelection(TerminalSelection.Between(new(start, position.Row), new(end, position.Row), Columns));
        args.Handled = true;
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
        int start = selection.Start;
        int end = selection.End;
        if (start % cols != 0 && (cells[start].Flags & ThyraCellFlags.WideSpacer) != 0 &&
            (cells[start - 1].Flags & ThyraCellFlags.Wide) != 0)
            start--;
        if (end % cols != cols - 1 && (cells[end].Flags & ThyraCellFlags.Wide) != 0 &&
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
        _selectionAnchor = null;
        SetSelection(null);
    }
}
