using Wire = Thyra.Core.Protocol.Generated;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Thyra.Core.Models;
using Thyra.Core.Protocol;
using Thyra.Core.Terminal;
using Thyra.Core.Themes;
using Color = Windows.UI.Color;
using IStorageItem = Windows.Storage.IStorageItem;

namespace Thyra.App.Terminal;

/// <summary>
/// Hosts the live terminals of one Herdr tab in the tab's pane geometry. Terminals are keyed by pane ID and
/// survive focus changes, resizes and re-layouts; only panes that leave the visible set are disposed.
/// </summary>
public sealed partial class SplitPaneHost : Grid
{
    private const double SplitterThickness = 8;
    private const double SplitterPillThickness = 2;
    private const double AccentBarHeight = 2;
    private const double MinDragPixels = 4;
    private const double PaneGapTolerance = 3;
    private const double SplitEdgeTolerance = 6;
    private static readonly TimeSpan PreviewHold = TimeSpan.FromMilliseconds(1500);

    private readonly Canvas _canvas = new() { Background = null };
    private readonly Dictionary<string, PaneCell> _cells = new(StringComparer.Ordinal);
    private readonly List<SplitHandle> _splitters = [];
    private readonly List<string> _visiblePaneIds = [];
    private readonly DispatcherQueueTimer _previewTimer;
    private Wire.PaneLayout? _layout;
    private string? _activePaneId;
    private Func<string, Color>? _accentResolver;
    private Appearance? _appearance;
    private SolidColorBrush? _dividerBrush;
    private bool _enabled = true;
    private GpuTerminalControl? _reportedActive;

    public SplitPaneHost()
    {
        Background = new SolidColorBrush(Color.FromArgb(0, 0, 0, 0));
        Children.Add(_canvas);
        SizeChanged += (_, _) => Arrange();
        Loaded += (_, _) =>
        {
            if (XamlRoot is { } root)
                root.Changed += OnXamlRootChanged;
            Arrange();
        };
        Unloaded += (_, _) =>
        {
            if (XamlRoot is { } root)
                root.Changed -= OnXamlRootChanged;
        };
        ActualThemeChanged += (_, _) => RefreshChrome();
        _previewTimer = DispatcherQueue.CreateTimer();
        _previewTimer.IsRepeating = false;
        _previewTimer.Interval = PreviewHold;
        _previewTimer.Tick += (_, _) => ClearSplitPreviews();
    }

    public GpuTerminalControl? ActiveTerminal =>
        _activePaneId is { } paneId && _cells.TryGetValue(paneId, out var cell) ? cell.Terminal : null;

    public string? ActivePaneId => _activePaneId;

    public bool IsSplit => _visiblePaneIds.Count > 1;

    public IReadOnlyCollection<string> VisiblePaneIds => _visiblePaneIds;

    public Func<string, bool>? AcceptsInput { get; set; }

    public event Action<string>? PaneFocused;
    public event Action<string, byte[]>? PaneInputReady;
    public event Action<string, int, int>? PaneGridSizeChanged;
    public event Action<string, int>? PaneScrollRequested;
    public event Action<string, int>? PaneScrolledFromBottomChanged;
    public event Action<string, string>? PaneCopyRequested;
    public event Func<string, Task<string?>>? PanePasteRequested;
    /// <summary>Raised with the pane and pasted text; without a subscriber the terminal writes it to the PTY.</summary>
    public event Action<string, string>? PanePasteTextReady;
    public event Func<string, IReadOnlyList<IStorageItem>, Task>? PaneFilesDropped;
    /// <summary>Raised with the pane and the link the user opened from it.</summary>
    public event Action<string, TerminalLinkTarget>? PaneLinkActivated;

    /// <summary>Resolves the Herdr link at (pane, row, col) of the given link frame.</summary>
    public Func<string, int, int, string?, CancellationToken, Task<Wire.TerminalLinkResolveResult?>>? ResolveUpstreamLinkAsync { get; set; }

    /// <summary>Resolves a file path candidate against the pane's workspace, or returns null when it does not exist.</summary>
    public Func<string, string, CancellationToken, Task<string?>>? ResolveWorkspaceFileAsync { get; set; }

    /// <summary>Raised with the pane to grow, its Herdr resize direction and a fraction of the split's size.</summary>
    public event Action<string, string, double>? SplitResizeRequested;

    public event Action<string>? RendererSummaryChanged;
    public event Action? FontZoomChanged;

    public GpuTerminalControl? GetTerminal(string paneId) =>
        _cells.TryGetValue(paneId, out var cell) ? cell.Terminal : null;

    public void SetLayout(Wire.PaneLayout? layout, string? activePaneId,
        Func<string, Color>? activeAccentResolver = null)
    {
        _accentResolver = activeAccentResolver;
        bool split = layout is { Zoomed: false, Panes.Count: > 1 };
        string? active = string.IsNullOrEmpty(activePaneId) ? null : activePaneId;
        List<string> visible;
        if (split)
        {
            visible = layout!.Panes.Select(pane => pane.PaneId).Distinct(StringComparer.Ordinal).ToList();
            if (active is null || !visible.Contains(active, StringComparer.Ordinal))
                active = visible.Contains(layout.FocusedPaneId, StringComparer.Ordinal)
                    ? layout.FocusedPaneId
                    : visible[0];
        }
        else
        {
            visible = active is null ? [] : [active];
        }

        _layout = split ? layout : null;
        Reconcile(visible);
        _activePaneId = active;
        RebuildSplitters();
        Arrange();
        RefreshChrome();
        ReportActiveTerminal();
    }

    public void ApplyAppearance(TerminalThemePalette palette, string fontFamily, double fontSize, double lineHeight,
        double opacity, bool enableLigatures, bool clearType, TerminalRenderMode renderMode)
    {
        _appearance = new Appearance(palette, fontFamily, fontSize, lineHeight, opacity, enableLigatures, clearType,
            renderMode);
        var hairline = Color.FromArgb(palette.IsDark ? (byte)0x3A : (byte)0x2A,
            (byte)(palette.ForegroundArgb >> 16), (byte)(palette.ForegroundArgb >> 8), (byte)palette.ForegroundArgb);
        if (_dividerBrush is null)
            _dividerBrush = new SolidColorBrush(hairline);
        else
            _dividerBrush.Color = hairline;
        foreach (var cell in _cells.Values)
            _appearance.ApplyTo(cell.Terminal);
        RefreshChrome();
    }

    public void SetEnabled(bool enabled)
    {
        _enabled = enabled;
        foreach (var cell in _cells.Values)
            if (cell.Terminal.IsEnabled != enabled)
                cell.Terminal.IsEnabled = enabled;
        foreach (var splitter in _splitters)
            splitter.Root.IsHitTestVisible = enabled;
    }

    public void FocusActiveTerminal() => ActiveTerminal?.FocusTerminal();

    public void ResetZoom()
    {
        foreach (var cell in _cells.Values)
            cell.Terminal.ResetFontZoom();
    }

    /// <summary>Disposes every terminal; a later <see cref="SetLayout"/> starts over with fresh terminals.</summary>
    public void DisposeAll()
    {
        _previewTimer.Stop();
        foreach (var cell in _cells.Values)
            DisposeCell(cell);
        _cells.Clear();
        _visiblePaneIds.Clear();
        _splitters.Clear();
        _canvas.Children.Clear();
        _layout = null;
        _activePaneId = null;
        _reportedActive = null;
    }

    private void Reconcile(List<string> visible)
    {
        var keep = new HashSet<string>(visible, StringComparer.Ordinal);
        var removed = _cells.Values.Where(cell => !keep.Contains(cell.PaneId)).ToList();

        // A single pane replacing another single pane keeps its swap chain and starts clean for the new pane.
        if (visible.Count == 1 && removed.Count == 1 && _cells.Count == 1 && !_cells.ContainsKey(visible[0]))
        {
            var cell = removed[0];
            _cells.Remove(cell.PaneId);
            cell.PaneId = visible[0];
            cell.Terminal.ResetTerminal();
            _cells[cell.PaneId] = cell;
            removed.Clear();
        }

        foreach (var cell in removed)
        {
            _cells.Remove(cell.PaneId);
            DisposeCell(cell);
        }

        foreach (var paneId in visible)
            if (!_cells.ContainsKey(paneId))
                _cells[paneId] = CreateCell(paneId);

        _visiblePaneIds.Clear();
        _visiblePaneIds.AddRange(visible);
    }

    private PaneCell CreateCell(string paneId)
    {
        var terminal = new GpuTerminalControl();
        var accent = new Border
        {
            Height = AccentBarHeight,
            VerticalAlignment = VerticalAlignment.Top,
            IsHitTestVisible = false,
            Visibility = Visibility.Collapsed,
        };
        var content = new Grid();
        content.Children.Add(terminal);
        content.Children.Add(accent);
        var frame = new Border { Child = content, BorderThickness = new Thickness(0) };
        var cell = new PaneCell(paneId, terminal, frame, accent);

        _appearance?.ApplyTo(terminal);
        terminal.IsEnabled = _enabled;
        terminal.AcceptsInput = () => IsLive(cell) && AcceptsInput?.Invoke(cell.PaneId) != false;
        terminal.InputReady += bytes =>
        {
            if (IsLive(cell))
                PaneInputReady?.Invoke(cell.PaneId, bytes);
        };
        terminal.GridSizeChanged += (columns, rows) =>
        {
            if (IsLive(cell))
                PaneGridSizeChanged?.Invoke(cell.PaneId, columns, rows);
        };
        terminal.ScrollRequested += lines =>
        {
            if (IsLive(cell))
                PaneScrollRequested?.Invoke(cell.PaneId, lines);
        };
        terminal.ScrolledFromBottomChanged += lines =>
        {
            if (IsLive(cell))
                PaneScrolledFromBottomChanged?.Invoke(cell.PaneId, lines);
        };
        terminal.CopyRequested += text =>
        {
            if (IsLive(cell))
                PaneCopyRequested?.Invoke(cell.PaneId, text);
        };
        terminal.PasteRequested += () =>
            IsLive(cell) && PanePasteRequested is { } paste ? paste(cell.PaneId) : Task.FromResult<string?>(null);
        cell.PasteTextReady = text =>
        {
            if (!IsLive(cell))
                return;
            if (PanePasteTextReady is { } paste)
                paste(cell.PaneId, text);
            else
                terminal.PasteTextDirect(text);
        };
        terminal.PasteTextReady += cell.PasteTextReady;
        terminal.FilesDropped += items =>
            IsLive(cell) && PaneFilesDropped is { } drop ? drop(cell.PaneId, items) : Task.CompletedTask;
        cell.LinkActivated = link =>
        {
            if (IsLive(cell))
                PaneLinkActivated?.Invoke(cell.PaneId, link);
        };
        terminal.LinkActivated += cell.LinkActivated;
        terminal.ResolveUpstreamLinkAsync = (row, col, linkFrame, ct) =>
            IsLive(cell) && ResolveUpstreamLinkAsync is { } resolveLink
                ? resolveLink(cell.PaneId, row, col, linkFrame, ct)
                : Task.FromResult<Wire.TerminalLinkResolveResult?>(null);
        terminal.ResolveWorkspaceFileAsync = (path, ct) =>
            IsLive(cell) && ResolveWorkspaceFileAsync is { } resolveFile
                ? resolveFile(cell.PaneId, path, ct)
                : Task.FromResult<string?>(null);
        terminal.RendererSummaryChanged += summary =>
        {
            if (IsLive(cell) && cell.PaneId == _activePaneId)
                RendererSummaryChanged?.Invoke(summary);
        };
        terminal.FontZoomChanged += () =>
        {
            if (IsLive(cell))
                FontZoomChanged?.Invoke();
        };
        frame.AddHandler(PointerPressedEvent, new PointerEventHandler((_, _) => OnCellPressed(cell)), true);

        _canvas.Children.Add(frame);
        return cell;
    }

    private bool IsLive(PaneCell cell) =>
        !cell.Disposed && _cells.TryGetValue(cell.PaneId, out var current) && ReferenceEquals(current, cell);

    private void DisposeCell(PaneCell cell)
    {
        cell.Disposed = true;
        if (cell.PasteTextReady is { } pasteText)
        {
            cell.Terminal.PasteTextReady -= pasteText;
            cell.PasteTextReady = null;
        }
        if (cell.LinkActivated is { } linkActivated)
        {
            cell.Terminal.LinkActivated -= linkActivated;
            cell.LinkActivated = null;
        }
        cell.Terminal.ResolveUpstreamLinkAsync = null;
        cell.Terminal.ResolveWorkspaceFileAsync = null;
        cell.Terminal.AcceptsInput = static () => false;
        cell.Terminal.DisposeTerminal();
        _canvas.Children.Remove(cell.Frame);
        if (ReferenceEquals(_reportedActive, cell.Terminal))
            _reportedActive = null;
    }

    private void OnCellPressed(PaneCell cell)
    {
        if (!IsLive(cell) || !IsSplit || cell.PaneId == _activePaneId)
            return;
        _activePaneId = cell.PaneId;
        RefreshChrome();
        ReportActiveTerminal();
        PaneFocused?.Invoke(cell.PaneId);
    }

    private void ReportActiveTerminal()
    {
        var active = ActiveTerminal;
        if (ReferenceEquals(active, _reportedActive))
            return;
        _reportedActive = active;
        if (active is not null)
            RendererSummaryChanged?.Invoke(active.RendererSummary);
    }

    private void RefreshChrome()
    {
        bool split = IsSplit;
        Brush? divider = _dividerBrush ?? ThemeBrush("DividerStrokeColorDefaultBrush");
        foreach (var cell in _cells.Values)
        {
            cell.Frame.BorderBrush = divider;
            bool active = split && cell.PaneId == _activePaneId;
            cell.Accent.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
            if (!active)
                continue;
            if (_accentResolver?.Invoke(cell.PaneId) is { } color)
            {
                cell.AccentBrush ??= new SolidColorBrush(color);
                cell.AccentBrush.Color = color;
                cell.Accent.Background = cell.AccentBrush;
            }
            else
            {
                cell.Accent.Background = ThemeBrush("AccentFillColorDefaultBrush");
            }
        }

        var pill = ThemeBrush("AccentFillColorDefaultBrush");
        foreach (var splitter in _splitters)
            splitter.Pill.Background = pill;
    }

    private Brush? ThemeBrush(string key)
    {
        if (Resources.TryGetValue(key, out var local) && local is Brush localBrush)
            return localBrush;
        return Application.Current?.Resources.TryGetValue(key, out var value) == true ? value as Brush : null;
    }

    private void OnXamlRootChanged(XamlRoot sender, XamlRootChangedEventArgs args) => Arrange();

    private void Arrange()
    {
        double width = ActualWidth;
        double height = ActualHeight;
        if (width <= 0 || height <= 0)
            return;

        if (_layout is not { } layout)
        {
            foreach (var cell in _cells.Values)
                Place(cell, 0, 0, width, height, rightEdge: false, bottomEdge: false);
            return;
        }

        var map = new LayoutMap(layout.Area, width, height, XamlRoot?.RasterizationScale ?? 1);
        foreach (var pane in layout.Panes)
        {
            if (!_cells.TryGetValue(pane.PaneId, out var cell))
                continue;
            var (left, top, right, bottom) = PaneEdges(layout, pane);
            double x0 = map.X(left), y0 = map.Y(top), x1 = map.X(right), y1 = map.Y(bottom);
            Place(cell, x0, y0, x1 - x0, y1 - y0, rightEdge: x1 < width - 0.5, bottomEdge: y1 < height - 0.5);
        }

        foreach (var splitter in _splitters)
            PlaceSplitter(splitter, layout, map);
    }

    private static void Place(PaneCell cell, double left, double top, double width, double height, bool rightEdge,
        bool bottomEdge)
    {
        Canvas.SetLeft(cell.Frame, left);
        Canvas.SetTop(cell.Frame, top);
        cell.Frame.Width = Math.Max(0, width);
        cell.Frame.Height = Math.Max(0, height);
        var thickness = new Thickness(0, 0, rightEdge ? 1 : 0, bottomEdge ? 1 : 0);
        if (cell.Frame.BorderThickness != thickness)
            cell.Frame.BorderThickness = thickness;
    }

    // Herdr leaves separator cells between panes; panes meet at the middle of each gap so one hairline divides them.
    private static (double Left, double Top, double Right, double Bottom) PaneEdges(
        Wire.PaneLayout layout, Wire.LayoutPane pane)
    {
        var r = pane.Rect;
        double left = r.X, top = r.Y, right = r.X + r.Width, bottom = r.Y + r.Height;
        double areaRight = layout.Area.X + layout.Area.Width, areaBottom = layout.Area.Y + layout.Area.Height;
        double? nearestLeft = null, nearestTop = null, nearestRight = null, nearestBottom = null;
        foreach (var other in layout.Panes)
        {
            if (ReferenceEquals(other, pane))
                continue;
            var o = other.Rect;
            if (Overlap(r.Y, r.Height, o.Y, o.Height) > 0)
            {
                double otherRight = o.X + o.Width;
                if (otherRight <= left && left - otherRight <= PaneGapTolerance)
                    nearestLeft = Math.Max(nearestLeft ?? double.MinValue, otherRight);
                if (o.X >= right && o.X - right <= PaneGapTolerance)
                    nearestRight = Math.Min(nearestRight ?? double.MaxValue, o.X);
            }
            if (Overlap(r.X, r.Width, o.X, o.Width) > 0)
            {
                double otherBottom = o.Y + o.Height;
                if (otherBottom <= top && top - otherBottom <= PaneGapTolerance)
                    nearestTop = Math.Max(nearestTop ?? double.MinValue, otherBottom);
                if (o.Y >= bottom && o.Y - bottom <= PaneGapTolerance)
                    nearestBottom = Math.Min(nearestBottom ?? double.MaxValue, o.Y);
            }
        }

        left = nearestLeft is { } nl ? (nl + left) / 2 : left <= layout.Area.X + 0.5 ? layout.Area.X : left;
        top = nearestTop is { } nt ? (nt + top) / 2 : top <= layout.Area.Y + 0.5 ? layout.Area.Y : top;
        right = nearestRight is { } nr ? (right + nr) / 2 : right >= areaRight - 0.5 ? areaRight : right;
        bottom = nearestBottom is { } nb ? (bottom + nb) / 2 : bottom >= areaBottom - 0.5 ? areaBottom : bottom;
        return (left, top, right, bottom);
    }

    private static double Overlap(double aStart, double aSize, double bStart, double bSize) =>
        Math.Max(0, Math.Min(aStart + aSize, bStart + bSize) - Math.Max(aStart, bStart));

    private static double RatioBoundary(Wire.LayoutSplit split) =>
        split.Direction == "right"
            ? split.Rect.X + split.Rect.Width * split.Ratio
            : split.Rect.Y + split.Rect.Height * split.Ratio;

    private static Wire.LayoutPane? BestPaneNearSplit(IReadOnlyList<Wire.LayoutPane> panes, Wire.LayoutSplit split,
        bool before, double pointerPerpendicular)
    {
        bool horizontal = split.Direction == "right";
        double boundary = RatioBoundary(split);
        Wire.LayoutPane? best = null;
        double bestOverlap = 0;
        foreach (var pane in panes)
        {
            var r = pane.Rect;
            double edge = horizontal
                ? before ? r.X + r.Width : r.X
                : before ? r.Y + r.Height : r.Y;
            double overlap = horizontal
                ? Overlap(r.Y, r.Height, split.Rect.Y, split.Rect.Height)
                : Overlap(r.X, r.Width, split.Rect.X, split.Rect.Width);
            bool containsPointer = horizontal
                ? pointerPerpendicular >= r.Y && pointerPerpendicular <= r.Y + r.Height
                : pointerPerpendicular >= r.X && pointerPerpendicular <= r.X + r.Width;
            if (Math.Abs(edge - boundary) <= SplitEdgeTolerance && overlap > bestOverlap && containsPointer)
            {
                best = pane;
                bestOverlap = overlap;
            }
        }
        return best;
    }

    private static double SplitBoundary(IReadOnlyList<Wire.LayoutPane> panes, Wire.LayoutSplit split)
    {
        bool horizontal = split.Direction == "right";
        double middle = horizontal
            ? split.Rect.Y + split.Rect.Height / 2
            : split.Rect.X + split.Rect.Width / 2;
        var before = BestPaneNearSplit(panes, split, before: true, middle);
        var after = BestPaneNearSplit(panes, split, before: false, middle);
        if (before is null || after is null)
            return RatioBoundary(split);
        double beforeEdge = horizontal ? before.Rect.X + before.Rect.Width : before.Rect.Y + before.Rect.Height;
        double afterEdge = horizontal ? after.Rect.X : after.Rect.Y;
        return (beforeEdge + afterEdge) / 2;
    }

    private static (string PaneId, string Direction)? ResizeTargetForSplit(Wire.PaneLayout layout,
        Wire.LayoutSplit split, int dragSign, double pointerPerpendicular)
    {
        var pane = BestPaneNearSplit(layout.Panes, split, before: dragSign > 0, pointerPerpendicular);
        if (pane is null)
            return null;
        string direction = split.Direction == "right"
            ? dragSign > 0 ? "right" : "left"
            : dragSign > 0 ? "down" : "up";
        return (pane.PaneId, direction);
    }

    private void RebuildSplitters()
    {
        var splits = _layout?.Splits ?? [];
        while (_splitters.Count > splits.Count)
        {
            var last = _splitters[^1];
            _splitters.RemoveAt(_splitters.Count - 1);
            _canvas.Children.Remove(last.Root);
        }
        while (_splitters.Count < splits.Count)
            _splitters.Add(CreateSplitter());
        for (int i = 0; i < splits.Count; i++)
        {
            var splitter = _splitters[i];
            splitter.Split = splits[i];
            splitter.Root.IsHitTestVisible = _enabled;
            if (splitter.Dragging && splitter.DragSplit?.Id == splits[i].Id)
                continue;
            splitter.SetOrientation(splits[i].Direction == "right");
            splitter.ResetPreview();
        }
        _previewTimer.Stop();
    }

    private SplitHandle CreateSplitter()
    {
        var thumb = new Thumb
        {
            Background = new SolidColorBrush(Color.FromArgb(0, 0, 0, 0)),
            IsTabStop = false,
            Template = TransparentThumbTemplate.Value,
        };
        var pill = new Border
        {
            IsHitTestVisible = false,
            CornerRadius = new CornerRadius(SplitterPillThickness / 2),
            Opacity = 0,
            OpacityTransition = new ScalarTransition { Duration = TimeSpan.FromMilliseconds(120) },
        };
        var root = new SplitterRoot();
        root.Children.Add(pill);
        root.Children.Add(thumb);
        Canvas.SetZIndex(root, 10);
        var handle = new SplitHandle(root, thumb, pill);

        root.PointerEntered += (_, _) => handle.SetHover(true);
        root.PointerExited += (_, _) => handle.SetHover(false);
        thumb.AddHandler(PointerPressedEvent, new PointerEventHandler((_, e) =>
        {
            if (handle.Split is not { } split || _layout is not { } layout)
                return;
            var point = e.GetCurrentPoint(this).Position;
            handle.BeginDrag(split, layout, split.Direction == "right" ? point.X : point.Y,
                PointerPerpendicular(layout, split, point.X, point.Y));
            _previewTimer.Stop();
        }), true);
        thumb.AddHandler(PointerMovedEvent, new PointerEventHandler((_, e) =>
        {
            if (!handle.Dragging)
                return;
            var point = e.GetCurrentPoint(this).Position;
            handle.MoveDrag(handle.Horizontal ? point.X : point.Y, PreviewBounds(handle));
        }), true);
        thumb.DragCompleted += (_, e) => CompleteDrag(handle, e);
        _canvas.Children.Add(root);
        return handle;
    }

    private void CompleteDrag(SplitHandle handle, DragCompletedEventArgs e)
    {
        if (!handle.Dragging || handle.DragSplit is not { } split || handle.DragLayout is not { } layout)
            return;
        double delta = handle.EndDrag(handle.Horizontal ? e.HorizontalChange : e.VerticalChange);
        if (e.Canceled || Math.Abs(delta) < MinDragPixels || _layout is null)
        {
            handle.ResetPreview();
            return;
        }

        var target = ResizeTargetForSplit(layout, split, delta > 0 ? 1 : -1, handle.DragPerpendicular);
        if (target is not { } resize)
        {
            handle.ResetPreview();
            return;
        }

        bool horizontal = split.Direction == "right";
        double splitPixelSize = horizontal
            ? split.Rect.Width / Math.Max(1, layout.Area.Width) * ActualWidth
            : split.Rect.Height / Math.Max(1, layout.Area.Height) * ActualHeight;
        double amount = Math.Clamp(Math.Abs(delta) / Math.Max(1, splitPixelSize), 0.02, 0.5);
        _previewTimer.Stop();
        _previewTimer.Start();
        SplitResizeRequested?.Invoke(resize.PaneId, resize.Direction, amount);
    }

    private double PointerPerpendicular(Wire.PaneLayout layout, Wire.LayoutSplit split, double x, double y) =>
        split.Direction == "right"
            ? layout.Area.Y + y / Math.Max(1, ActualHeight) * Math.Max(1, layout.Area.Height)
            : layout.Area.X + x / Math.Max(1, ActualWidth) * Math.Max(1, layout.Area.Width);

    private (double Min, double Max) PreviewBounds(SplitHandle handle)
    {
        if (handle.DragSplit is not { } split || handle.DragLayout is not { } layout)
            return (double.MinValue, double.MaxValue);
        var map = new LayoutMap(layout.Area, ActualWidth, ActualHeight, XamlRoot?.RasterizationScale ?? 1);
        return handle.Horizontal
            ? (map.X(split.Rect.X) - handle.DragOrigin, map.X(split.Rect.X + split.Rect.Width) - handle.DragOrigin)
            : (map.Y(split.Rect.Y) - handle.DragOrigin, map.Y(split.Rect.Y + split.Rect.Height) - handle.DragOrigin);
    }

    private void ClearSplitPreviews()
    {
        foreach (var splitter in _splitters)
            if (!splitter.Dragging)
                splitter.ResetPreview();
    }

    private static void PlaceSplitter(SplitHandle handle, Wire.PaneLayout layout, LayoutMap map)
    {
        if (handle.Split is not { } split)
            return;
        double boundary = SplitBoundary(layout.Panes, split);
        var root = handle.Root;
        if (handle.Horizontal)
        {
            double top = map.Y(split.Rect.Y), bottom = map.Y(split.Rect.Y + split.Rect.Height);
            Canvas.SetLeft(root, map.X(boundary) - SplitterThickness / 2);
            Canvas.SetTop(root, top);
            root.Width = SplitterThickness;
            root.Height = Math.Max(0, bottom - top);
        }
        else
        {
            double left = map.X(split.Rect.X), right = map.X(split.Rect.X + split.Rect.Width);
            Canvas.SetLeft(root, left);
            Canvas.SetTop(root, map.Y(boundary) - SplitterThickness / 2);
            root.Width = Math.Max(0, right - left);
            root.Height = SplitterThickness;
        }
    }

    private static readonly Lazy<ControlTemplate> TransparentThumbTemplate = new(() =>
        (ControlTemplate)Microsoft.UI.Xaml.Markup.XamlReader.Load("""
            <ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" TargetType="Thumb">
                <Border Background="{TemplateBinding Background}" />
            </ControlTemplate>
            """));

    private sealed record Appearance(
        TerminalThemePalette Palette, string FontFamily, double FontSize, double LineHeight, double Opacity,
        bool EnableLigatures, bool ClearType, TerminalRenderMode RenderMode)
    {
        public void ApplyTo(GpuTerminalControl terminal) =>
            terminal.ApplyAppearance(Palette, FontFamily, FontSize, LineHeight, Opacity, EnableLigatures, ClearType,
                RenderMode);
    }

    /// <summary>Maps Herdr cell coordinates to host pixels, snapped to physical pixels.</summary>
    private readonly struct LayoutMap
    {
        private readonly Wire.Rect _area;
        private readonly double _width;
        private readonly double _height;
        private readonly double _scale;

        public LayoutMap(Wire.Rect area, double width, double height, double scale)
        {
            _area = area;
            _width = width;
            _height = height;
            _scale = scale > 0 ? scale : 1;
        }

        public double X(double value) =>
            Snap(Math.Clamp((value - _area.X) / Math.Max(1e-6, _area.Width), 0, 1) * _width);

        public double Y(double value) =>
            Snap(Math.Clamp((value - _area.Y) / Math.Max(1e-6, _area.Height), 0, 1) * _height);

        private double Snap(double value) => Math.Round(value * _scale) / _scale;
    }

    private sealed class PaneCell(string paneId, GpuTerminalControl terminal, Border frame, Border accent)
    {
        public string PaneId { get; set; } = paneId;
        public GpuTerminalControl Terminal { get; } = terminal;
        public Border Frame { get; } = frame;
        public Border Accent { get; } = accent;
        public SolidColorBrush? AccentBrush { get; set; }
        public Action<string>? PasteTextReady { get; set; }
        public Action<TerminalLinkTarget>? LinkActivated { get; set; }
        public bool Disposed { get; set; }
    }

    private sealed partial class SplitterRoot : Grid
    {
        public SplitterRoot() => Background = new SolidColorBrush(Color.FromArgb(0, 0, 0, 0));

        public void SetCursor(bool horizontal) =>
            ProtectedCursor = InputSystemCursor.Create(horizontal
                ? InputSystemCursorShape.SizeWestEast
                : InputSystemCursorShape.SizeNorthSouth);
    }

    private sealed class SplitHandle(SplitterRoot root, Thumb thumb, Border pill)
    {
        private readonly TranslateTransform _offset = new();
        private bool _oriented;
        private bool _hover;
        private double _lastAxis;

        public SplitterRoot Root { get; } = root;
        public Thumb Thumb { get; } = thumb;
        public Border Pill { get; } = pill;
        public Wire.LayoutSplit? Split { get; set; }
        public bool Horizontal { get; private set; }
        public bool Dragging { get; private set; }
        public Wire.LayoutSplit? DragSplit { get; private set; }
        public Wire.PaneLayout? DragLayout { get; private set; }
        public double DragOrigin { get; private set; }
        public double DragPerpendicular { get; private set; }

        public void SetOrientation(bool horizontal)
        {
            if (Root.RenderTransform != _offset)
                Root.RenderTransform = _offset;
            if (_oriented && Horizontal == horizontal)
                return;
            _oriented = true;
            Horizontal = horizontal;
            Root.SetCursor(horizontal);
            Pill.Width = horizontal ? SplitterPillThickness : double.NaN;
            Pill.Height = horizontal ? double.NaN : SplitterPillThickness;
            Pill.HorizontalAlignment = horizontal ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
            Pill.VerticalAlignment = horizontal ? VerticalAlignment.Stretch : VerticalAlignment.Center;
        }

        public void SetHover(bool hover)
        {
            _hover = hover;
            UpdatePill();
        }

        public void BeginDrag(Wire.LayoutSplit split, Wire.PaneLayout layout, double axis, double perpendicular)
        {
            Dragging = true;
            DragSplit = split;
            DragLayout = layout;
            DragOrigin = axis;
            _lastAxis = axis;
            DragPerpendicular = perpendicular;
            UpdatePill();
        }

        public void MoveDrag(double axis, (double Min, double Max) bounds)
        {
            _lastAxis = axis;
            double offset = Math.Clamp(axis - DragOrigin, bounds.Min, Math.Max(bounds.Min, bounds.Max));
            if (Horizontal)
                _offset.X = offset;
            else
                _offset.Y = offset;
        }

        /// <summary>Ends the drag and returns its length in host pixels.</summary>
        public double EndDrag(double thumbChange)
        {
            double tracked = _lastAxis - DragOrigin;
            Dragging = false;
            UpdatePill();
            return tracked != 0 ? tracked : thumbChange;
        }

        public void ResetPreview()
        {
            Dragging = false;
            DragSplit = null;
            DragLayout = null;
            _offset.X = 0;
            _offset.Y = 0;
            UpdatePill();
        }

        private void UpdatePill() => Pill.Opacity = _hover || Dragging ? 1 : 0;
    }
}
