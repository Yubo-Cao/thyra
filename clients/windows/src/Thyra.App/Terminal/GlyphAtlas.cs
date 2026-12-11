using System.Numerics;
using Vortice;
using Vortice.DCommon;
using Vortice.Direct2D1;
using Vortice.DirectWrite;
using Vortice.DXGI;
using Vortice.Mathematics;

namespace Thyra.App.Terminal;

internal sealed class GlyphAtlas : IDisposable
{
    private readonly ID2D1DeviceContext _rasterizer;
    private readonly ID2D1SolidColorBrush _maskBrush;
    private readonly ID2D1SolidColorBrush _colorBrush;
    private readonly Page _mask = new(1024, Format.A8_UNorm);
    private readonly Page _color = new(512, Format.B8G8R8A8_UNorm);
    private readonly float _scaleX;
    private readonly float _scaleY;

    internal readonly record struct Key(int Rune, string? Cluster, int Style, int Span);
    internal readonly record struct Slot(RawRectF Source, Vector2 Offset);

    private sealed class Page(int size, Format format) : IDisposable
    {
        private readonly Dictionary<Key, Slot> _slots = new();
        private int _x;
        private int _y;
        private int _shelfHeight;

        public ID2D1Bitmap1? Bitmap { get; private set; }
        public int Kilobytes => Bitmap is null ? 0 : 1024;

        public bool TryGet(Key key, out Slot slot) => _slots.TryGetValue(key, out slot);

        public bool TryPlace(Key key, int width, int height, Vector2 offset, float sx, float sy,
            ID2D1DeviceContext rasterizer, out Slot slot)
        {
            slot = default;
            // Each slot has a one-pixel gutter for texture filtering at its edges.
            if (width + 2 > size || height + 2 > size)
                return false;

            if (_x + width + 2 > size)
            {
                _x = 0;
                _y += _shelfHeight;
                _shelfHeight = 0;
            }

            if (_y + height + 2 > size)
            {
                _slots.Clear();
                _x = _y = _shelfHeight = 0;
            }

            Bitmap ??= rasterizer.CreateBitmap(new SizeI(size, size), 0, 0,
                new BitmapProperties1(new PixelFormat(format, Vortice.DCommon.AlphaMode.Premultiplied),
                    96 * sx, 96 * sy, BitmapOptions.Target));
            var source = new RawRectF((_x + 1) / sx, (_y + 1) / sy, (_x + 1 + width) / sx, (_y + 1 + height) / sy);
            slot = new Slot(source, offset);
            _slots.Add(key, slot);
            _x += width + 2;
            _shelfHeight = Math.Max(_shelfHeight, height + 2);
            return true;
        }

        public void Dispose() => Bitmap?.Dispose();
    }

    public GlyphAtlas(ID2D1Device device, float scaleX, float scaleY)
    {
        (_scaleX, _scaleY) = (scaleX, scaleY);
        _rasterizer = device.CreateDeviceContext(DeviceContextOptions.None);
        try
        {
            _rasterizer.SetDpi(96 * scaleX, 96 * scaleY);
            _rasterizer.TextAntialiasMode = Vortice.Direct2D1.TextAntialiasMode.Grayscale;
            _maskBrush = _rasterizer.CreateSolidColorBrush(new Color4(1, 1, 1, 1));
            _colorBrush = _rasterizer.CreateSolidColorBrush(new Color4(1, 1, 1, 1));
        }
        catch
        {
            _maskBrush?.Dispose();
            _colorBrush?.Dispose();
            _rasterizer.Dispose();
            throw;
        }
    }

    public int Kilobytes => _mask.Kilobytes + _color.Kilobytes;

    public void SetRenderingParams(IDWriteRenderingParams parameters, bool darkForeground)
    {
        _rasterizer.TextRenderingParams = parameters;
        // DirectWrite chooses light-on-dark vs dark-on-light gamma from brush RGB luminance,
        // while alpha = 1 writes full coverage into the A8 opacity mask.
        _maskBrush.Color = darkForeground ? new Color4(0, 0, 0, 1) : new Color4(1, 1, 1, 1);
    }

    public bool DrawCached(ID2D1DeviceContext context, Key key, bool color, Vector2 origin, ID2D1Brush brush)
    {
        var page = color ? _color : _mask;
        if (!page.TryGet(key, out var slot))
            return false;
        Draw(context, page.Bitmap!, slot, color, origin, brush);
        return true;
    }

    public bool Rasterize(ID2D1DeviceContext context, Key key, bool color, IDWriteTextLayout layout,
        RawRectF cell, Vector2 origin, Vector2 glyphOrigin, ID2D1Brush brush)
    {
        var page = color ? _color : _mask;
        var offset = new Vector2(cell.Left, cell.Top) - origin;
        int width = (int)MathF.Round((cell.Right - cell.Left) * _scaleX);
        int height = (int)MathF.Round((cell.Bottom - cell.Top) * _scaleY);
        if (!page.TryPlace(key, width, height, offset, _scaleX, _scaleY, _rasterizer, out var slot))
            return false;

        // Finish queued draws before targeting the page on the rasterizer, including when
        // an epoch reset reuses pixels that those draws read.
        context.Flush(out _, out _);
        _rasterizer.Target = page.Bitmap;
        _rasterizer.BeginDraw();
        _rasterizer.PushAxisAlignedClip(slot.Source, AntialiasMode.Aliased);
        try
        {
            _rasterizer.Clear(new Color4(0, 0, 0, 0));
            _rasterizer.DrawTextLayout(new Vector2(slot.Source.Left, slot.Source.Top) - offset + (glyphOrigin - origin),
                layout, color ? _colorBrush : _maskBrush, color ? DrawTextOptions.EnableColorFont : DrawTextOptions.None);
        }
        finally
        {
            _rasterizer.PopAxisAlignedClip();
            var result = _rasterizer.EndDraw();
            _rasterizer.Target = null;
            result.CheckError();
        }

        Draw(context, page.Bitmap!, slot, color, origin, brush);
        return true;
    }

    private static void Draw(ID2D1DeviceContext context, ID2D1Bitmap1 bitmap, Slot slot, bool color,
        Vector2 origin, ID2D1Brush brush)
    {
        var source = slot.Source;
        var start = origin + slot.Offset;
        var destination = new RawRectF(start.X, start.Y,
            start.X + source.Right - source.Left, start.Y + source.Bottom - source.Top);
        if (color)
        {
            context.DrawBitmap(bitmap, destination, 1, InterpolationMode.NearestNeighbor, source, null);
            return;
        }

        // Atlas rects are physical-pixel aligned. Aliased mode is required for FillOpacityMask.
        var mode = context.AntialiasMode;
        context.AntialiasMode = AntialiasMode.Aliased;
        context.FillOpacityMask(bitmap, brush, destination, source);
        context.AntialiasMode = mode;
    }

    public void Dispose()
    {
        _mask.Dispose();
        _color.Dispose();
        _maskBrush.Dispose();
        _colorBrush.Dispose();
        _rasterizer.Dispose();
    }
}
