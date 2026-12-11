using System.Numerics;
using Vortice;
using Vortice.Direct2D1;

namespace Thyra.App.Terminal;

internal static class BoxDrawingRenderer
{
    // Unicode U+2500..U+257F. Two bits each for left, right, up, down.
    // 0 = absent, 1 = light, 2 = heavy, 3 = double.
    private static ReadOnlySpan<byte> Arms =>
    [
        0x05, 0x0A, 0x50, 0xA0, 0x05, 0x0A, 0x50, 0xA0, 0x05, 0x0A, 0x50, 0xA0, 0x44, 0x48, 0x84, 0x88,
        0x41, 0x42, 0x81, 0x82, 0x14, 0x18, 0x24, 0x28, 0x11, 0x12, 0x21, 0x22, 0x54, 0x58, 0x64, 0x94,
        0xA4, 0x68, 0x98, 0xA8, 0x51, 0x52, 0x61, 0x91, 0xA1, 0x62, 0x92, 0xA2, 0x45, 0x46, 0x49, 0x4A,
        0x85, 0x86, 0x89, 0x8A, 0x15, 0x16, 0x19, 0x1A, 0x25, 0x26, 0x29, 0x2A, 0x55, 0x56, 0x59, 0x5A,
        0x65, 0x95, 0xA5, 0x66, 0x69, 0x96, 0x99, 0x6A, 0x9A, 0xA6, 0xA9, 0xAA, 0x05, 0x0A, 0x50, 0xA0,
        0x0F, 0xF0, 0x4C, 0xC4, 0xCC, 0x43, 0xC1, 0xC3, 0x1C, 0x34, 0x3C, 0x13, 0x31, 0x33, 0x5C, 0xF4,
        0xFC, 0x53, 0xF1, 0xF3, 0x4F, 0xC5, 0xCF, 0x1F, 0x35, 0x3F, 0x5F, 0xF5, 0xFF, 0x44, 0x41, 0x11,
        0x14, 0x00, 0x00, 0x00, 0x01, 0x10, 0x04, 0x40, 0x02, 0x20, 0x08, 0x80, 0x09, 0x90, 0x06, 0x60,
    ];

    private static ReadOnlySpan<byte> Quadrants => [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];

    public static void Draw(ID2D1DeviceContext context, ID2D1SolidColorBrush brush, int rune,
        RawRectF cell, float sx, float sy, float fontSize)
    {
        var pixels = new PixelCell(context, brush, cell, sx, sy);
        int weight = Math.Max(1, Math.Min(Math.Min(pixels.Width, pixels.Height) / 4,
            (int)MathF.Round(fontSize * MathF.Min(sx, sy) / 12)));
        if (rune >= 0x2580)
        {
            DrawBlock(pixels, brush, rune);
            return;
        }

        int arms = Arms[rune - 0x2500];
        switch (rune)
        {
            case >= 0x2504 and <= 0x250B:
            case >= 0x254C and <= 0x254F:
                DrawDashed(pixels, (arms & 15) != 0, weight * ((rune & 1) + 1),
                    rune >= 0x254C ? 2 : rune >= 0x2508 ? 4 : 3);
                return;
            case >= 0x256D and <= 0x2570:
                DrawArc(pixels, (arms & 3) != 0, (arms & 0x30) != 0, weight);
                return;
            case >= 0x2571 and <= 0x2573:
                float thickness = weight / MathF.Min(sx, sy);
                if (rune != 0x2572)
                    context.DrawLine(new Vector2(cell.Left, cell.Bottom), new Vector2(cell.Right, cell.Top), brush, thickness);
                if (rune != 0x2571)
                    context.DrawLine(new Vector2(cell.Left, cell.Top), new Vector2(cell.Right, cell.Bottom), brush, thickness);
                return;
        }

        int left = arms & 3, right = arms >> 2 & 3, up = arms >> 4 & 3, down = arms >> 6;
        DrawArm(pixels, left, right, up, down, weight, horizontal: true, near: true);
        DrawArm(pixels, right, left, up, down, weight, horizontal: true, near: false);
        DrawArm(pixels, up, down, left, right, weight, horizontal: false, near: true);
        DrawArm(pixels, down, up, left, right, weight, horizontal: false, near: false);
    }

    private static void DrawArm(PixelCell cell, int style, int opposite, int before, int after, int weight,
        bool horizontal, bool near)
    {
        if (style == 0)
            return;

        int length = horizontal ? cell.Width : cell.Height;
        int breadth = horizontal ? cell.Height : cell.Width;
        int center = (length - weight) / 2;
        int cross = (breadth - weight) / 2;
        int doubleOffset = Math.Min(weight * 2, Math.Min(center, cross));
        if (style != 3 || doubleOffset == 0)
        {
            int thickness = style == 2 ? 2 * weight : weight;
            int end = center + (near ? weight : 0);
            if (before == 3 || after == 3)
                end += (near ? 1 : -1) * doubleOffset;
            cell.Stroke(horizontal, near, end, (breadth - thickness) / 2, thickness);
            return;
        }

        // Route each rail of a double corner to the matching perpendicular rail.
        int junction = center + (near ? weight : 0);
        int shift = (before != 0 && after == 0) == near ? -doubleOffset : doubleOffset;
        if (opposite == 3 || (before == 3 && after == 3))
            shift = 0;
        if (before != 3 && after != 3)
            shift = 0;
        cell.Stroke(horizontal, near, junction + shift, cross - doubleOffset, weight);
        cell.Stroke(horizontal, near, junction - shift, cross + doubleOffset, weight);
    }

    private static void DrawDashed(PixelCell cell, bool horizontal, int weight, int count)
    {
        int length = horizontal ? cell.Width : cell.Height;
        int breadth = horizontal ? cell.Height : cell.Width;
        int cross = (breadth - weight) / 2;
        for (int i = 0; i < count; i++)
        {
            int start = length * i / count;
            int end = Math.Max(start + 1, length * (i + 1) / count - 1);
            cell.Band(horizontal, start, end, cross, weight);
        }
    }

    private static void DrawArc(PixelCell cell, bool left, bool up, int weight)
    {
        int cx = (cell.Width - weight) / 2;
        int cy = (cell.Height - weight) / 2;
        int radius = Math.Max(1, Math.Min(cx, cy) / 2);
        cell.Stroke(true, left, cx + (left ? -radius + weight : radius), cy, weight);
        cell.Stroke(false, up, cy + (up ? -radius + weight : radius), cx, weight);
        for (int i = 0; i <= radius; i++)
        {
            int y = radius - (int)MathF.Round(MathF.Sqrt(radius * radius - i * i));
            int x = cx + (left ? i - radius : radius - i);
            int top = cy + (up ? -y : y);
            cell.Rect(x, top, x + weight, top + weight);
            if (i > 0)
            {
                int previousY = radius - (int)MathF.Round(MathF.Sqrt(radius * radius - (i - 1) * (i - 1)));
                int previousTop = cy + (up ? -previousY : previousY);
                cell.Rect(x, Math.Min(top, previousTop), x + weight, Math.Max(top, previousTop) + weight);
            }
        }
    }

    private static void DrawBlock(PixelCell cell, ID2D1SolidColorBrush brush, int rune)
    {
        int w = cell.Width, h = cell.Height;
        if (rune is >= 0x2591 and <= 0x2593)
        {
            brush.Opacity = (rune - 0x2590) / 4f;
            cell.Rect(0, 0, w, h);
            brush.Opacity = 1;
            return;
        }

        switch (rune)
        {
            case 0x2580: cell.Rect(0, 0, w, Fraction(h, 4)); return;
            case >= 0x2581 and <= 0x2588: cell.Rect(0, h - Fraction(h, rune - 0x2580), w, h); return;
            case >= 0x2589 and <= 0x258F: cell.Rect(0, 0, Fraction(w, 0x2590 - rune), h); return;
            case 0x2590: cell.Rect(Fraction(w, 4), 0, w, h); return;
            case 0x2594: cell.Rect(0, 0, w, Fraction(h, 1)); return;
            case 0x2595: cell.Rect(w - Fraction(w, 1), 0, w, h); return;
        }

        int mask = Quadrants[rune - 0x2596];
        int x = Fraction(w, 4), y = Fraction(h, 4);
        if ((mask & 1) != 0) cell.Rect(0, 0, x, y);
        if ((mask & 2) != 0) cell.Rect(x, 0, w, y);
        if ((mask & 4) != 0) cell.Rect(0, y, x, h);
        if ((mask & 8) != 0) cell.Rect(x, y, w, h);
    }

    private static int Fraction(int length, int eighths) => (length * eighths + 4) / 8;

    private readonly struct PixelCell(ID2D1DeviceContext context, ID2D1Brush brush, RawRectF bounds, float sx, float sy)
    {
        public int Width => (int)MathF.Round((bounds.Right - bounds.Left) * sx);
        public int Height => (int)MathF.Round((bounds.Bottom - bounds.Top) * sy);

        public void Rect(int left, int top, int right, int bottom)
        {
            left = Math.Max(0, left);
            top = Math.Max(0, top);
            right = Math.Min(Width, right);
            bottom = Math.Min(Height, bottom);
            if (right > left && bottom > top)
                context.FillRectangle(new RawRectF(bounds.Left + left / sx, bounds.Top + top / sy,
                    bounds.Left + right / sx, bounds.Top + bottom / sy), brush);
        }

        public void Band(bool horizontal, int start, int end, int cross, int width)
        {
            if (horizontal)
                Rect(start, cross, end, cross + width);
            else
                Rect(cross, start, cross + width, end);
        }

        public void Stroke(bool horizontal, bool near, int end, int cross, int width) =>
            Band(horizontal, near ? 0 : end, near ? end : horizontal ? Width : Height, cross, width);
    }
}
