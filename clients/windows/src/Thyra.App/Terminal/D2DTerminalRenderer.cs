using Wire = Thyra.Core.Protocol.Generated;
using System.Buffers;
using System.Numerics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.UI.Composition;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using SharpGen.Runtime;
using Thyra.Core.Protocol;
using Thyra.Core.Terminal;
using Thyra.Core.Themes;
using Vortice;
using Vortice.DCommon;
using Vortice.Direct2D1;
using DriverType = Vortice.Direct3D.DriverType;
using Vortice.Direct3D11;
using Vortice.DirectWrite;
using Vortice.DXGI;
using Vortice.Mathematics;

namespace Thyra.App.Terminal;

internal readonly record struct TerminalCellPosition(int Column, int Row)
{
    public int Index(int columns) => Row * columns + Column;
}

internal readonly record struct TerminalSelection(int Start, int End)
{
    public bool Contains(int index) => index >= Start && index <= End;

    public static TerminalSelection Between(TerminalCellPosition anchor, TerminalCellPosition end, int columns)
    {
        int first = anchor.Index(columns);
        int last = end.Index(columns);
        return new(Math.Min(first, last), Math.Max(first, last));
    }
}

/// <summary>
/// Region-pinned smooth scroll for a full-screen TUI: rows <see cref="RegionTop"/>..<see cref="RegionBottom"/> are
/// drawn shifted by <see cref="OffsetPx"/> (physical pixels) inside a clip while the rows outside stay still.
/// Exiting rows are stored top-to-bottom and sit directly below <see cref="RegionBottom"/> when the offset is
/// negative, or directly above <see cref="RegionTop"/> when it is positive.
/// </summary>
internal sealed class TuiRegionSmoothState
{
    private ThyraTermCell[] _cells = [];
    private ThyraTermCell[] _scratchCells = [];
    private byte[] _utf8 = [];
    private byte[] _scratchUtf8 = [];
    private int _utf8Count;

    public float OffsetPx { get; set; }
    public int RegionTop { get; set; }
    public int RegionBottom { get; set; }
    public int ExitingCols { get; private set; }
    public int ExitingRowCount { get; private set; }
    public long Version { get; private set; }
    public ReadOnlySpan<ThyraTermCell> ExitingCells => _cells.AsSpan(0, ExitingRowCount * ExitingCols);
    public ReadOnlySpan<byte> ExitingUtf8 => _utf8.AsSpan(0, _utf8Count);

    /// <summary>
    /// Records rows <paramref name="firstRow"/>.. of the previous frame as exiting. With <paramref name="append"/>,
    /// rows still exiting from the running animation are kept beyond them, farthest from the region edge.
    /// </summary>
    public void CaptureExiting(ReadOnlySpan<ThyraTermCell> prevCells, ReadOnlySpan<byte> prevUtf8, int cols,
        int firstRow, int count, int direction, bool append, int maxRows)
    {
        int oldRows = append && cols == ExitingCols ? ExitingRowCount : 0;
        if (cols <= 0 || count <= 0 || maxRows <= 0 || firstRow < 0 || (firstRow + count) * cols > prevCells.Length)
        {
            Clear();
            return;
        }

        int sequence = oldRows + count;
        int total = Math.Min(sequence, maxRows);
        int skip = direction > 0 ? sequence - total : 0;
        if (_scratchCells.Length < total * cols)
            _scratchCells = new ThyraTermCell[Math.Max(total * cols, 256)];

        int utf8Written = 0;
        for (int i = 0; i < total; i++)
        {
            int index = skip + i;
            bool fromPrev = direction > 0 ? index >= oldRows : index < count;
            if (fromPrev)
            {
                int row = firstRow + (direction > 0 ? index - oldRows : index);
                AppendRow(prevCells.Slice(row * cols, cols), prevUtf8, i * cols, ref utf8Written);
            }
            else
            {
                int row = direction > 0 ? index : index - count;
                AppendRow(_cells.AsSpan(row * cols, cols), ExitingUtf8, i * cols, ref utf8Written);
            }
        }

        (_cells, _scratchCells) = (_scratchCells, _cells);
        (_utf8, _scratchUtf8) = (_scratchUtf8, _utf8);
        _utf8Count = utf8Written;
        ExitingCols = cols;
        ExitingRowCount = total;
        Version++;
    }

    public void Clear()
    {
        OffsetPx = 0f;
        ExitingRowCount = 0;
        ExitingCols = 0;
        _utf8Count = 0;
        Version++;
    }

    private void AppendRow(ReadOnlySpan<ThyraTermCell> row, ReadOnlySpan<byte> utf8, int destIndex, ref int utf8Written)
    {
        for (int c = 0; c < row.Length; c++)
        {
            var cell = row[c];
            if (cell.Utf8Len > 0 && cell.Utf8Offset + cell.Utf8Len <= (uint)utf8.Length)
            {
                if (_scratchUtf8.Length < utf8Written + cell.Utf8Len)
                    Array.Resize(ref _scratchUtf8, Math.Max(1024, (utf8Written + cell.Utf8Len) * 2));
                utf8.Slice((int)cell.Utf8Offset, cell.Utf8Len).CopyTo(_scratchUtf8.AsSpan(utf8Written));
                cell.Utf8Offset = (uint)utf8Written;
                utf8Written += cell.Utf8Len;
            }
            else
            {
                cell.Utf8Offset = 0;
                cell.Utf8Len = 0;
            }
            _scratchCells[destIndex + c] = cell;
        }
    }
}

internal sealed class D2DTerminalRenderer : IDisposable
{
    public const float PaddingX = 10;
    public const float PaddingY = 8;

    private const Format BufferFormat = Format.B8G8R8A8_UNorm;
    private const int LayoutsPerStyle = 128;
    private const int DeviceRemoved = unchecked((int)0x887A0005);
    private const int DeviceHung = unchecked((int)0x887A0006);
    private const int DeviceReset = unchecked((int)0x887A0007);
    private const int RecreateTarget = unchecked((int)0x8899000C);
    private const ushort TextStyle = ThyraCellFlags.Bold | ThyraCellFlags.Italic;
    private const uint HoverLinkDarkArgb = 0xFF60A5FA;
    private const uint HoverLinkLightArgb = 0xFF0067C0;
    private const float HoverLinkThickness = 1.25f;

    private static readonly Guid PanelNativeId = new("63aad0b8-7c24-40ff-85a8-640d944cc325");
    private static readonly Guid CompositorSwapChainId = new("fc084699-67d8-40e1-ade7-08901d84ffda");

    private readonly SwapChainPanel _panel;
    private readonly Border _compositionHost;
    private readonly IDWriteFactory1 _writeFactory;
    private readonly IDWriteTypography _noLigatures;
    private readonly IDWriteTextFormat?[] _formats = new IDWriteTextFormat?[4];
    private readonly LayoutCache[] _layouts = [new(), new(), new(), new()];
    private readonly char[] _asciiText = new char[128];
    private readonly ClusterMetrics[] _clusterMetrics = new ClusterMetrics[128];
    private ulong[] _prevRowHashes = [];
    private bool _haveRowHashes;
    private bool _sceneValid;
    private int _prevCols;
    private int _prevRows;
    private TerminalSelection? _prevSelection;
    private Cursor? _prevCursor;
    private TerminalThemePalette? _prevPalette;
    private float _prevOpacity;
    private uint _prevBackground;
    private uint _prevCursorColor;
    private float _prevSnappedScrollPx;
    private float _prevScrollOffsetPx;
    private float _prevScrollbarOpacity;
    private Wire.TerminalHistoryViewport? _prevHistory;
    private long _prevScrollCacheVersion;
    private float _prevTuiSnappedPx;
    private long _prevTuiVersion;
    private TerminalLinkRegion[] _prevLinkRegions = [];
    private bool _clearType;
    private bool? _darkTextTheme;
    private nint _monitor;
    private PixelGeometry _pixelGeometry;
    private IDWriteRenderingParams? _textParams;
    private IDWriteRenderingParams? _atlasParams;

    private ID3D11Device? _d3d;
    private ID2D1Factory1? _d2dFactory;
    private ID2D1Device? _d2dDevice;
    private ID2D1DeviceContext? _context;
    private IDXGISwapChain2? _swapChain;
    private ID2D1Bitmap1? _target;
    private ID2D1Bitmap1? _sceneBitmap;
    private ID2D1SolidColorBrush? _brush;
    private GlyphAtlas? _atlas;
    private SpriteVisual? _compositionVisual;
    private CompositionSurfaceBrush? _compositionBrush;
    private ICompositionSurface? _compositionSurface;
    private string? _fontFamily;
    private float _fontSize;
    private float _fontHeight;
    private float _rawCellWidth;
    private bool _enableLigatures;
    private bool _translucent;
    private uint _width;
    private uint _height;
    private float _scaleX;
    private float _scaleY;
    private bool _attached;
    private bool _warp;

    private readonly record struct Cursor(int Column, int Row, int Span, byte Shape);
    private readonly record struct CachedLayout(string Text, IDWriteTextLayout Layout, bool FitsGrid, float Width);

    private sealed class LayoutCache
    {
        private readonly Dictionary<string, LinkedListNode<CachedLayout>> _entries = new(StringComparer.Ordinal);
        private readonly LinkedList<CachedLayout> _recency = new();

        public bool TryGet(ReadOnlySpan<char> text, out CachedLayout layout)
        {
            if (_entries.GetAlternateLookup<ReadOnlySpan<char>>().TryGetValue(text, out var node))
            {
                _recency.Remove(node);
                _recency.AddLast(node);
                layout = node.Value;
                return true;
            }

            layout = default;
            return false;
        }

        public void Add(CachedLayout layout)
        {
            if (_entries.Count == LayoutsPerStyle)
            {
                var oldest = _recency.First!;
                _recency.RemoveFirst();
                _entries.Remove(oldest.Value.Text);
                oldest.Value.Layout.Dispose();
                oldest.Value = layout;
                _recency.AddLast(oldest);
                _entries.Add(layout.Text, oldest);
                return;
            }

            _entries.Add(layout.Text, _recency.AddLast(layout));
        }

        public void Clear()
        {
            foreach (var entry in _recency)
                entry.Layout.Dispose();
            _entries.Clear();
            _recency.Clear();
        }
    }

    public D2DTerminalRenderer(SwapChainPanel panel, Border compositionHost)
    {
        _panel = panel;
        _compositionHost = compositionHost;
        _writeFactory = DWrite.DWriteCreateFactory<IDWriteFactory1>();
        try
        {
            _noLigatures = _writeFactory.CreateTypography();
            _noLigatures.AddFontFeature(new FontFeature { NameTag = FontFeatureTag.ContextualAlternates, Parameter = 0 });
            _noLigatures.AddFontFeature(new FontFeature { NameTag = FontFeatureTag.StandardLigatures, Parameter = 0 });
            _noLigatures.AddFontFeature(new FontFeature { NameTag = FontFeatureTag.DiscretionaryLigatures, Parameter = 0 });
        }
        catch
        {
            _noLigatures?.Dispose();
            _writeFactory.Dispose();
            throw;
        }
    }

    public float CellWidth { get; private set; }
    public float CellHeight { get; private set; }
    public float CellHeightPx => MathF.Max(1f, MathF.Round(CellHeight * (_scaleY > 0 ? _scaleY : 1f)));
    public float ScaleX => _scaleX > 0 ? _scaleX : 1f;
    public float ScaleY => _scaleY > 0 ? _scaleY : 1f;
    public float GridLeft { get; private set; }
    public float GridTop { get; private set; }
    public int AtlasKilobytes => _atlas?.Kilobytes ?? 0;
    public bool IsReady => _target is not null;
    public bool IsHardware => IsReady && !_warp;

    public (int Columns, int Rows) GridSize()
    {
        int width = (int)_width - 2 * (int)MathF.Round(GridLeft * _scaleX);
        int height = (int)_height - 2 * (int)MathF.Round(GridTop * _scaleY);
        int cellWidth = Math.Max(1, (int)MathF.Round(CellWidth * _scaleX));
        int cellHeight = Math.Max(1, (int)MathF.Round(CellHeight * _scaleY));
        return (Math.Clamp(width / cellWidth, 2, 1000), Math.Clamp(height / cellHeight, 1, 1000));
    }

    public void SetFont(string family, float size, float lineHeight, float scaleX, float scaleY, bool enableLigatures)
    {
        scaleX = MathF.Max(0.5f, scaleX);
        scaleY = MathF.Max(0.5f, scaleY);
        bool fontChanged = _fontFamily != family || _fontSize != size;
        if (fontChanged || _enableLigatures != enableLigatures)
        {
            ClearLayouts();
            ClearGlyphs();
            _sceneValid = false;
            _enableLigatures = enableLigatures;
        }

        if (fontChanged)
        {
            for (int i = 0; i < _formats.Length; i++)
            {
                _formats[i]?.Dispose();
                _formats[i] = null;
                var format = _writeFactory.CreateTextFormat(family,
                    (i & ThyraCellFlags.Bold) != 0 ? FontWeight.Bold : FontWeight.Normal,
                    (i & ThyraCellFlags.Italic) != 0 ? FontStyle.Italic : FontStyle.Normal,
                    FontStretch.Normal, size);
                _formats[i] = format;
                format.WordWrapping = WordWrapping.NoWrap;
            }

            using var metricsLayout = _writeFactory.CreateTextLayout("MMMMMMMMMM", _formats[0]!, 4096, 4096);
            var metrics = metricsLayout.Metrics;
            _rawCellWidth = MathF.Max(1, metrics.WidthIncludingTrailingWhitespace / 10);
            _fontHeight = metrics.Height;
            var line = new LineMetrics[1];
            if (metricsLayout.GetLineMetrics(line, out uint lineCount).Success && lineCount == 1)
            {
                foreach (var format in _formats)
                    format!.SetLineSpacing(LineSpacingMethod.Uniform, _fontHeight, line[0].Baseline);
            }
            _fontFamily = family;
            _fontSize = size;
        }

        float width = SnapLength(_rawCellWidth, scaleX);
        float height = SnapLength(_fontHeight * lineHeight, scaleY);
        if (width != CellWidth || height != CellHeight)
        {
            ClearGlyphs();
            _sceneValid = false;
        }
        (CellWidth, CellHeight) = (width, height);
        GridLeft = Snap(PaddingX, scaleX);
        GridTop = Snap(PaddingY, scaleY);
    }

    public void Resize(double dipWidth, double dipHeight, float scaleX, float scaleY, bool translucent, bool hardware)
    {
        if (dipWidth <= 0 || dipHeight <= 0)
            return;

        scaleX = MathF.Max(0.5f, scaleX);
        scaleY = MathF.Max(0.5f, scaleY);
        uint width = Math.Max(1u, (uint)Math.Round(dipWidth * scaleX));
        uint height = Math.Max(1u, (uint)Math.Round(dipHeight * scaleY));
        if (_target is not null && _width == width && _height == height && _scaleX == scaleX && _scaleY == scaleY)
        {
            if (_translucent != translucent)
            {
                ReleaseScene();
                _translucent = translucent;
                UpdatePresentation(translucent);
            }
            return;
        }

        if (_scaleX != scaleX || _scaleY != scaleY)
            ClearGlyphs();

        if (_swapChain is null)
            CreateGraphics(width, height, hardware);
        else
        {
            ReleaseTarget();
            if (_width != width || _height != height)
                _swapChain.ResizeBuffers(0, width, height, Format.Unknown, SwapChainFlags.None).CheckError();
        }

        using var surface = _swapChain!.GetBuffer<IDXGISurface>(0);
        float dpiX = 96 * scaleX;
        float dpiY = 96 * scaleY;
        var pixelFormat = new PixelFormat(BufferFormat, Vortice.DCommon.AlphaMode.Premultiplied);
        _target = _context!.CreateBitmapFromDxgiSurface(surface,
            new BitmapProperties1(pixelFormat, dpiX, dpiY, BitmapOptions.Target | BitmapOptions.CannotDraw));
        _context.Target = _target;
        _context.SetDpi(dpiX, dpiY);
        _translucent = translucent;
        (_width, _height, _scaleX, _scaleY) = (width, height, scaleX, scaleY);
        UpdatePresentation(translucent, resized: true);
    }

    private void CreateGraphics(uint width, uint height, bool hardware)
    {
        _warp = !hardware;
        D3D11.D3D11CreateDevice(null, hardware ? DriverType.Hardware : DriverType.Warp,
            DeviceCreationFlags.BgraSupport, null, out _d3d).CheckError();

        using var dxgi = _d3d!.QueryInterface<IDXGIDevice>();
        using var adapter = dxgi.GetAdapter();
        using var factory = adapter.GetParent<IDXGIFactory2>();
        _d2dFactory = D2D1.D2D1CreateFactory<ID2D1Factory1>();
        _d2dDevice = _d2dFactory.CreateDevice(dxgi);
        _context = _d2dDevice.CreateDeviceContext(DeviceContextOptions.None);
        _brush = _context.CreateSolidColorBrush(new Color4(0, 0, 0, 1));

        using var chain = factory.CreateSwapChainForComposition(_d3d, new SwapChainDescription1
        {
            Width = width,
            Height = height,
            Format = BufferFormat,
            SampleDescription = new SampleDescription(1, 0),
            BufferUsage = Usage.RenderTargetOutput,
            BufferCount = 2,
            Scaling = Scaling.Stretch,
            SwapEffect = SwapEffect.FlipSequential,
            AlphaMode = Vortice.DXGI.AlphaMode.Premultiplied,
        });
        _swapChain = chain.QueryInterface<IDXGISwapChain2>();
    }

    private void UpdatePresentation(bool translucent, bool resized = false)
    {
        var chain = _swapChain!;
        if (translucent)
        {
            // SwapChainPanel hosts external content which WinUI composites as opaque.
            // A surface brush keeps the same swap chain in the XAML composition tree.
            if (_compositionVisual is null)
            {
                if (_attached)
                {
                    AttachSwapChain(0);
                    _attached = false;
                }
                var compositor = ElementCompositionPreview.GetElementVisual(_compositionHost).Compositor;
                _compositionSurface = GetCompositionSurface(compositor, chain.NativePointer);
                _compositionBrush = compositor.CreateSurfaceBrush(_compositionSurface);
                _compositionBrush.Stretch = CompositionStretch.None;
                _compositionBrush.HorizontalAlignmentRatio = 0;
                _compositionBrush.VerticalAlignmentRatio = 0;
                _compositionBrush.BitmapInterpolationMode = CompositionBitmapInterpolationMode.NearestNeighbor;
                _compositionVisual = compositor.CreateSpriteVisual();
                _compositionVisual.Brush = _compositionBrush;
                ElementCompositionPreview.SetElementChildVisual(_compositionHost, _compositionVisual);
                resized = true;
            }

            if (resized)
            {
                chain.MatrixTransform = Matrix3x2.CreateScale(1 / _scaleX, 1 / _scaleY);
                _compositionVisual.Size = new Vector2(_width / _scaleX, _height / _scaleY);
            }
        }
        else
        {
            if (!_attached)
            {
                ReleaseCompositionVisual();
                AttachSwapChain(chain.NativePointer);
                _attached = true;
                resized = true;
            }

            if (resized)
                chain.MatrixTransform = Matrix3x2.CreateScale(1 / _scaleX, 1 / _scaleY);
        }
    }

    private static unsafe ICompositionSurface GetCompositionSurface(Compositor compositor, nint swapChain)
    {
        nint ptr = ((WinRT.IWinRTObject)compositor).NativeObject.ThisPtr;
        var iid = CompositorSwapChainId;
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(ptr, in iid, out nint interop));
        try
        {
            // ICompositorSwapChainInterop extends ICompositorInterop.
            var createSurface = (delegate* unmanaged[Stdcall]<nint, nint, nint*, int>)(*(nint**)interop)[5];
            nint surface = 0;
            Marshal.ThrowExceptionForHR(createSurface(interop, swapChain, &surface));
            try
            {
                return WinRT.MarshalInterface<ICompositionSurface>.FromAbi(surface);
            }
            finally
            {
                Marshal.Release(surface);
            }
        }
        finally
        {
            Marshal.Release(interop);
        }
    }

    private void ReleaseCompositionVisual()
    {
        try
        {
            if (_compositionVisual is not null)
            {
                ElementCompositionPreview.SetElementChildVisual(_compositionHost, null);
                _compositionVisual.Brush = null;
            }
            if (_compositionBrush is not null)
                _compositionBrush.Surface = null;
        }
        catch (Exception error) when (error is COMException || IsDeviceLoss(error))
        {
            System.Diagnostics.Debug.WriteLine(error);
        }
        finally
        {
            _compositionVisual?.Dispose();
            _compositionBrush?.Dispose();
            // Each surface was created for this swap chain and has a private projection.
            if (_compositionSurface is IDisposable closeable)
                closeable.Dispose();
            else if (_compositionSurface is WinRT.IWinRTObject projected)
                projected.NativeObject.Dispose();

            _compositionVisual = null;
            _compositionBrush = null;
            _compositionSurface = null;
        }
    }

    private unsafe void AttachSwapChain(nint swapChain)
    {
        nint ptr = ((WinRT.IWinRTObject)_panel).NativeObject.ThisPtr;
        var iid = PanelNativeId;
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(ptr, in iid, out nint nativePanel));
        try
        {
            var vtable = *(nint**)nativePanel;
            var setSwapChain = (delegate* unmanaged[Stdcall]<nint, nint, int>)vtable[3];
            Marshal.ThrowExceptionForHR(setSwapChain(nativePanel, swapChain));
        }
        finally
        {
            Marshal.Release(nativePanel);
        }
    }

    public static bool IsDeviceLoss(Exception error) =>
        error.HResult is DeviceRemoved or DeviceHung or DeviceReset or RecreateTarget ||
        error is SharpGenException dx && dx.ResultCode.Code is DeviceRemoved or DeviceHung or DeviceReset or RecreateTarget;

    public bool Draw(
        ThyraTermMeta meta, ReadOnlySpan<ThyraTermCell> cells, ReadOnlySpan<byte> utf8, ReadOnlySpan<ulong> rowHashes,
        TerminalThemePalette theme, TerminalFrameColors? colors, float opacity, TerminalSelection? selection, bool focused, bool cursorOn,
        bool enableClearType,
        float scrollOffsetPx = 0f, ScrollbackRowCache? scrollCache = null, Wire.TerminalHistoryViewport? history = null, float scrollbarOpacity = 0f,
        TuiRegionSmoothState? tuiSmooth = null, IReadOnlyList<TerminalLinkRegion>? hoveredLinkRegions = null)
    {
        if (_context is not { } context || _target is null)
            return false;

        ConfigureText(context, enableClearType && !_translucent && opacity >= 0.999f, theme.IsDark);
        _sceneBitmap ??= context.CreateBitmap(new SizeI((int)_width, (int)_height), 0, 0,
            new BitmapProperties1(new PixelFormat(BufferFormat,
                _translucent ? Vortice.DCommon.AlphaMode.Premultiplied : Vortice.DCommon.AlphaMode.Ignore),
                96 * _scaleX, 96 * _scaleY, BitmapOptions.Target));
        int cols = (int)meta.Cols;
        int rows = (int)meta.Rows;
        var cursor = GetCursor(meta, cells, focused, cursorOn);
        uint backgroundArgb = colors?.Background ?? theme.BackgroundArgb;
        uint cursorColor = colors?.Cursor ?? theme.CursorArgb;
        bool full = !_sceneValid || _prevCols != cols || _prevRows != rows ||
            _prevPalette != theme || _prevOpacity != opacity || _prevBackground != backgroundArgb;
        bool haveHashes = rowHashes.Length == rows;
        bool compareHashes = haveHashes && _haveRowHashes;
        bool sceneChanged = false;
        var background = Color(backgroundArgb, _translucent ? opacity : 1);

        context.Target = _sceneBitmap;
        context.TextAntialiasMode = _clearType ? Vortice.Direct2D1.TextAntialiasMode.Cleartype
            : Vortice.Direct2D1.TextAntialiasMode.Grayscale;
        try
        {
            for (int row = 0; row < rows; row++)
            {
                bool selectionChanged = SelectionInRow(selection, row, cols) != SelectionInRow(_prevSelection, row, cols);
                if (!full && compareHashes && rowHashes[row] == _prevRowHashes[row] && !selectionChanged)
                    continue;

                if (!sceneChanged)
                {
                    context.BeginDraw();
                    sceneChanged = true;
                    if (full)
                        context.Clear(background);
                }

                float rowTop = Snap(GridTop + row * CellHeight, _scaleY);
                float rowBottom = Snap(rowTop + CellHeight, _scaleY);
                context.PushAxisAlignedClip(new RawRectF(0, rowTop, _width / _scaleX, rowBottom), AntialiasMode.Aliased);
                try
                {
                    if (!full)
                        context.Clear(background);
                    int index = row * cols;
                    var line = cells.Slice(index, cols);
                    DrawRowAt(context, line, utf8, rowTop, index, theme.SelectionArgb, selection, allowClearType: _clearType);
                }
                finally
                {
                    context.PopAxisAlignedClip();
                }
            }
        }
        finally
        {
            if (sceneChanged)
                context.EndDraw().CheckError();
        }

        bool hasScrollOffset = MathF.Abs(scrollOffsetPx) >= 0.05f;
        float snappedScrollPx = hasScrollOffset ? MathF.Round(scrollOffsetPx) : 0f;
        bool effectiveScroll = MathF.Abs(snappedScrollPx) >= 1f;
        float offsetDip = effectiveScroll ? snappedScrollPx / _scaleY : 0f;
        bool showScrollbar = history is { Total: > 0 } hm && hm.Total > hm.Rows && scrollbarOpacity > 0.01f;
        float clampedScrollbarOpacity = showScrollbar ? Math.Clamp(scrollbarOpacity, 0f, 1f) : 0f;
        long cacheVersion = scrollCache?.Version ?? 0;

        float tuiSnappedPx = !effectiveScroll && tuiSmooth is { } smooth && MathF.Abs(smooth.OffsetPx) >= 0.35f &&
            smooth.RegionTop >= 0 && smooth.RegionTop <= smooth.RegionBottom && smooth.RegionBottom < rows
                ? MathF.Round(smooth.OffsetPx)
                : 0f;
        bool tuiActive = MathF.Abs(tuiSnappedPx) >= 1f;
        long tuiVersion = tuiActive ? tuiSmooth!.Version : 0;
        bool linkHoverChanged = !SameRegions(hoveredLinkRegions, _prevLinkRegions);

        bool compositeChanged =
            sceneChanged ||
            linkHoverChanged ||
            cursor != _prevCursor ||
            (cursor is not null && cursorColor != _prevCursorColor) ||
            MathF.Abs(snappedScrollPx - _prevSnappedScrollPx) >= 0.5f ||
            tuiSnappedPx != _prevTuiSnappedPx ||
            tuiVersion != _prevTuiVersion ||
            MathF.Abs(clampedScrollbarOpacity - _prevScrollbarOpacity) >= 0.005f ||
            (showScrollbar && (history != _prevHistory || MathF.Abs(scrollOffsetPx - _prevScrollOffsetPx) >= 0.1f)) ||
            (effectiveScroll && cacheVersion != _prevScrollCacheVersion);

        if (!compositeChanged)
            return false;

        context.Target = _target;
        context.TextAntialiasMode = Vortice.Direct2D1.TextAntialiasMode.Grayscale;
        context.BeginDraw();
        try
        {
            if (tuiActive)
            {
                DrawTuiRegionScroll(context, tuiSmooth!, tuiSnappedPx / _scaleY, cols, background, theme.SelectionArgb,
                    cursor, cursorColor);
                DrawLinkHover(context, hoveredLinkRegions, cells, cols, rows, theme.IsDark,
                    tuiSmooth!.RegionTop, tuiSmooth.RegionBottom, tuiSnappedPx / _scaleY);
            }
            else if (!effectiveScroll)
            {
                context.PrimitiveBlend = PrimitiveBlend.Copy;
                context.DrawBitmap(_sceneBitmap, null, 1, InterpolationMode.NearestNeighbor, null, null);
                context.PrimitiveBlend = PrimitiveBlend.SourceOver;
                if (cursor is { } visible)
                    DrawCursor(context, visible.Column, visible.Row, visible.Span, visible.Shape, cursorColor, 0f);
                DrawLinkHover(context, hoveredLinkRegions, cells, cols, rows, theme.IsDark, 0, -1, 0f);
            }
            else
            {
                context.PrimitiveBlend = PrimitiveBlend.Copy;
                context.Clear(background);
                context.PrimitiveBlend = PrimitiveBlend.SourceOver;

                float gridLeft = GridLeft;
                float gridTop = GridTop;
                float gridRight = Snap(GridLeft + cols * CellWidth, _scaleX);
                float gridBottom = Snap(GridTop + rows * CellHeight, _scaleY);
                float gridHeight = gridBottom - gridTop;
                var viewportClip = new RawRectF(gridLeft, gridTop, gridRight, gridBottom);

                context.PushAxisAlignedClip(viewportClip, AntialiasMode.Aliased);
                try
                {
                    if (offsetDip > 0f && offsetDip < gridHeight)
                    {
                        float dstTop = Snap(gridTop + offsetDip, _scaleY);
                        float visibleHeight = gridBottom - dstTop;
                        if (visibleHeight > 0f)
                        {
                            var srcRect = new RawRectF(gridLeft, gridTop, gridRight, gridTop + visibleHeight);
                            var dstRect = new RawRectF(gridLeft, dstTop, gridRight, gridBottom);
                            context.PrimitiveBlend = PrimitiveBlend.Copy;
                            context.DrawBitmap(_sceneBitmap, dstRect, 1f, InterpolationMode.NearestNeighbor, srcRect, null);
                            context.PrimitiveBlend = PrimitiveBlend.SourceOver;
                        }
                    }
                    else if (offsetDip < 0f && -offsetDip < gridHeight)
                    {
                        float shiftDip = -offsetDip;
                        float srcTop = Snap(gridTop + shiftDip, _scaleY);
                        float visibleHeight = gridBottom - srcTop;
                        if (visibleHeight > 0f)
                        {
                            var srcRect = new RawRectF(gridLeft, srcTop, gridRight, gridBottom);
                            var dstRect = new RawRectF(gridLeft, gridTop, gridRight, gridTop + visibleHeight);
                            context.PrimitiveBlend = PrimitiveBlend.Copy;
                            context.DrawBitmap(_sceneBitmap, dstRect, 1f, InterpolationMode.NearestNeighbor, srcRect, null);
                            context.PrimitiveBlend = PrimitiveBlend.SourceOver;
                        }
                    }

                    if (scrollCache is not null && CellHeight > 0f)
                    {
                        int firstRelRow;
                        int lastRelRow;
                        if (offsetDip > 0f)
                        {
                            int exposed = (int)MathF.Ceiling(offsetDip / CellHeight);
                            firstRelRow = -exposed;
                            lastRelRow = -1;
                        }
                        else
                        {
                            int exposed = (int)MathF.Ceiling(-offsetDip / CellHeight);
                            firstRelRow = rows;
                            lastRelRow = rows + exposed - 1;
                        }

                        for (int relRow = firstRelRow; relRow <= lastRelRow; relRow++)
                        {
                            float rowTop = Snap(gridTop + relRow * CellHeight + offsetDip, _scaleY);
                            if (rowTop + CellHeight <= gridTop || rowTop >= gridBottom)
                                continue;

                            if (scrollCache.TryGetRow(relRow, history, rows, cols, out var cachedRow))
                            {
                                int lineCols = Math.Min(cols, cachedRow.Cells.Length);
                                if (lineCols > 0)
                                {
                                    DrawRowAt(context, cachedRow.Cells.AsSpan(0, lineCols), cachedRow.Utf8, rowTop,
                                        firstIndex: 0, theme.SelectionArgb, selection: null, allowClearType: false);
                                }
                            }
                        }
                    }

                    if (cursor is { } visible)
                        DrawCursor(context, visible.Column, visible.Row, visible.Span, visible.Shape, cursorColor, offsetDip);
                    DrawLinkHover(context, hoveredLinkRegions, cells, cols, rows, theme.IsDark, 0, rows - 1, offsetDip);
                }
                finally
                {
                    context.PopAxisAlignedClip();
                }
            }

            if (showScrollbar)
                DrawOverlayScrollbar(context, history!, scrollOffsetPx, clampedScrollbarOpacity, theme);
        }
        finally
        {
            context.EndDraw().CheckError();
        }

        _swapChain!.Present(0, PresentFlags.None).CheckError();
        if (haveHashes)
        {
            if (_prevRowHashes.Length < rows)
                _prevRowHashes = new ulong[rows];
            rowHashes.CopyTo(_prevRowHashes);
        }
        _haveRowHashes = haveHashes;
        _sceneValid = true;
        (_prevBackground, _prevCursorColor) = (backgroundArgb, cursorColor);
        (_prevCols, _prevRows, _prevPalette, _prevOpacity, _prevSelection, _prevCursor) =
            (cols, rows, theme, opacity, selection, cursor);
        (_prevSnappedScrollPx, _prevScrollOffsetPx, _prevScrollbarOpacity, _prevHistory, _prevScrollCacheVersion) =
            (snappedScrollPx, scrollOffsetPx, clampedScrollbarOpacity, history, cacheVersion);
        (_prevTuiSnappedPx, _prevTuiVersion) = (tuiSnappedPx, tuiVersion);
        if (linkHoverChanged)
            _prevLinkRegions = hoveredLinkRegions is { Count: > 0 } ? [.. hoveredLinkRegions] : [];
        return true;
    }

    private static bool SameRegions(IReadOnlyList<TerminalLinkRegion>? regions, TerminalLinkRegion[] previous)
    {
        int count = regions?.Count ?? 0;
        if (count != previous.Length)
            return false;
        for (int i = 0; i < count; i++)
        {
            if (regions![i] != previous[i])
                return false;
        }
        return true;
    }

    // Rows shiftTop..shiftBottom are drawn moved by shiftDip and are dropped once they leave that band.
    private void DrawLinkHover(ID2D1DeviceContext context, IReadOnlyList<TerminalLinkRegion>? regions,
        ReadOnlySpan<ThyraTermCell> cells, int cols, int rows, bool dark, int shiftTop, int shiftBottom, float shiftDip)
    {
        if (regions is not { Count: > 0 } || cols <= 0 || rows <= 0)
            return;

        var brush = Brush(dark ? HoverLinkDarkArgb : HoverLinkLightArgb);
        float thickness = SnapLength(HoverLinkThickness, _scaleY);
        float bandTop = Snap(GridTop + shiftTop * CellHeight, _scaleY);
        float bandBottom = Snap(GridTop + (shiftBottom + 1) * CellHeight, _scaleY);
        for (int i = 0; i < regions.Count; i++)
        {
            var region = regions[i];
            if (region.Row < 0 || region.Row >= rows)
                continue;
            int start = Math.Clamp(region.StartCol, 0, cols - 1);
            int end = Math.Clamp(region.EndCol, 0, cols - 1);
            if (end < start)
                continue;
            int last = region.Row * cols + end;
            if (end + 1 < cols && last + 1 < cells.Length && (cells[last].Flags & ThyraCellFlags.Wide) != 0)
                end++;

            bool shifted = region.Row >= shiftTop && region.Row <= shiftBottom;
            float rowTop = Snap(GridTop + region.Row * CellHeight + (shifted ? shiftDip : 0f), _scaleY);
            var rect = CellRectAt(start, rowTop, end - start + 1);
            float bottom = Snap(rect.Bottom - thickness, _scaleY);
            float top = bottom - thickness;
            if (shifted && (top < bandTop || bottom > bandBottom))
                continue;
            context.FillRectangle(new RawRectF(rect.Left, top, rect.Right, bottom), brush);
        }
    }

    // Pinned rows come straight from the scene bitmap at zero offset; only the clipped interior moves.
    private void DrawTuiRegionScroll(
        ID2D1DeviceContext context, TuiRegionSmoothState smooth, float offsetDip, int cols, Color4 background,
        uint selectionColor, Cursor? cursor, uint cursorColor)
    {
        var scene = _sceneBitmap!;
        context.PrimitiveBlend = PrimitiveBlend.Copy;
        context.DrawBitmap(scene, null, 1, InterpolationMode.NearestNeighbor, null, null);

        int regionTop = smooth.RegionTop;
        int regionBottom = smooth.RegionBottom;
        float panelRight = _width / _scaleX;
        float topY = Snap(GridTop + regionTop * CellHeight, _scaleY);
        float bottomY = Snap(GridTop + (regionBottom + 1) * CellHeight, _scaleY);
        bool cursorInRegion = cursor is { } c && c.Row >= regionTop && c.Row <= regionBottom;

        context.PushAxisAlignedClip(new RawRectF(0, topY, panelRight, bottomY), AntialiasMode.Aliased);
        try
        {
            context.Clear(background);
            var source = new RawRectF(0, topY, panelRight, bottomY);
            var destination = new RawRectF(0, topY + offsetDip, panelRight, bottomY + offsetDip);
            context.DrawBitmap(scene, destination, 1f, InterpolationMode.NearestNeighbor, source, null);
            context.PrimitiveBlend = PrimitiveBlend.SourceOver;

            int exitingRows = smooth.ExitingRowCount;
            int lineCols = Math.Min(cols, smooth.ExitingCols);
            if (exitingRows > 0 && lineCols > 0)
            {
                var exitingCells = smooth.ExitingCells;
                var exitingUtf8 = smooth.ExitingUtf8;
                int firstRow = offsetDip < 0f ? regionBottom + 1 : regionTop - exitingRows;
                for (int i = 0; i < exitingRows; i++)
                {
                    float rowTop = Snap(GridTop + (firstRow + i) * CellHeight + offsetDip, _scaleY);
                    if (rowTop + CellHeight <= topY || rowTop >= bottomY)
                        continue;
                    var line = exitingCells.Slice(i * smooth.ExitingCols, lineCols);
                    DrawRowAt(context, line, exitingUtf8, rowTop, firstIndex: 0, selectionColor, selection: null,
                        allowClearType: false);
                }
            }

            if (cursorInRegion && cursor is { } inside)
                DrawCursor(context, inside.Column, inside.Row, inside.Span, inside.Shape, cursorColor, offsetDip);
        }
        finally
        {
            context.PopAxisAlignedClip();
            context.PrimitiveBlend = PrimitiveBlend.SourceOver;
        }

        if (!cursorInRegion && cursor is { } pinned)
            DrawCursor(context, pinned.Column, pinned.Row, pinned.Span, pinned.Shape, cursorColor, 0f);
    }

    private void DrawRowAt(
        ID2D1DeviceContext context, ReadOnlySpan<ThyraTermCell> line, ReadOnlySpan<byte> utf8,
        float rowTop, int firstIndex, uint selectionColor, TerminalSelection? selection, bool allowClearType)
    {
        DrawBackgrounds(context, line, rowTop, firstIndex, selectionColor, selection);
        DrawText(context, line, utf8, rowTop, allowClearType);
        DrawDecorations(context, line, rowTop);
    }

    private void DrawOverlayScrollbar(
        ID2D1DeviceContext context, Wire.TerminalHistoryViewport history, float scrollOffsetPx, float opacity, TerminalThemePalette theme)
    {
        float panelWidth = _width / _scaleX;
        float panelHeight = _height / _scaleY;
        float thumbWidth = SnapLength(5f, _scaleX);
        float marginRight = Snap(4f, _scaleX);
        float marginY = Snap(6f, _scaleY);
        float trackTop = marginY;
        float trackBottom = MathF.Max(trackTop + 1f, panelHeight - marginY);
        float trackHeight = trackBottom - trackTop;
        if (trackHeight <= 4f || panelWidth <= thumbWidth + marginRight)
            return;

        float visibleRatio = Math.Clamp((float)history.Rows / history.Total, 0f, 1f);
        float minThumbHeight = MathF.Min(28f, trackHeight);
        float thumbHeight = Math.Clamp(trackHeight * visibleRatio, minThumbHeight, trackHeight);

        float maxTop = Math.Max(1, history.Total - history.Rows);
        float continuousTop = history.Top - scrollOffsetPx / CellHeightPx;
        float fraction = Math.Clamp(continuousTop / maxTop, 0f, 1f);
        float thumbTop = trackTop + fraction * (trackHeight - thumbHeight);
        float thumbRight = panelWidth - marginRight;
        float thumbLeft = thumbRight - thumbWidth;
        float radius = thumbWidth * 0.5f;

        var brush = Brush(theme.ForegroundArgb);
        brush.Opacity = 0.38f * opacity;
        try
        {
            context.FillRoundedRectangle(new RoundedRectangle
            {
                Rect = new RawRectF(thumbLeft, thumbTop, thumbRight, thumbTop + thumbHeight),
                RadiusX = radius,
                RadiusY = radius,
            }, brush);
        }
        finally
        {
            brush.Opacity = 1f;
        }
    }

    private static TerminalSelection? SelectionInRow(TerminalSelection? selection, int row, int cols)
    {
        if (selection is not { } range)
            return null;
        int start = Math.Max(range.Start, row * cols);
        int end = Math.Min(range.End, (row + 1) * cols - 1);
        return start <= end ? new TerminalSelection(start, end) : null;
    }

    private static Cursor? GetCursor(ThyraTermMeta meta, ReadOnlySpan<ThyraTermCell> cells, bool focused, bool cursorOn)
    {
        if (meta.CursorVisible == 0 || meta.CursorShape == 4 || !cursorOn ||
            meta.CursorRow >= meta.Rows || meta.CursorCol >= meta.Cols)
            return null;

        int column = (int)meta.CursorCol;
        int row = (int)meta.CursorRow;
        int index = row * (int)meta.Cols + column;
        if (column > 0 && (cells[index].Flags & ThyraCellFlags.WideSpacer) != 0 &&
            (cells[index - 1].Flags & ThyraCellFlags.Wide) != 0)
        {
            column--;
            index--;
        }

        int span = (cells[index].Flags & ThyraCellFlags.Wide) != 0 && column + 1 < meta.Cols ? 2 : 1;
        return new Cursor(column, row, span, focused ? meta.CursorShape : (byte)3);
    }

    public bool DisplayChanged() => GetMonitor() != _monitor;

    private nint GetMonitor()
    {
        var island = _panel.XamlRoot?.ContentIslandEnvironment;
        nint hwnd = island is null ? 0 : Microsoft.UI.Win32Interop.GetWindowFromWindowId(island.AppWindowId);
        return MonitorFromWindow(hwnd, 1);
    }

    private void ConfigureText(ID2D1DeviceContext context, bool clearType, bool dark)
    {
        nint monitor = GetMonitor();
        bool recalibrate = _textParams is null || _monitor != monitor || _darkTextTheme != dark;
        if (!recalibrate && _clearType == clearType)
            return;

        if (recalibrate)
        {
            using var defaults = monitor == 0 ? _writeFactory.CreateRenderingParams()
                : _writeFactory.CreateMonitorRenderingParams(monitor);
            _pixelGeometry = defaults.PixelGeometry;
            float gamma = Math.Clamp(defaults.Gamma, 1.8f, 2.0f);
            float contrast = dark ? 0.5f : 0.65f;
            var atlasParams = _writeFactory.CreateCustomRenderingParams(gamma, contrast, contrast, 0,
                PixelGeometry.Rgb, RenderingMode.NaturalSymmetric);
            _atlasParams?.Dispose();
            _atlasParams = atlasParams;
            ClearGlyphs();
        }

        var parameters = clearType
            ? _writeFactory.CreateCustomRenderingParams(_atlasParams!.Gamma, dark ? 0.5f : 0.65f,
                1, _pixelGeometry, RenderingMode.NaturalSymmetric)
            : _atlasParams!.QueryInterface<IDWriteRenderingParams>();
        try
        {
            context.TextRenderingParams = parameters;
        }
        catch
        {
            parameters.Dispose();
            throw;
        }
        _textParams?.Dispose();
        _textParams = parameters;
        (_clearType, _darkTextTheme, _monitor) = (clearType, dark, monitor);
        _sceneValid = false;
    }

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern nint MonitorFromWindow(nint window, uint flags);

    private void DrawBackgrounds(ID2D1DeviceContext context, ReadOnlySpan<ThyraTermCell> line,
        float rowTop, int firstIndex, uint selectionColor, TerminalSelection? selection)
    {
        int column = 0;
        while (column < line.Length)
        {
            int start = column;
            uint? color = Background(line[column], firstIndex + column, selectionColor, selection);
            while (++column < line.Length && Background(line[column], firstIndex + column, selectionColor, selection) == color)
            {
            }

            if (color.HasValue)
                context.FillRectangle(CellRectAt(start, rowTop, column - start), Brush(color.Value));
        }
    }

    private static uint? Background(ThyraTermCell cell, int index, uint selectionColor, TerminalSelection? selection)
    {
        if (selection?.Contains(index) == true)
            return selectionColor;
        return (cell.Flags & ThyraCellFlags.HasBg) != 0 ? cell.BgArgb : null;
    }

    private void DrawText(ID2D1DeviceContext context, ReadOnlySpan<ThyraTermCell> line, ReadOnlySpan<byte> utf8,
        float rowTop, bool allowClearType)
    {
        int column = 0;
        while (column < line.Length)
        {
            var cell = line[column];
            if (!HasText(cell))
            {
                column++;
                continue;
            }

            var text = Utf8(cell, utf8);
            if (_enableLigatures && IsAscii(cell, text))
            {
                int count = ReadAsciiRun(line[column..], utf8, cell.FgArgb, cell.Flags & TextStyle, out bool mayLigate);
                if (mayLigate && count > 1)
                {
                    var layout = GetLayout(_asciiText.AsSpan(0, count), cell.Flags & TextStyle);
                    if (layout.FitsGrid)
                    {
                        var origin = TextOriginAt(column, rowTop);
                        context.Transform = Matrix3x2.CreateScale(CellWidth / _rawCellWidth, 1) * Matrix3x2.CreateTranslation(origin);
                        context.DrawTextLayout(Vector2.Zero, layout.Layout, Brush(cell.FgArgb));
                        context.Transform = Matrix3x2.Identity;
                        column += count;
                        continue;
                    }
                }

                for (int end = column + count; column < end; column++)
                {
                    var ascii = line[column];
                    DrawCell(context, ascii, Utf8(ascii, utf8), column, rowTop, 1, allowClearType);
                }
                continue;
            }

            int span = (cell.Flags & ThyraCellFlags.Wide) != 0 && column + 1 < line.Length ? 2 : 1;
            DrawCell(context, cell, text, column, rowTop, span, allowClearType);
            column++;
        }
    }

    private int ReadAsciiRun(ReadOnlySpan<ThyraTermCell> cells, ReadOnlySpan<byte> utf8, uint color, int style,
        out bool mayLigate)
    {
        mayLigate = false;
        bool prevOp = false;
        int count = 0;
        foreach (var cell in cells[..Math.Min(cells.Length, _asciiText.Length)])
        {
            if (cell.FgArgb != color || (cell.Flags & TextStyle) != style || !HasText(cell))
                break;

            var text = Utf8(cell, utf8);
            if (!IsAscii(cell, text))
                break;
            char c = (char)text[0];
            _asciiText[count++] = c;
            bool isOp = "-=!<>:|&/*+~^.?#@".Contains(c);
            if (prevOp && isOp)
                mayLigate = true;
            prevOp = isOp;
        }

        return count;
    }

    internal static ReadOnlySpan<byte> Utf8(ThyraTermCell cell, ReadOnlySpan<byte> utf8) =>
        utf8.Slice((int)cell.Utf8Offset, cell.Utf8Len);

    private static bool HasText(ThyraTermCell cell) => cell.Utf8Len != 0 &&
        (cell.Flags & (ThyraCellFlags.Hidden | ThyraCellFlags.WideSpacer)) == 0;

    private static bool IsAscii(ThyraTermCell cell, ReadOnlySpan<byte> text) =>
        text.Length == 1 && text[0] is >= 33 and <= 126 && (cell.Flags & ThyraCellFlags.Wide) == 0;

    private CachedLayout GetLayout(ReadOnlySpan<char> text, int style)
    {
        var cache = _layouts[style];
        if (cache.TryGet(text, out var cached))
            return cached;

        string key = new(text);
        var layout = _writeFactory.CreateTextLayout(key, _formats[style]!, 16384, 4096);
        try
        {
            if (!_enableLigatures)
                layout.SetTypography(_noLigatures, new TextRange(0, (uint)key.Length));
            bool fits = key.Length > 1 && FitsAsciiGrid(layout, key.Length);
            cached = new CachedLayout(key, layout, fits, layout.Metrics.WidthIncludingTrailingWhitespace);
            cache.Add(cached);
            return cached;
        }
        catch
        {
            layout.Dispose();
            throw;
        }
    }

    private bool FitsAsciiGrid(IDWriteTextLayout layout, int count)
    {
        var result = layout.GetClusterMetrics(_clusterMetrics, out uint actualCount);
        if (result.Failure)
            return false;

        float advance = 0;
        float stretch = CellWidth / _rawCellWidth;
        int column = 0;
        for (int i = 0; i < actualCount; i++)
        {
            var cluster = _clusterMetrics[i];
            advance += cluster.Width * stretch;
            column += cluster.Length;
            if (MathF.Abs(advance - column * CellWidth) > 0.06f)
                return false;
        }

        return column == count;
    }

    private Vector2 TextOriginAt(int column, float rowTop) =>
        new(Snap(GridLeft + column * CellWidth, _scaleX),
            Snap(rowTop + (CellHeight - _fontHeight) / 2, _scaleY));

    private void DrawCell(ID2D1DeviceContext context, ThyraTermCell cell, ReadOnlySpan<byte> text,
        int column, float rowTop, int span, bool allowClearType)
    {
        if (Rune.DecodeFromUtf8(text, out var rune, out int length) != OperationStatus.Done || (rune.Value == ' ' && length == text.Length))
            return;

        var brush = Brush(cell.FgArgb);
        var bounds = CellRectAt(column, rowTop, span);
        if (length == text.Length && rune.Value is >= 0x2500 and <= 0x259F)
        {
            BoxDrawingRenderer.Draw(context, brush, rune.Value, bounds, _scaleX, _scaleY, _fontSize);
            return;
        }

        int style = cell.Flags & TextStyle;
        bool single = length == text.Length;
        bool color = IsEmoji(rune, text);
        var origin = TextOriginAt(column, rowTop);
        CachedLayout? cluster = null;

        // An A8 mask stores scalar coverage. Opaque ClearType draws the outline onto the
        // scene so D2D can compute RGB subpixel coverage against the actual cell background.
        GlyphAtlas? atlas = !allowClearType || color ? GetAtlas() : null;
        var key = new GlyphAtlas.Key(rune.Value, null, style, span);
        if (atlas is not null && single && atlas.DrawCached(context, key, color, origin, brush))
            return;

        char[]? rented = null;
        try
        {
            Span<char> characters = text.Length <= 96 ? stackalloc char[96]
                : (rented = ArrayPool<char>.Shared.Rent(text.Length));
            if (!single)
            {
                int written = Encoding.UTF8.GetChars(text, characters);
                cluster = GetLayout(characters[..written], style);
                key = new GlyphAtlas.Key(rune.Value, cluster.Value.Text, style, span);
                if (atlas is not null && atlas.DrawCached(context, key, color, origin, brush))
                    return;
            }
            else
            {
                int written = rune.EncodeToUtf16(characters);
                cluster = GetLayout(characters[..written], style);
            }

            float offset = span == 2
                ? MathF.Max(0, Snap((bounds.Right - bounds.Left - cluster.Value.Width) / 2, _scaleX))
                : 0;
            var glyphOrigin = origin + new Vector2(offset, 0);
            if (atlas is not null && atlas.Rasterize(context, key, color, cluster.Value.Layout, bounds, origin, glyphOrigin, brush))
                return;

            context.PushAxisAlignedClip(bounds, AntialiasMode.Aliased);
            try
            {
                context.DrawTextLayout(glyphOrigin, cluster.Value.Layout, brush,
                    color ? DrawTextOptions.EnableColorFont : DrawTextOptions.None);
            }
            finally
            {
                context.PopAxisAlignedClip();
            }
        }
        finally
        {
            if (rented is not null)
                ArrayPool<char>.Shared.Return(rented);
        }
    }

    private GlyphAtlas GetAtlas()
    {
        if (_atlas is null)
        {
            _atlas = new GlyphAtlas(_d2dDevice!, _scaleX, _scaleY);
            _atlas.SetRenderingParams(_atlasParams!, _darkTextTheme != true);
        }
        return _atlas;
    }

    // Unicode 17.0 Emoji_Presentation ranges. Symbols with default text presentation
    // stay tintable unless a variation selector explicitly requests emoji.
    private static ReadOnlySpan<int> EmojiPresentation =>
    [
        0x231A, 0x231B, 0x23E9, 0x23EC, 0x23F0, 0x23F0, 0x23F3, 0x23F3, 0x25FD, 0x25FE, 0x2614, 0x2615,
        0x2648, 0x2653, 0x267F, 0x267F, 0x2693, 0x2693, 0x26A1, 0x26A1, 0x26AA, 0x26AB, 0x26BD, 0x26BE,
        0x26C4, 0x26C5, 0x26CE, 0x26CE, 0x26D4, 0x26D4, 0x26EA, 0x26EA, 0x26F2, 0x26F3, 0x26F5, 0x26F5,
        0x26FA, 0x26FA, 0x26FD, 0x26FD, 0x2705, 0x2705, 0x270A, 0x270B, 0x2728, 0x2728, 0x274C, 0x274C,
        0x274E, 0x274E, 0x2753, 0x2755, 0x2757, 0x2757, 0x2795, 0x2797, 0x27B0, 0x27B0, 0x27BF, 0x27BF,
        0x2B1B, 0x2B1C, 0x2B50, 0x2B50, 0x2B55, 0x2B55, 0x1F004, 0x1F004, 0x1F0CF, 0x1F0CF, 0x1F18E, 0x1F18E,
        0x1F191, 0x1F19A, 0x1F1E6, 0x1F1FF, 0x1F201, 0x1F201, 0x1F21A, 0x1F21A, 0x1F22F, 0x1F22F, 0x1F232, 0x1F236,
        0x1F238, 0x1F23A, 0x1F250, 0x1F251, 0x1F300, 0x1F320, 0x1F32D, 0x1F335, 0x1F337, 0x1F37C, 0x1F37E, 0x1F393,
        0x1F3A0, 0x1F3CA, 0x1F3CF, 0x1F3D3, 0x1F3E0, 0x1F3F0, 0x1F3F4, 0x1F3F4, 0x1F3F8, 0x1F43E, 0x1F440, 0x1F440,
        0x1F442, 0x1F4FC, 0x1F4FF, 0x1F53D, 0x1F54B, 0x1F54E, 0x1F550, 0x1F567, 0x1F57A, 0x1F57A, 0x1F595, 0x1F596,
        0x1F5A4, 0x1F5A4, 0x1F5FB, 0x1F64F, 0x1F680, 0x1F6C5, 0x1F6CC, 0x1F6CC, 0x1F6D0, 0x1F6D2, 0x1F6D5, 0x1F6D8,
        0x1F6DC, 0x1F6DF, 0x1F6EB, 0x1F6EC, 0x1F6F4, 0x1F6FC, 0x1F7E0, 0x1F7EB, 0x1F7F0, 0x1F7F0, 0x1F90C, 0x1F93A,
        0x1F93C, 0x1F945, 0x1F947, 0x1F9FF, 0x1FA70, 0x1FA7C, 0x1FA80, 0x1FA8A, 0x1FA8E, 0x1FAC6, 0x1FAC8, 0x1FAC8,
        0x1FACD, 0x1FADC, 0x1FADF, 0x1FAEA, 0x1FAEF, 0x1FAF8,
    ];

    private static bool IsEmoji(Rune rune, ReadOnlySpan<byte> text)
    {
        if (text.Length > rune.Utf8SequenceLength)
        {
            if (text.IndexOf("\uFE0F"u8) >= 0 || text.IndexOf("\u20E3"u8) >= 0)
                return true;
            if (text.IndexOf("\uFE0E"u8) >= 0)
                return false;
        }

        if (rune.Value is < 0x231A or (> 0x2B55 and < 0x1F004) or > 0x1FAF8)
            return false;
        var ranges = EmojiPresentation;
        int low = 0;
        int high = ranges.Length / 2 - 1;
        while (low <= high)
        {
            int middle = (low + high) / 2;
            if (rune.Value < ranges[2 * middle])
                high = middle - 1;
            else if (rune.Value > ranges[2 * middle + 1])
                low = middle + 1;
            else
                return true;
        }
        return false;
    }

    private void DrawDecorations(ID2D1DeviceContext context, ReadOnlySpan<ThyraTermCell> line, float rowTop)
    {
        const ushort patterned = ThyraCellFlags.DottedUnderline | ThyraCellFlags.DashedUnderline;
        const ushort decorationFlags = ThyraCellFlags.Underline | ThyraCellFlags.DoubleUnderline |
            ThyraCellFlags.Undercurl | ThyraCellFlags.Strikethrough | patterned;
        float thickness = MathF.Max(1 / _scaleY, _fontSize / 16);
        for (int column = 0; column < line.Length; column++)
        {
            var cell = line[column];
            if ((cell.Flags & decorationFlags) == 0 || (cell.Flags & (ThyraCellFlags.WideSpacer | ThyraCellFlags.Hidden)) != 0)
                continue;

            int span = (cell.Flags & ThyraCellFlags.Wide) != 0 && column + 1 < line.Length ? 2 : 1;
            var rect = CellRectAt(column, rowTop, span);
            float underline = rect.Bottom - thickness * 1.5f;
            var brush = Brush(cell.UnderlineArgb == 0 ? cell.FgArgb : cell.UnderlineArgb);
            if ((cell.Flags & ThyraCellFlags.Undercurl) != 0)
            {
                var previous = new Vector2(rect.Left, underline);
                for (int i = 1; i <= span * 4; i++)
                {
                    float y = underline + (i % 4 == 1 ? -thickness : i % 4 == 3 ? thickness : 0);
                    var point = new Vector2(rect.Left + (rect.Right - rect.Left) * i / (span * 4), y);
                    context.DrawLine(previous, point, brush, thickness);
                    previous = point;
                }
            }
            else if ((cell.Flags & patterned) != 0)
            {
                bool dotted = (cell.Flags & ThyraCellFlags.DottedUnderline) != 0;
                int marks = span * (dotted ? 3 : 2);
                float step = (rect.Right - rect.Left) / marks;
                float length = step * (dotted ? 0.4f : 0.68f);
                float bottom = Snap(rect.Bottom - thickness, _scaleY);
                float top = bottom - SnapLength(thickness, _scaleY);
                for (int i = 0; i < marks; i++)
                {
                    float left = Snap(rect.Left + step * i, _scaleX);
                    float right = MathF.Min(rect.Right, left + SnapLength(length, _scaleX));
                    if (right > left)
                        context.FillRectangle(new RawRectF(left, top, right, bottom), brush);
                }
            }
            else if ((cell.Flags & (ThyraCellFlags.Underline | ThyraCellFlags.DoubleUnderline)) != 0)
            {
                Line(context, rect, underline, brush, thickness);
                if ((cell.Flags & ThyraCellFlags.DoubleUnderline) != 0)
                    Line(context, rect, underline - 2 * thickness, brush, thickness);
            }

            if ((cell.Flags & ThyraCellFlags.Strikethrough) != 0)
                Line(context, rect, (rect.Top + rect.Bottom) / 2, Brush(cell.FgArgb), thickness);
        }
    }

    private static void Line(ID2D1DeviceContext context, RawRectF rect, float y, ID2D1Brush brush, float thickness) =>
        context.DrawLine(new Vector2(rect.Left, y), new Vector2(rect.Right, y), brush, thickness);

    private void DrawCursor(ID2D1DeviceContext context, int column, int row, int span, byte shape, uint color, float offsetDip)
    {
        float rowTop = Snap(GridTop + row * CellHeight + offsetDip, _scaleY);
        var rect = CellRectAt(column, rowTop, span);
        float dx = 1 / _scaleX;
        float dy = 1 / _scaleY;
        var brush = Brush(color);
        switch (shape)
        {
            case 1:
                rect = new RawRectF(rect.Left, rect.Bottom - 2 * dy, rect.Right, rect.Bottom);
                break;
            case 2:
                rect = new RawRectF(rect.Left, rect.Top, rect.Left + 2 * dx, rect.Bottom);
                break;
            case 3:
                context.FillRectangle(new RawRectF(rect.Left, rect.Top, rect.Right, rect.Top + dy), brush);
                context.FillRectangle(new RawRectF(rect.Left, rect.Bottom - dy, rect.Right, rect.Bottom), brush);
                context.FillRectangle(new RawRectF(rect.Left, rect.Top, rect.Left + dx, rect.Bottom), brush);
                context.FillRectangle(new RawRectF(rect.Right - dx, rect.Top, rect.Right, rect.Bottom), brush);
                return;
            default:
                brush.Opacity = 0.55f;
                break;
        }

        context.FillRectangle(rect, brush);
        brush.Opacity = 1;
    }

    private RawRectF CellRectAt(int column, float rowTop, int span) => new(
        Snap(GridLeft + column * CellWidth, _scaleX),
        rowTop,
        Snap(GridLeft + (column + span) * CellWidth, _scaleX),
        Snap(rowTop + CellHeight, _scaleY));

    private static float SnapLength(float length, float scale) => MathF.Max(1, MathF.Round(length * scale)) / scale;

    private static float Snap(float position, float scale) => MathF.Round(position * scale) / scale;

    private ID2D1SolidColorBrush Brush(uint argb)
    {
        var brush = _brush!;
        brush.Color = Color(argb);
        return brush;
    }

    private static Color4 Color(uint argb, float opacity = 1) => new(
        ((argb >> 16) & 255) / 255f,
        ((argb >> 8) & 255) / 255f,
        (argb & 255) / 255f,
        (argb >> 24) / 255f * opacity);

    private void ReleaseScene()
    {
        if (_context is not null)
            _context.Target = null;
        _sceneBitmap?.Dispose();
        _sceneBitmap = null;
        _sceneValid = false;
        _prevSnappedScrollPx = 0f;
        _prevScrollOffsetPx = 0f;
        _prevScrollbarOpacity = 0f;
        _prevHistory = null;
        _prevScrollCacheVersion = 0;
        _prevTuiSnappedPx = 0f;
        _prevTuiVersion = 0;
    }

    private void ReleaseTarget()
    {
        ReleaseScene();
        _target?.Dispose();
        _target = null;
    }

    public void ReleaseGraphics()
    {
        ReleaseTarget();
        ReleaseCompositionVisual();
        if (_attached)
        {
            try
            {
                AttachSwapChain(0);
            }
            catch (Exception error) when (error is COMException || IsDeviceLoss(error))
            {
                System.Diagnostics.Debug.WriteLine(error);
            }
            _attached = false;
        }

        ClearGlyphs();
        _textParams?.Dispose();
        _textParams = null;
        _atlasParams?.Dispose();
        _atlasParams = null;
        _brush?.Dispose();
        _context?.Dispose();
        _swapChain?.Dispose();
        _d2dDevice?.Dispose();
        _d2dFactory?.Dispose();
        _d3d?.Dispose();
        _brush = null;
        _context = null;
        _swapChain = null;
        _d2dDevice = null;
        _d2dFactory = null;
        _d3d = null;
    }

    private void ClearGlyphs()
    {
        _atlas?.Dispose();
        _atlas = null;
    }

    private void ClearLayouts()
    {
        foreach (var cache in _layouts)
            cache.Clear();
    }

    public void Dispose()
    {
        ReleaseGraphics();
        ClearLayouts();
        foreach (var format in _formats)
            format?.Dispose();
        _noLigatures.Dispose();
        _writeFactory.Dispose();
    }
}
