using System.Text;
using System.Text.Json;
using Thyra.Core.Protocol;

namespace Thyra.Tests;

public sealed class TerminalFrameAssemblerTests
{
    private const string Head = "\x1b[0m\x1b[H\x1b[2J\x1b[?7l";
    private readonly TerminalFrameAssembler _assembler = new();

    [Fact]
    public void PlainFrameDecodesTheOriginalBytes()
    {
        var (bytes, resync) = Assemble("t", """{"bytes":"ABv//w=="}""");

        Assert.False(resync);
        Assert.Equal(new byte[] { 0, 27, 255, 255 }, bytes);
    }

    [Fact]
    public void KeyframeAndIncrementalRowsMatchTheSharedAnsiFormat()
    {
        var (keyframe, keyframeResync) = Assemble("t",
            """{"frame_seq":1,"rows":["first","二","third"],"tail":"\u001b[?7h"}""");
        var (delta, deltaResync) = Assemble("t",
            """{"frame_seq":2,"base_seq":1,"changed":[[2,""],[1,"updated"],[0,"first"]],"tail":"\u001b[?7h\u001b[?25h"}""");
        var (next, nextResync) = Assemble("t",
            """{"frame_seq":3,"base_seq":2,"changed":[[2,"last"]]}""");
        var (unchanged, unchangedResync) = Assemble("t",
            """{"frame_seq":4,"base_seq":3,"changed":[]}""");

        Assert.False(keyframeResync || deltaResync || nextResync || unchangedResync);
        Assert.Equal(Head + "first\x1b[2;1H二\x1b[3;1Hthird\x1b[?7h", Encoding.UTF8.GetString(keyframe!));
        Assert.Equal("\x1b[0m\x1b[?7l\x1b[2;1H\x1b[0m\x1b[2Kupdated\x1b[3;1H\x1b[0m\x1b[2K\x1b[?7h\x1b[?25h",
            Encoding.UTF8.GetString(delta!));
        Assert.Equal("\x1b[0m\x1b[?7l\x1b[3;1H\x1b[0m\x1b[2Klast\x1b[?7h\x1b[?25h", Encoding.UTF8.GetString(next!));
        Assert.Empty(unchanged!);
    }

    [Fact]
    public void GapDropsTheBaseAndAcceptsTheNextKeyframe()
    {
        Assemble("t", """{"frame_seq":1,"rows":["old"],"tail":"\u001b[?7h"}""");

        Assert.Equal((null, true), Assemble("t", """{"frame_seq":3,"base_seq":2,"changed":[[0,"x"]]}"""));
        Assert.Equal((null, true), Assemble("t", """{"frame_seq":4,"base_seq":1,"changed":[]}"""));
        var (newFrame, needsResync) = Assemble("t", """{"frame_seq":5,"rows":["new"],"tail":"\u001b[?7h"}""");

        Assert.False(needsResync);
        Assert.Equal(Head + "new\x1b[?7h", Encoding.UTF8.GetString(newFrame!));
    }

    [Fact]
    public void InvalidRowIndexesRequireResync()
    {
        Assemble("t", """{"frame_seq":1,"rows":["old"],"tail":""}""");

        Assert.Equal((null, true), Assemble("t", """{"frame_seq":2,"base_seq":1,"changed":[[0,"x"],[1,"y"]]}"""));
    }

    [Fact]
    public void ClearOnlyResetsTheSelectedTerminalUntilClearAll()
    {
        const string start = """{"frame_seq":1,"rows":["old"],"tail":""}""";
        const string emptyDelta = """{"frame_seq":2,"base_seq":1,"changed":[]}""";
        Assemble("first", start);
        Assemble("second", start);

        _assembler.Clear("first");
        Assert.Equal((null, true), Assemble("first", emptyDelta));
        Assert.False(Assemble("second", emptyDelta).NeedsResync);

        _assembler.ClearAll();
        Assert.Equal((null, true), Assemble("second", """{"frame_seq":3,"base_seq":2,"changed":[]}"""));
    }

    private (byte[]? AnsiBytes, bool NeedsResync) Assemble(string terminal, string json)
    {
        using var document = JsonDocument.Parse(json);
        return _assembler.Assemble(terminal, document.RootElement);
    }
}
