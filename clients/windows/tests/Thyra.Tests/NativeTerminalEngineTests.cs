using System.Text;
using Thyra.App.Terminal;
using Thyra.Core.Themes;

namespace Thyra.Tests;

public sealed class NativeTerminalFactAttribute : FactAttribute
{
    public NativeTerminalFactAttribute()
    {
        if (!OperatingSystem.IsWindows() ||
            !File.Exists(Path.Combine(AppContext.BaseDirectory, "thyra_alacritty.dll")))
            Skip = "The Windows Alacritty DLL is required for this test.";
    }
}

public sealed class NativeTerminalEngineTests
{
    private static readonly TerminalThemePalette Palette = TerminalThemePresets.Resolve(null, isSystemDark: true);

    [NativeTerminalFact]
    public void AttachmentResetClearsMouseStateAndBridgeMetadataWinsOverAnsi()
    {
        using var engine = new AlacrittyTerminalEngine(8, 2);
        Assert.Null(engine.Error);
        engine.FeedFrame("\x1b"u8, true, false, static () => { });
        engine.FeedFrame("cA"u8, true, false, static () => { });
        Assert.True(engine.CaptureSnapshot(out var meta, out _, out var text));
        Assert.Equal((2, 1), ((int)meta.MouseMode, (int)meta.SgrMouse));
        Assert.Equal("A", Encoding.UTF8.GetString(text));

        engine.FeedFrame("B"u8, null, true, static () => { });
        Assert.True(engine.CaptureSnapshot(out meta, out _, out text));
        Assert.Equal((0, 0), ((int)meta.MouseMode, (int)meta.SgrMouse));
        Assert.Equal("B", Encoding.UTF8.GetString(text));

        engine.FeedFrame("\x1b[?1002h\x1b[?1006h"u8, null, false, static () => { });
        Assert.True(engine.CaptureSnapshot(out meta, out _, out _));
        Assert.Equal((2, 1), ((int)meta.MouseMode, (int)meta.SgrMouse));
        engine.FeedFrame([], false, false, static () => { });
        Assert.True(engine.CaptureSnapshot(out meta, out _, out _));
        Assert.Equal((0, 0), ((int)meta.MouseMode, (int)meta.SgrMouse));
    }

    [NativeTerminalFact]
    public void CapturesConsistentCellsHashesAndColorsAcrossUpdates()
    {
        using var engine = new AlacrittyTerminalEngine(8, 2);
        Assert.Null(engine.Error);
        engine.SetPalette(Palette);
        Assert.True(engine.CaptureFrame(out var before, out _, out _, out var first, out var initial));
        ulong[] oldHashes = first.ToArray();
        Assert.Equal(new TerminalFrameColors(Palette.BackgroundArgb, Palette.CursorArgb), initial);

        engine.FeedFrame("\x1b]11;#123456\x07\x1b]12;#fedcba\x07X"u8, null, false, static () => { });
        Assert.True(engine.CaptureFrame(out var changed, out var cells, out var text, out var hashes, out var colors));
        Assert.NotEqual(before.Generation, changed.Generation);
        Assert.Equal("X", Encoding.UTF8.GetString(text));
        Assert.Equal(0xff123456u, cells[0].BgArgb);
        Assert.NotEqual(oldHashes[0], hashes[0]);
        Assert.Equal(new TerminalFrameColors(0xff123456u, 0xfffedcbau), colors);

        engine.Resize(8, 3);
        engine.Reset();
        Assert.True(engine.CaptureFrame(out var reset, out _, out text, out hashes, out colors));
        Assert.Equal(3u, reset.Rows);
        Assert.Equal(3, hashes.Length);
        Assert.True(text.IsEmpty);
        Assert.Equal(initial, colors);
    }
}
