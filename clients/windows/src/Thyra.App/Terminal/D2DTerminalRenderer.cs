using System.Numerics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.UI.Composition;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using SharpGen.Runtime;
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

internal sealed class D2DTerminalRenderer : IDisposable
{
    public const float PaddingX = 10;
    public const float PaddingY = 8;

    private const Format BufferFormat = Format.B8G8R8A8_UNorm;
    private const int LayoutCacheCapacity = 1024;
    private const int GlyphCacheCapacity = 512;
    private const int GlyphCachePixelBudget = 4 * 1024 * 1024;
    private const int DeviceRemoved = unchecked((int)0x887A0005);
    private const int DeviceReset = unchecked((int)0x887A0007);
    private const int RecreateTarget = unchecked((int)0x8899000C);
    private const ushort TextStyle = ThyraCellFlags.Bold | ThyraCellFlags.Italic;

    private static readonly Guid PanelNativeId = new("63aad0b8-7c24-40ff-85a8-640d944cc325");
    private static readonly Guid CompositorSwapChainId = new("fc084699-67d8-40e1-ade7-08901d84ffda");

    private readonly SwapChainPanel _panel;
    private readonly Border _compositionHost;
    private readonly IDWriteFactory _writeFactory;
    private readonly IDWriteTextFormat?[] _formats = new IDWriteTextFormat?[4];
    private readonly Dictionary<(string Text, int Style), CachedLayout> _layouts = new();
    private readonly Queue<(string Text, int Style)> _layoutOrder = new();
    private readonly Dictionary<GlyphKey, CachedGlyph> _glyphs = new();
    private readonly Queue<GlyphKey> _glyphOrder = new();
    private readonly StringBuilder _asciiText = new();
    private readonly ClusterMetrics[] _clusterMetrics = new ClusterMetrics[128];

    private ID3D11Device? _d3d;
    private ID2D1Factory1? _d2dFactory;
    private ID2D1Device? _d2dDevice;
    private ID2D1DeviceContext? _context;
    private IDXGISwapChain2? _swapChain;
    private ID2D1Bitmap1? _target;
    private ID2D1SolidColorBrush? _brush;
    private ID2D1DeviceContext? _glyphContext;
    private ID2D1SolidColorBrush? _glyphBrush;
    private int _glyphPixels;
    private SpriteVisual? _compositionVisual;
    private CompositionSurfaceBrush? _compositionBrush;
    private string? _fontFamily;
    private float _fontSize;
    private float _fontHeight;
    private uint _width;
    private uint _height;
    private float _scaleX;
    private float _scaleY;
    private bool _attached;
    private bool _warp;

    private readonly record struct CachedLayout(IDWriteTextLayout Layout, bool FitsGrid);
    private readonly record struct GlyphKey(string Text, int Style, uint Color);
    private readonly record struct CachedGlyph(ID2D1Bitmap1 Bitmap, Vector2 Padding, Vector2 Size, int Pixels);

    public D2DTerminalRenderer(SwapChainPanel panel, Border compositionHost)
    {
        _panel = panel;
        _compositionHost = compositionHost;
        _writeFactory = DWrite.DWriteCreateFactory<IDWriteFactory>();
    }

    public float CellWidth { get; private set; }
    public float CellHeight { get; private set; }
    public bool IsReady => _target is not null;
    public bool IsHardware => IsReady && !_warp;

    public void SetFont(string family, float size, float lineHeight)
    {
        if (_fontFamily != family || _fontSize != size)
        {
            ClearLayouts();
            ClearGlyphs();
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
            CellWidth = MathF.Max(1, metrics.WidthIncludingTrailingWhitespace / 10);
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

        CellHeight = MathF.Max(1, MathF.Ceiling(_fontHeight * lineHeight));
    }

    public void Resize(double dipWidth, double dipHeight, float scaleX, float scaleY, bool translucent)
    {
        if (dipWidth <= 0 || dipHeight <= 0)
            return;

        scaleX = MathF.Max(0.5f, scaleX);
        scaleY = MathF.Max(0.5f, scaleY);
        uint width = Math.Max(1u, (uint)Math.Round(dipWidth * scaleX));
        uint height = Math.Max(1u, (uint)Math.Round(dipHeight * scaleY));
        if (_target is not null && _width == width && _height == height && _scaleX == scaleX && _scaleY == scaleY)
        {
            UpdatePresentation(translucent);
            return;
        }

        if (_scaleX != scaleX || _scaleY != scaleY)
            ClearGlyphs();

        if (_swapChain is null)
            CreateGraphics(width, height);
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
        _context.TextAntialiasMode = Vortice.Direct2D1.TextAntialiasMode.Grayscale;
        (_width, _height, _scaleX, _scaleY) = (width, height, scaleX, scaleY);
        UpdatePresentation(translucent, resized: true);
    }

    private void CreateGraphics(uint width, uint height)
    {
        var result = D3D11.D3D11CreateDevice(null, DriverType.Hardware, DeviceCreationFlags.BgraSupport, null, out _d3d);
        _warp = result.Failure;
        if (_warp)
        {
            _d3d?.Dispose();
            D3D11.D3D11CreateDevice(null, DriverType.Warp, DeviceCreationFlags.BgraSupport, null, out _d3d).CheckError();
        }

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
                var surface = GetCompositionSurface(compositor, chain.NativePointer);
                _compositionBrush = compositor.CreateSurfaceBrush(surface);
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
        if (_compositionVisual is not null)
        {
            ElementCompositionPreview.SetElementChildVisual(_compositionHost, null);
            _compositionVisual.Dispose();
            _compositionVisual = null;
        }
        _compositionBrush?.Dispose();
        _compositionBrush = null;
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
        error.HResult is DeviceRemoved or DeviceReset or RecreateTarget ||
        error is SharpGenException dx && dx.ResultCode.Code is DeviceRemoved or DeviceReset or RecreateTarget;

    public void Draw(
        ThyraTermMeta meta, ReadOnlySpan<ThyraTermCell> cells, ReadOnlySpan<byte> utf8,
        TerminalThemePalette theme, float opacity, TerminalSelection? selection, bool focused, bool cursorOn)
    {
        if (_context is not { } context || _target is null)
            return;

        int cols = (int)meta.Cols;
        int rows = (int)meta.Rows;
        context.BeginDraw();
        try
        {
            // Clear accepts straight alpha and writes premultiplied pixels to this target.
            context.Clear(Color(theme.BackgroundArgb, opacity));
            DrawBackgrounds(context, cells, cols, rows, theme.SelectionArgb, selection);
            DrawText(context, cells, utf8, cols, rows);
            DrawDecorations(context, cells, cols, rows);
            if (meta.CursorVisible != 0 && meta.CursorShape != 4 && cursorOn &&
                meta.CursorRow < meta.Rows && meta.CursorCol < meta.Cols)
            {
                int column = (int)meta.CursorCol;
                int row = (int)meta.CursorRow;
                int index = row * cols + column;
                if (column > 0 && (cells[index].Flags & ThyraCellFlags.WideSpacer) != 0 &&
                    (cells[index - 1].Flags & ThyraCellFlags.Wide) != 0)
                    index = row * cols + --column;

                int span = (cells[index].Flags & ThyraCellFlags.Wide) != 0 && column + 1 < cols ? 2 : 1;
                DrawCursor(context, column, row, span, focused ? meta.CursorShape : (byte)3, theme.CursorArgb);
            }
        }
        finally
        {
            context.EndDraw().CheckError();
        }

        _swapChain!.Present(0, PresentFlags.None).CheckError();
    }

    private void DrawBackgrounds(ID2D1DeviceContext context, ReadOnlySpan<ThyraTermCell> cells,
        int cols, int rows, uint selectionColor, TerminalSelection? selection)
    {
        for (int row = 0; row < rows; row++)
        {
            int column = 0;
            while (column < cols)
            {
                int start = column;
                int index = row * cols + column;
                uint? color = Background(cells[index], index, selectionColor, selection);
                while (++column < cols)
                {
                    index++;
                    if (Background(cells[index], index, selectionColor, selection) != color)
                        break;
                }

                if (color.HasValue)
                    context.FillRectangle(CellRect(start, row, column - start), Brush(color.Value));
            }
        }
    }

    private static uint? Background(ThyraTermCell cell, int index, uint selectionColor, TerminalSelection? selection)
    {
        if (selection?.Contains(index) == true)
            return selectionColor;
        return (cell.Flags & ThyraCellFlags.HasBg) != 0 ? cell.BgArgb : null;
    }

    private void DrawText(ID2D1DeviceContext context, ReadOnlySpan<ThyraTermCell> cells,
        ReadOnlySpan<byte> utf8, int cols, int rows)
    {
        for (int row = 0; row < rows; row++)
        {
            var line = cells.Slice(row * cols, cols);
            for (int column = 0; column < cols;)
            {
                var cell = line[column];
                if (!HasText(cell))
                {
                    column++;
                    continue;
                }

                var text = Utf8(cell, utf8);
                if (text.Length == 1 && text[0] == (byte)' ')
                {
                    column++;
                    continue;
                }

                uint color = cell.FgArgb;
                int style = cell.Flags & TextStyle;
                int start = column++;
                if (IsAscii(cell, text))
                {
                    _asciiText.Clear();
                    _asciiText.Append((char)text[0]);
                    int end = column;
                    while (column < cols && _asciiText.Length < _clusterMetrics.Length)
                    {
                        var next = line[column];
                        if (next.FgArgb != color || (next.Flags & TextStyle) != style)
                            break;

                        // The engine encodes a plain space with zero bytes. Include interior spaces
                        // in runs so prose can use one DirectWrite layout instead of one per word.
                        if (next.Utf8Len == 0 &&
                            (next.Flags & (ThyraCellFlags.Wide | ThyraCellFlags.WideSpacer | ThyraCellFlags.Hidden)) == 0)
                        {
                            _asciiText.Append(' ');
                            column++;
                            continue;
                        }
                        if (!HasText(next))
                            break;
                        var nextText = Utf8(next, utf8);
                        if (!IsAscii(next, nextText))
                            break;
                        _asciiText.Append((char)nextText[0]);
                        end = ++column;
                    }

                    column = end;
                    _asciiText.Length = end - start;
                    string run = _asciiText.ToString();
                    var layout = GetLayout(run, style, column - start > 1);
                    if (layout.FitsGrid)
                        DrawLayout(context, layout.Layout, start, row, color);
                    else
                    {
                        for (int i = 0; i < run.Length; i++)
                        {
                            if (run[i] != ' ')
                                DrawLayout(context, GetLayout(run[i].ToString(), style, false).Layout, start + i, row, color);
                        }
                    }
                }
                else
                {
                    DrawUnicode(context, new GlyphKey(Encoding.UTF8.GetString(text), style, color), start, row);
                }
            }
        }
    }

    internal static ReadOnlySpan<byte> Utf8(ThyraTermCell cell, ReadOnlySpan<byte> utf8) =>
        utf8.Slice((int)cell.Utf8Offset, cell.Utf8Len);

    private static bool HasText(ThyraTermCell cell) => cell.Utf8Len != 0 &&
        (cell.Flags & (ThyraCellFlags.Hidden | ThyraCellFlags.WideSpacer)) == 0;

    private static bool IsAscii(ThyraTermCell cell, ReadOnlySpan<byte> text) =>
        text.Length == 1 && text[0] is >= 32 and <= 126 && (cell.Flags & ThyraCellFlags.Wide) == 0;

    private CachedLayout GetLayout(string text, int style, bool checkGrid)
    {
        var key = (text, style);
        if (_layouts.TryGetValue(key, out var cached))
            return cached;

        var layout = _writeFactory.CreateTextLayout(text, _formats[style]!, 16384, 4096);
        bool fits = !checkGrid || FitsAsciiGrid(layout, text.Length);
        if (_layouts.Count == LayoutCacheCapacity && _layouts.Remove(_layoutOrder.Dequeue(), out var oldest))
            oldest.Layout.Dispose();
        cached = new CachedLayout(layout, fits);
        _layouts.Add(key, cached);
        _layoutOrder.Enqueue(key);
        return cached;
    }

    private bool FitsAsciiGrid(IDWriteTextLayout layout, int count)
    {
        var result = layout.GetClusterMetrics(_clusterMetrics, out uint actualCount);
        if (result.Failure || actualCount != count)
            return false;

        float advance = 0;
        for (int i = 0; i < count; i++)
        {
            var cluster = _clusterMetrics[i];
            advance += cluster.Width;
            if (cluster.Length != 1 || MathF.Abs(advance - (i + 1) * CellWidth) > 0.01f)
                return false;
        }

        return true;
    }

    private void DrawLayout(ID2D1DeviceContext context, IDWriteTextLayout layout, int column, int row, uint color)
    {
        context.DrawTextLayout(TextOrigin(column, row), layout, Brush(color));
    }

    private Vector2 TextOrigin(int column, int row) =>
        new(PaddingX + column * CellWidth, PaddingY + row * CellHeight + (CellHeight - _fontHeight) / 2);

    private void DrawUnicode(ID2D1DeviceContext context, GlyphKey key, int column, int row)
    {
        var origin = TextOrigin(column, row);
        if (!_glyphs.TryGetValue(key, out var glyph))
        {
            var layout = GetLayout(key.Text, key.Style, false).Layout;
            if (key.Text.Length > 64 || RasterizeGlyph(layout, key.Color) is not { } rendered)
            {
                context.DrawTextLayout(origin, layout, Brush(key.Color), DrawTextOptions.EnableColorFont);
                return;
            }

            glyph = rendered;
            _glyphs.Add(key, glyph);
            _glyphOrder.Enqueue(key);
            _glyphPixels += glyph.Pixels;
        }

        float x = Snap(origin.X, _scaleX) - glyph.Padding.X;
        float y = Snap(origin.Y, _scaleY) - glyph.Padding.Y;
        var destination = new RawRectF(x, y, x + glyph.Size.X, y + glyph.Size.Y);
        context.DrawBitmap(glyph.Bitmap, destination, 1, InterpolationMode.NearestNeighbor, null, null);
    }

    private CachedGlyph? RasterizeGlyph(IDWriteTextLayout layout, uint color)
    {
        var metrics = layout.Metrics;
        // Leave room for fallback glyph overhangs around the cell origin.
        int padX = (int)MathF.Ceiling(_fontSize * _scaleX);
        int padY = (int)MathF.Ceiling(_fontSize * _scaleY);
        int width = 2 * padX + (int)MathF.Ceiling(metrics.WidthIncludingTrailingWhitespace * _scaleX);
        int height = 2 * padY + (int)MathF.Ceiling(Math.Max(_fontHeight, metrics.Height) * _scaleY);
        long pixels = (long)width * height;
        if (pixels > GlyphCachePixelBudget || width > 4096 || height > 4096)
            return null;

        while (_glyphs.Count == GlyphCacheCapacity || _glyphPixels + pixels > GlyphCachePixelBudget)
        {
            if (_glyphs.Remove(_glyphOrder.Dequeue(), out var previous))
            {
                previous.Bitmap.Dispose();
                _glyphPixels -= previous.Pixels;
            }
        }

        // Drawing a color-font layout repeatedly is expensive. Reuse the raster at the
        // current physical DPI, with a separate context so the frame target stays bound.
        var context = _glyphContext ??= _d2dDevice!.CreateDeviceContext(DeviceContextOptions.None);
        var brush = _glyphBrush ??= context.CreateSolidColorBrush(new Color4(0, 0, 0, 1));
        float dpiX = 96 * _scaleX;
        float dpiY = 96 * _scaleY;
        var format = new PixelFormat(BufferFormat, Vortice.DCommon.AlphaMode.Premultiplied);
        var bitmap = context.CreateBitmap(new SizeI(width, height), 0, 0,
            new BitmapProperties1(format, dpiX, dpiY, BitmapOptions.Target));
        var padding = new Vector2(padX / _scaleX, padY / _scaleY);
        try
        {
            context.Target = bitmap;
            try
            {
                context.SetDpi(dpiX, dpiY);
                context.TextAntialiasMode = Vortice.Direct2D1.TextAntialiasMode.Grayscale;
                context.BeginDraw();
                try
                {
                    context.Clear(new Color4(0, 0, 0, 0));
                    brush.Color = Color(color);
                    context.DrawTextLayout(padding, layout, brush, DrawTextOptions.EnableColorFont);
                }
                finally
                {
                    context.EndDraw().CheckError();
                }
            }
            finally
            {
                context.Target = null!;
            }
        }
        catch
        {
            bitmap.Dispose();
            throw;
        }

        return new CachedGlyph(bitmap, padding, new Vector2(width / _scaleX, height / _scaleY), (int)pixels);
    }

    private void DrawDecorations(ID2D1DeviceContext context, ReadOnlySpan<ThyraTermCell> cells, int cols, int rows)
    {
        const ushort decorationFlags = ThyraCellFlags.Underline | ThyraCellFlags.DoubleUnderline |
            ThyraCellFlags.Undercurl | ThyraCellFlags.Strikethrough;
        float thickness = MathF.Max(1 / _scaleY, _fontSize / 16);
        for (int row = 0; row < rows; row++)
        {
            for (int column = 0; column < cols; column++)
            {
                var cell = cells[row * cols + column];
                if ((cell.Flags & decorationFlags) == 0 || (cell.Flags & (ThyraCellFlags.WideSpacer | ThyraCellFlags.Hidden)) != 0)
                    continue;

                int span = (cell.Flags & ThyraCellFlags.Wide) != 0 && column + 1 < cols ? 2 : 1;
                var rect = CellRect(column, row, span);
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
    }

    private static void Line(ID2D1DeviceContext context, RawRectF rect, float y, ID2D1Brush brush, float thickness) =>
        context.DrawLine(new Vector2(rect.Left, y), new Vector2(rect.Right, y), brush, thickness);

    private void DrawCursor(ID2D1DeviceContext context, int column, int row, int span, byte shape, uint color)
    {
        var rect = CellRect(column, row, span);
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

    private RawRectF CellRect(int column, int row, int span) => new(
        Snap(PaddingX + column * CellWidth, _scaleX),
        Snap(PaddingY + row * CellHeight, _scaleY),
        Snap(PaddingX + (column + span) * CellWidth, _scaleX),
        Snap(PaddingY + (row + 1) * CellHeight, _scaleY));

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

    private void ReleaseTarget()
    {
        if (_context is not null && _target is not null)
            _context.Target = null!;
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
        _glyphBrush?.Dispose();
        _glyphContext?.Dispose();
        _brush?.Dispose();
        _context?.Dispose();
        _swapChain?.Dispose();
        _d2dDevice?.Dispose();
        _d2dFactory?.Dispose();
        _d3d?.Dispose();
        _glyphBrush = null;
        _glyphContext = null;
        _brush = null;
        _context = null;
        _swapChain = null;
        _d2dDevice = null;
        _d2dFactory = null;
        _d3d = null;
    }

    private void ClearGlyphs()
    {
        foreach (var glyph in _glyphs.Values)
            glyph.Bitmap.Dispose();
        _glyphs.Clear();
        _glyphOrder.Clear();
        _glyphPixels = 0;
    }

    private void ClearLayouts()
    {
        foreach (var cached in _layouts.Values)
            cached.Layout.Dispose();
        _layouts.Clear();
        _layoutOrder.Clear();
    }

    public void Dispose()
    {
        ReleaseGraphics();
        ClearLayouts();
        foreach (var format in _formats)
            format?.Dispose();
        _writeFactory.Dispose();
    }
}
