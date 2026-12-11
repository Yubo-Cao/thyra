using System.Text;
using System.Text.Json;
using Thyra.Core.Protocol;

namespace Thyra.Tests;

public sealed class TerminalFrameAssemblerTests
{
    private const string Head = "\x1b[0m\x1b[H\x1b[2J\x1b[?7l";
    private readonly TerminalFrameAssembler _assembler = new();

    [Fact]
    public void AnsiBytesRequireTheirBaseAndRecoverWithAFullRepaint()
    {
        Assert.Equal(new byte[] { 27 }, Assemble("t", """{"frame_seq":4,"bytes":"Gw=="}""").AnsiBytes);
        Assert.Empty(Assemble("t", """{"frame_seq":8,"base_seq":4,"bytes":""}""").AnsiBytes!);
        Assert.Equal((null, true), Assemble("t", """{"frame_seq":12,"base_seq":10,"bytes":"YQ=="}"""));
        Assert.Equal((null, true), Assemble("t", """{"frame_seq":13,"base_seq":12,"bytes":"Yg=="}"""));
        Assert.Equal(new byte[] { 99 }, Assemble("t", """{"frame_seq":14,"bytes":"Yw=="}""").AnsiBytes);
        Assert.Equal((null, false), Assemble("t", """{"frame_seq":11,"bytes":"YQ=="}"""));
        Assert.Equal((null, true), Assemble("t", """{"frame_seq":15,"base_seq":14,"bytes":"!"}"""));
    }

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
    public void LargeSequencesAndAnOlderKeyframeKeepTheCurrentBase()
    {
        var (keyframe, resync) = Assemble("t",
            """{"frame_seq":2147483648,"rows":["latest"],"tail":""}""");
        Assert.False(resync);
        Assert.Contains("latest", Encoding.UTF8.GetString(keyframe!));

        Assert.Equal((null, false), Assemble("t",
            """{"frame_seq":2147483647,"rows":["older"],"tail":""}"""));

        var (delta, deltaResync) = Assemble("t",
            """{"frame_seq":2147483649,"base_seq":2147483648,"changed":[[0,"new"]]}""");
        Assert.False(deltaResync);
        Assert.EndsWith("new", Encoding.UTF8.GetString(delta!));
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

    [Fact]
    public void AppliesAThousandConsecutiveDeltas()
    {
        Assemble("t", """{"frame_seq":1,"rows":["start"],"tail":""}""");

        for (var seq = 2; seq <= 1001; seq++)
        {
            var (bytes, needsResync) = Assemble("t",
                $$"""{"frame_seq":{{seq}},"base_seq":{{seq - 1}},"changed":[[0,"row {{seq}}"]]}""");

            Assert.False(needsResync);
            Assert.Equal($"\x1b[0m\x1b[?7l\x1b[1;1H\x1b[0m\x1b[2Krow {seq}", Encoding.UTF8.GetString(bytes!));
        }
    }

    [Fact]
    public void ReusesEmptyOutputAndAdvancesSequenceForUnchangedRows()
    {
        Assemble("t", """{"frame_seq":1,"rows":["same"],"tail":"tail"}""");

        var (empty, resync) = Assemble("t", """{"frame_seq":2,"base_seq":1,"changed":[]}""");
        Assert.False(resync);
        Assert.Same(Array.Empty<byte>(), empty);
        var (unchanged, unchangedResync) = Assemble("t",
            """{"frame_seq":3,"base_seq":2,"changed":[[0,"\u0073ame"]],"tail":"tail"}""");
        Assert.False(unchangedResync);
        Assert.Same(empty, unchanged);
        var (tailOnly, tailResync) = Assemble("t", """{"frame_seq":4,"base_seq":3,"changed":[],"tail":"end"}""");
        Assert.False(tailResync);
        Assert.Equal("\x1b[0m\x1b[?7lend", Encoding.UTF8.GetString(tailOnly!));
    }

    [Fact]
    public void EmptyDeltasAllocateNoManagedMemory()
    {
        Assemble("t", """{"frame_seq":1,"rows":["same"],"tail":""}""");
        var documents = Enumerable.Range(2, 1_001)
            .Select(seq => JsonDocument.Parse($$"""{"frame_seq":{{seq}},"base_seq":{{seq - 1}},"changed":[]}"""))
            .ToArray();

        try
        {
            // Warm the empty-delta path before measuring the assembly alone.
            _assembler.Assemble("t", documents[0].RootElement);
            var emptyCount = 0;
            var before = GC.GetAllocatedBytesForCurrentThread();
            for (var i = 1; i < documents.Length; i++)
            {
                if (_assembler.Assemble("t", documents[i].RootElement).AnsiBytes is { Length: 0 })
                    emptyCount++;
            }
            var allocated = GC.GetAllocatedBytesForCurrentThread() - before;

            Assert.Equal(1_000, emptyCount);
            Assert.Equal(0, allocated);
        }
        finally
        {
            foreach (var document in documents)
                document.Dispose();
        }
    }

    [Fact]
    public void DuplicateChangesKeepTheFinalValue()
    {
        Assemble("t", """{"frame_seq":1,"rows":["same"],"tail":""}""");

        var (bytes, needsResync) = Assemble("t",
            """{"frame_seq":2,"base_seq":1,"changed":[[0,"other"],[0,"same"]]}""");

        Assert.False(needsResync);
        Assert.Same(Array.Empty<byte>(), bytes);
    }

    [Theory]
    [InlineData("""{"bytes":"invalid base64 !"}""")]
    [InlineData("""{"frame_seq":2,"rows":[null],"tail":""}""")]
    [InlineData("""{"frame_seq":2,"rows":["row"]}""")]
    [InlineData("""{"frame_seq":2,"base_seq":1,"changed":[[-1,"row"]]}""")]
    [InlineData("""{"frame_seq":2,"base_seq":1,"changed":[[4294967296,"row"]]}""")]
    [InlineData("""{"frame_seq":2,"base_seq":1,"changed":[[0,4]]}""")]
    [InlineData("""{"frame_seq":2,"base_seq":1,"changed":[[0,"row","extra"]]}""")]
    [InlineData("""{"frame_seq":2,"base_seq":1,"changed":[],"tail":5}""")]
    [InlineData("""{"frame_seq":1,"base_seq":1,"changed":[]}""")]
    public void MalformedFramesInvalidateTheBase(string json)
    {
        Assemble("t", """{"frame_seq":1,"rows":["old"],"tail":""}""");

        Assert.Equal((null, true), Assemble("t", json));
        Assert.Equal((null, true), Assemble("t", """{"frame_seq":3,"base_seq":1,"changed":[]}"""));
    }

    [Fact]
    public void TrimsScratchBuffersAfterLargeUnicodeFrame()
    {
        var row = string.Concat(Enumerable.Repeat("a\U0001F642", 65_537));
        var (large, needsResync) = Assemble("t",
            JsonSerializer.Serialize(new { frame_seq = 1, rows = new[] { row }, tail = "" }));

        Assert.False(needsResync);
        Assert.Equal(Head + row, Encoding.UTF8.GetString(large!));
        Assert.InRange(_assembler.RetainedScratchBytes, 0, 256 * 1024);
        var (small, smallResync) = Assemble("t", """{"frame_seq":2,"base_seq":1,"changed":[[0,"small"]]}""");
        Assert.False(smallResync);
        Assert.Equal("\x1b[0m\x1b[?7l\x1b[1;1H\x1b[0m\x1b[2Ksmall", Encoding.UTF8.GetString(small!));
    }

    [Fact]
    public void ParallelTerminalsDoNotShareState()
    {
        Parallel.For(0, 32, index =>
        {
            var id = index.ToString();
            var row = $"terminal {id}";
            var (initial, needsResync) = Assemble(id,
                $$"""{"frame_seq":1,"rows":["{{row}}"],"tail":""}""");
            Assert.False(needsResync);
            Assert.Equal(Head + row, Encoding.UTF8.GetString(initial!));
            Assert.Same(Array.Empty<byte>(), Assemble(id,
                $$"""{"frame_seq":2,"base_seq":1,"changed":[[0,"{{row}}"]]}""").AnsiBytes);
            _assembler.Clear(id);
        });
    }

    private (byte[]? AnsiBytes, bool NeedsResync) Assemble(string terminal, string json)
    {
        using var document = JsonDocument.Parse(json);
        return _assembler.Assemble(terminal, document.RootElement);
    }
}
