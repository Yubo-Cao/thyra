using Thyra.Core.Terminal;
using Xunit.Abstractions;

namespace Thyra.Tests;

public sealed class TuiScrollRegionShiftDetectorTests
{
    private const int Rows = 30;
    private const int Header = 1;
    private const int PromptRows = 6;
    private const int RegionTop = Header;
    private const int RegionBottom = Rows - PromptRows - 1;

    // A Claude Code 2.x style screen: one header row, a scrolling transcript, and a pinned 6-row prompt box/footer.
    private static string[] ClaudeScreen(int transcriptStart, string prompt = "> ", string header = "Claude Code")
    {
        var rows = new string[Rows];
        rows[0] = header;
        for (int r = RegionTop; r <= RegionBottom; r++)
        {
            int line = transcriptStart + r - RegionTop;
            rows[r] = line % 7 == 6 ? "" : $"transcript line {line}";
        }
        rows[RegionBottom + 1] = "╭──────────────╮";
        rows[RegionBottom + 2] = "│ " + prompt;
        rows[RegionBottom + 3] = "╰──────────────╯";
        rows[RegionBottom + 4] = "";
        rows[RegionBottom + 5] = "? for shortcuts";
        rows[RegionBottom + 6] = "model: opus";
        return rows;
    }

    private static (ulong[] Hashes, byte[] NonBlank) Signatures(string[] rows)
    {
        var hashes = new ulong[rows.Length];
        var nonBlank = new byte[rows.Length];
        for (int i = 0; i < rows.Length; i++)
        {
            ulong hash = 14695981039346656037UL;
            foreach (char c in rows[i])
                hash = (hash ^ c) * 1099511628211UL;
            hashes[i] = hash;
            nonBlank[i] = rows[i].Length > 0 ? (byte)1 : (byte)0;
        }
        return (hashes, nonBlank);
    }

    private static TuiScrollRegionShift? Detect(string[] prev, string[] curr, int preferredSign = 0)
    {
        var (prevHashes, prevNonBlank) = Signatures(prev);
        var (currHashes, currNonBlank) = Signatures(curr);
        return ScrollShiftDetector.DetectTuiScrollRegionShift(prevHashes, currHashes, prevNonBlank, currNonBlank,
            preferredSign);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(3)]
    [InlineData(5)]
    public void ScrollUpIntoHistory_DetectsNegativeShiftAndPinsChrome(int k)
    {
        var prev = ClaudeScreen(100);
        var curr = ClaudeScreen(100 - k);

        var shift = Detect(prev, curr, preferredSign: -1);

        Assert.Equal(new TuiScrollRegionShift(RegionTop, RegionBottom, -k), shift);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(3)]
    [InlineData(5)]
    public void ScrollDown_DetectsPositiveShiftAndPinsChrome(int k)
    {
        var prev = ClaudeScreen(100);
        var curr = ClaudeScreen(100 + k);

        var shift = Detect(prev, curr, preferredSign: 1);

        Assert.Equal(new TuiScrollRegionShift(RegionTop, RegionBottom, k), shift);
    }

    [Fact]
    public void WithoutPreferredSign_FindsEitherDirection()
    {
        Assert.Equal(-4, Detect(ClaudeScreen(50), ClaudeScreen(46))?.ShiftLines);
        Assert.Equal(4, Detect(ClaudeScreen(50), ClaudeScreen(54))?.ShiftLines);
    }

    [Fact]
    public void PreferredSignOpposingTheActualShift_ReturnsNull()
    {
        var prev = ClaudeScreen(100);
        var curr = ClaudeScreen(97);

        Assert.Null(Detect(prev, curr, preferredSign: 1));
    }

    [Fact]
    public void ShiftLinesMatchesDetectorRowRelation()
    {
        var prev = ClaudeScreen(100);
        var curr = ClaudeScreen(97);
        var (prevHashes, _) = Signatures(prev);
        var (currHashes, _) = Signatures(curr);

        var shift = Detect(prev, curr)!.Value;
        int k = -shift.ShiftLines;
        for (int r = shift.RegionTop + k; r <= shift.RegionBottom; r++)
            Assert.Equal(prevHashes[r - k], currHashes[r]);
    }

    [Fact]
    public void ScrollWithSpinnerTickInsideRegion_StillDetected()
    {
        var prev = ClaudeScreen(100);
        var curr = ClaudeScreen(97);
        curr[RegionBottom - 2] = "✻ Thinking… (3s)";

        Assert.Equal(-3, Detect(prev, curr, -1)?.ShiftLines);
    }

    [Fact]
    public void ScrollingWholeScreenWithoutChrome_UsesFullHeightRegion()
    {
        var prev = new string[20];
        var curr = new string[20];
        for (int r = 0; r < 20; r++)
        {
            prev[r] = $"row {r + 10}";
            curr[r] = $"row {r + 8}";
        }

        Assert.Equal(new TuiScrollRegionShift(0, 19, -2), Detect(prev, curr));
    }

    [Fact]
    public void IdenticalFrames_ReturnNull()
    {
        var frame = ClaudeScreen(100);
        Assert.Null(Detect(frame, (string[])frame.Clone()));
    }

    [Fact]
    public void SpinnerOnlyChange_ReturnsNull()
    {
        var prev = ClaudeScreen(100, header: "✻ Working…");
        var curr = ClaudeScreen(100, header: "✽ Working…");

        Assert.Null(Detect(prev, curr, -1));
    }

    [Fact]
    public void TypingInPromptBox_ReturnsNull()
    {
        var prev = ClaudeScreen(100, prompt: "> hel");
        var curr = ClaudeScreen(100, prompt: "> hello");

        Assert.Null(Detect(prev, curr, -1));
    }

    [Fact]
    public void SpinnerPlusTyping_SpanningRegionWithUnchangedInterior_ReturnsNull()
    {
        var prev = ClaudeScreen(100, prompt: "> a", header: "✻ Working…");
        var curr = ClaudeScreen(100, prompt: "> ab", header: "✽ Working…");

        Assert.Null(Detect(prev, curr));
    }

    [Fact]
    public void RegionShorterThanSixRows_ReturnsNull()
    {
        var prev = ClaudeScreen(100);
        var curr = (string[])prev.Clone();
        for (int r = 10; r < 14; r++)
            curr[r] = prev[r - 1];
        curr[9] = "new";

        Assert.Null(Detect(prev, curr));
    }

    [Fact]
    public void MostlyBlankRegion_ReturnsNull()
    {
        var prev = new string[Rows];
        var curr = new string[Rows];
        Array.Fill(prev, "");
        Array.Fill(curr, "");
        (prev[2], curr[2]) = ("edge a", "edge b");
        (prev[20], curr[20]) = ("edge c", "edge d");
        (prev[5], prev[6]) = ("x", "y");
        (curr[8], curr[9]) = ("x", "y");
        prev[Rows - 1] = curr[Rows - 1] = "footer";

        Assert.Null(Detect(prev, curr, -1));
    }

    [Fact]
    public void UniformRepeatedRows_ReturnNull()
    {
        var prev = new string[Rows];
        var curr = new string[Rows];
        Array.Fill(prev, "────────");
        Array.Fill(curr, "────────");
        (prev[3], curr[3]) = ("a", "b");
        (prev[25], curr[25]) = ("c", "d");

        Assert.Null(Detect(prev, curr));
    }

    [Fact]
    public void ShiftLargerThanSearchLimit_ReturnsNull()
    {
        var prev = ClaudeScreen(100);
        var curr = ClaudeScreen(100 - 15); // limit = min(18, 23 / 2) = 11

        Assert.Null(Detect(prev, curr));
    }

    [Fact]
    public void UnrelatedRedraw_ReturnsNull()
    {
        var prev = ClaudeScreen(100);
        var curr = ClaudeScreen(100);
        for (int r = RegionTop; r <= RegionBottom; r++)
            curr[r] = $"diff hunk {r * 31}";

        Assert.Null(Detect(prev, curr));
    }

    [Fact]
    public void MismatchedOrTooShortInputs_ReturnNull()
    {
        var (hashes, nonBlank) = Signatures(ClaudeScreen(100));

        Assert.Null(ScrollShiftDetector.DetectTuiScrollRegionShift(hashes, hashes.AsSpan(1), nonBlank, nonBlank.AsSpan(1)));
        Assert.Null(ScrollShiftDetector.DetectTuiScrollRegionShift(hashes, hashes, nonBlank, nonBlank.AsSpan(1)));
        Assert.Null(ScrollShiftDetector.DetectTuiScrollRegionShift(
            hashes.AsSpan(0, 5), hashes.AsSpan(1, 5), nonBlank.AsSpan(0, 5), nonBlank.AsSpan(1, 5)));
    }

    private const int LiveRows = 44;
    private const int LiveTranscriptBottom = 37;

    // A live Claude Code pane: the transcript starts at row 0 with blank lines between paragraphs, and the prompt
    // rule sits directly below the transcript.
    private static bool IsParagraphBreak(int line) => (line % 11) is 2 or 5 or 9;

    private static string[] LiveClaudeScreen(int transcriptStart)
    {
        var rows = new string[LiveRows];
        for (int r = 0; r <= LiveTranscriptBottom; r++)
        {
            int line = transcriptStart + r;
            rows[r] = IsParagraphBreak(line) ? "" : $"⏺ paragraph text {line}";
        }
        rows[LiveTranscriptBottom + 1] = "──────────────────";
        rows[LiveTranscriptBottom + 2] = "> ";
        rows[LiveTranscriptBottom + 3] = "──────────────────";
        rows[LiveTranscriptBottom + 4] = "  ? for shortcuts";
        rows[LiveTranscriptBottom + 5] = "";
        rows[LiveTranscriptBottom + 6] = "  opus · 42% context";
        return rows;
    }

    [Fact]
    public void BlankParagraphLineAtRowZeroInBothFrames_KeepsRegionTopAtZero()
    {
        // Lines 101 and 104 are both paragraph breaks, so row 0 is blank before and after a 3-line scroll up.
        Assert.True(IsParagraphBreak(104) && IsParagraphBreak(101));
        var prev = LiveClaudeScreen(104);
        var curr = LiveClaudeScreen(101);

        Assert.Equal(new TuiScrollRegionShift(0, LiveTranscriptBottom, -3), Detect(prev, curr, -1));
    }

    [Fact]
    public void BlankParagraphLineAbovePromptRuleInBothFrames_KeepsRegionBottom()
    {
        int start = 100;
        while (!(IsParagraphBreak(start + LiveTranscriptBottom) && IsParagraphBreak(start + 3 + LiveTranscriptBottom)))
            start++;
        var prev = LiveClaudeScreen(start);
        var curr = LiveClaudeScreen(start + 3);

        Assert.Equal(new TuiScrollRegionShift(0, LiveTranscriptBottom, 3), Detect(prev, curr, 1));
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(1)]
    public void ContinuousScrollAcrossParagraphBreaks_RegionNeverJitters(int sign)
    {
        int blankTopEdges = 0;
        int blankBottomEdges = 0;
        int start = 300;
        for (int step = 0; step < 40; step++)
        {
            int next = start + sign * 3;
            if (IsParagraphBreak(start) && IsParagraphBreak(next))
                blankTopEdges++;
            if (IsParagraphBreak(start + LiveTranscriptBottom) && IsParagraphBreak(next + LiveTranscriptBottom))
                blankBottomEdges++;

            var shift = Detect(LiveClaudeScreen(start), LiveClaudeScreen(next), sign);

            Assert.Equal(new TuiScrollRegionShift(0, LiveTranscriptBottom, sign * 3), shift);
            start = next;
        }

        Assert.True(blankTopEdges > 0);
        Assert.True(blankBottomEdges > 0);
    }

    [Fact]
    public void ContinuousScrollAcrossParagraphBreaks_EngineKeepsGliding()
    {
        var engine = new TuiRegionSmoothScrollEngine(1000);
        int start = 300;
        long now = 0;
        for (int step = 0; step < 20; step++)
        {
            var shift = Detect(LiveClaudeScreen(start), LiveClaudeScreen(start - 3), -1)!.Value;
            bool continuing = engine.OnServerShift(shift, 20.0, now);

            Assert.Equal(step > 0, continuing);
            Assert.Equal(0, engine.RegionTop);
            Assert.Equal(LiveTranscriptBottom, engine.RegionBottom);
            now += 16;
            engine.Tick(now);
            start -= 3;
        }
    }
}

public sealed class TuiRegionSmoothScrollEngineTests
{
    private const double CellHeight = 20.0;
    private const long TicksPerSecond = 1000; // 1 tick = 1 ms
    private static readonly TuiScrollRegionShift Up3 = new(1, 23, -3);
    private static readonly TuiScrollRegionShift Down3 = new(1, 23, 3);

    [Fact]
    public void ScrollUp_StartsAtNegativeOffsetAndExitsBottom()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);

        bool continuing = engine.OnServerShift(Up3, CellHeight, 0);

        Assert.False(continuing);
        Assert.True(engine.Active);
        Assert.Equal(-60.0, engine.OffsetPx, 6);
        Assert.Equal(-1, engine.ExitingDirection);
        Assert.Equal(1, engine.RegionTop);
        Assert.Equal(23, engine.RegionBottom);
    }

    [Fact]
    public void ScrollDown_StartsAtPositiveOffsetAndExitsTop()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);

        engine.OnServerShift(Down3, CellHeight, 0);

        Assert.True(engine.Active);
        Assert.Equal(60.0, engine.OffsetPx, 6);
        Assert.Equal(1, engine.ExitingDirection);
    }

    private const long UsPerSecond = 1_000_000;
    private const long Frame120HzUs = 8_333;

    private readonly ITestOutputHelper _output;

    public TuiRegionSmoothScrollEngineTests(ITestOutputHelper output) => _output = output;

    private readonly record struct TuiFrame(double TimeMs, double VelocityPxPerMs, double OffsetPx);

    // Claude Code style stream: one 3-line shift every intervalUs, rendered at 120 Hz.
    private static List<TuiFrame> SimulateShiftStream(int shifts, long intervalUs)
    {
        var engine = new TuiRegionSmoothScrollEngine(UsPerSecond);
        var frames = new List<TuiFrame>();
        int sent = 0;
        long last = 0;
        for (long t = 0; t < shifts * intervalUs + 1_000_000; t += Frame120HzUs)
        {
            while (sent < shifts && sent * intervalUs <= t)
            {
                bool continuing = engine.OnServerShift(Up3, CellHeight, sent * intervalUs);
                Assert.Equal(sent > 0, continuing);
                sent++;
            }

            double before = engine.OffsetPx;
            if (before > 0.0)
                Assert.Fail("offset crossed zero");
            bool active = engine.Tick(t);
            double after = engine.OffsetPx;
            Assert.True(after <= 0.0, "overshoot past zero");
            double dtMs = (t - last) / 1000.0;
            last = t;
            frames.Add(new TuiFrame(t / 1000.0, dtMs > 0 ? (after - before) / dtMs : 0.0, after));
            if (sent == shifts && !active)
                break;
        }

        Assert.False(engine.Active);
        Assert.Equal(0.0, engine.OffsetPx);
        return frames;
    }

    [Fact]
    public void ContinuousShiftStream_FlatVelocityWithZeroOvershoot()
    {
        const long intervalUs = 80_000;
        var frames = SimulateShiftStream(10, intervalUs);

        var steady = frames
            .Where(f => f.TimeMs >= 3 * intervalUs / 1000.0 && f.TimeMs < 9 * intervalUs / 1000.0)
            .Select(f => f.VelocityPxPerMs)
            .ToList();
        double ripple = steady.Max() / steady.Min();
        _output.WriteLine($"tui 80ms stream: v=[{steady.Min():F4}, {steady.Max():F4}] px/ms, ripple={ripple:F4}");

        Assert.True(steady.Min() > 0.0);
        Assert.True(ripple < 1.35, $"ripple {ripple:F4}");
    }

    [Fact]
    public void ContinuousShiftStream_StopDeceleratesMonotonicallyWithoutSignFlips()
    {
        const long intervalUs = 80_000;
        var frames = SimulateShiftStream(10, intervalUs);
        double lastShiftMs = 9 * intervalUs / 1000.0;

        Assert.All(frames, f => Assert.True(f.VelocityPxPerMs >= 0.0, $"sign flip at {f.TimeMs}ms"));

        var stopping = frames
            .Where(f => f.TimeMs > lastShiftMs + 1.45 * intervalUs / 1000.0 && f.OffsetPx < 0.0)
            .Select(f => f.VelocityPxPerMs)
            .ToList();
        Assert.NotEmpty(stopping);
        for (int i = 1; i < stopping.Count; i++)
            Assert.True(stopping[i] <= stopping[i - 1] + 1e-9, $"speed rose {stopping[i - 1]} -> {stopping[i]}");

        double settleMs = frames[^1].TimeMs - lastShiftMs;
        _output.WriteLine($"tui stop: settled {settleMs:F1}ms after last shift");
        Assert.InRange(settleMs, 0.0, 400.0);
    }

    [Fact]
    public void OnServerShift_NeverSpikesSpeed()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);
        for (long t = 8; t < 80; t += 8)
            engine.Tick(t);
        double before = engine.OffsetPx;
        engine.Tick(80);
        double stepBefore = engine.OffsetPx - before;

        engine.OnServerShift(Up3, CellHeight, 80);
        double afterShift = engine.OffsetPx;
        Assert.True(engine.Tick(80));
        Assert.Equal(afterShift, engine.OffsetPx);
        engine.Tick(88);
        double stepAfter = engine.OffsetPx - afterShift;

        // The next frame's step stays close to the previous one instead of jumping toward the new, larger offset.
        _output.WriteLine($"step before shift={stepBefore:F4}px after={stepAfter:F4}px");
        Assert.InRange(stepAfter / stepBefore, 0.5, 1.5);
    }

    [Fact]
    public void Tick_IsolatedShiftEasesInWithoutJump()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 1000);

        Assert.True(engine.Tick(1000));
        Assert.Equal(-60.0, engine.OffsetPx, 6);

        Assert.True(engine.Tick(1008));
        Assert.InRange(engine.OffsetPx, -58.0, -52.0);
    }

    [Fact]
    public void Tick_IsNearlyFrameRateIndependent()
    {
        var at60 = new TuiRegionSmoothScrollEngine(1_000_000);
        var at240 = new TuiRegionSmoothScrollEngine(1_000_000);
        at60.OnServerShift(Down3, CellHeight, 0);
        at240.OnServerShift(Down3, CellHeight, 0);

        for (int frame = 1; frame <= 6; frame++)
            at60.Tick(frame * 16_000L);
        for (int frame = 1; frame <= 24; frame++)
            at240.Tick(frame * 4_000L);

        _output.WriteLine($"60Hz={at60.OffsetPx:F4}px 240Hz={at240.OffsetPx:F4}px after 96ms");
        Assert.Equal(at60.OffsetPx, at240.OffsetPx, 2.0);
    }

    [Fact]
    public void Tick_ConvergesMonotonicallyWithoutOvershootAndSnapsToZero()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);

        double previous = engine.OffsetPx;
        long now = 0;
        int frames = 0;
        while (engine.Active && frames < 1000)
        {
            now += 4;
            engine.Tick(now);
            Assert.True(engine.OffsetPx <= 0.0);
            Assert.True(Math.Abs(engine.OffsetPx) <= Math.Abs(previous));
            previous = engine.OffsetPx;
            frames++;
        }

        Assert.False(engine.Active);
        Assert.Equal(0.0, engine.OffsetPx);
        Assert.Equal(0, engine.ExitingDirection);
        _output.WriteLine($"isolated 60px shift settled in {now}ms");
        Assert.InRange(now, 100, 260);
        Assert.False(engine.Tick(now + 16));
    }

    [Fact]
    public void ConsecutiveShiftsInSameDirection_Accumulate()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);
        engine.Tick(16);
        double residual = engine.OffsetPx;

        bool continuing = engine.OnServerShift(Up3, CellHeight, 16);

        Assert.True(continuing);
        Assert.Equal(residual - 60.0, engine.OffsetPx, 6);
    }

    [Fact]
    public void Offset_ClampsToTwelveRows()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);

        engine.OnServerShift(new TuiScrollRegionShift(0, 39, -18), CellHeight, 0);
        Assert.Equal(-12 * CellHeight, engine.OffsetPx, 6);

        engine.OnServerShift(new TuiScrollRegionShift(0, 39, -5), CellHeight, 0);
        Assert.Equal(-12 * CellHeight, engine.OffsetPx, 6);
    }

    [Fact]
    public void Offset_ClampsToRegionHeight()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        var shift = new TuiScrollRegionShift(4, 11, 3); // 8 rows

        engine.OnServerShift(shift, CellHeight, 0);
        engine.OnServerShift(shift, CellHeight, 0);
        engine.OnServerShift(shift, CellHeight, 0);

        Assert.Equal(8 * CellHeight, engine.OffsetPx, 6);
    }

    [Fact]
    public void DirectionReversal_RestartsFromZero()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);

        bool continuing = engine.OnServerShift(new TuiScrollRegionShift(1, 23, 2), CellHeight, 0);

        Assert.False(continuing);
        Assert.Equal(40.0, engine.OffsetPx, 6);
        Assert.Equal(1, engine.ExitingDirection);
    }

    [Fact]
    public void RegionChange_RestartsFromZero()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);

        bool continuing = engine.OnServerShift(new TuiScrollRegionShift(4, 23, -3), CellHeight, 0);

        Assert.False(continuing);
        Assert.Equal(-60.0, engine.OffsetPx, 6);
        Assert.Equal(4, engine.RegionTop);
    }

    [Theory]
    [InlineData(0, 23)]
    [InlineData(2, 23)]
    [InlineData(1, 22)]
    [InlineData(1, 25)]
    [InlineData(3, 21)]
    public void RegionEdgeVarianceWithinTwoRows_ContinuesAndKeepsBand(int top, int bottom)
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);
        engine.Tick(16);
        double residual = engine.OffsetPx;

        bool continuing = engine.OnServerShift(new TuiScrollRegionShift(top, bottom, -3), CellHeight, 16);

        Assert.True(continuing);
        Assert.Equal(residual - 60.0, engine.OffsetPx, 6);
        Assert.Equal(1, engine.RegionTop);
        Assert.Equal(23, engine.RegionBottom);
    }

    [Fact]
    public void RegionEdgeVarianceWithOppositeDirection_StillRestarts()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);

        bool continuing = engine.OnServerShift(new TuiScrollRegionShift(0, 22, 3), CellHeight, 0);

        Assert.False(continuing);
        Assert.Equal(60.0, engine.OffsetPx, 6);
        Assert.Equal(0, engine.RegionTop);
        Assert.Equal(22, engine.RegionBottom);
    }

    [Fact]
    public void Reset_ClearsEverything()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Up3, CellHeight, 0);

        engine.Reset();

        Assert.False(engine.Active);
        Assert.Equal(0.0, engine.OffsetPx);
        Assert.Equal(0, engine.ExitingDirection);
        Assert.Equal(0, engine.RegionTop);
        Assert.Equal(0, engine.RegionBottom);
        Assert.False(engine.Tick(100));
    }

    [Fact]
    public void InvalidInputs_AreIgnored()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);

        Assert.False(engine.OnServerShift(new TuiScrollRegionShift(1, 23, 0), CellHeight, 0));
        Assert.False(engine.OnServerShift(Up3, 0.0, 0));
        Assert.False(engine.OnServerShift(Up3, double.NaN, 0));
        Assert.False(engine.OnServerShift(new TuiScrollRegionShift(10, 5, -3), CellHeight, 0));
        Assert.False(engine.Active);
        Assert.Equal(0.0, engine.OffsetPx);
    }

    [Fact]
    public void BackwardsClock_DoesNotMoveOffset()
    {
        var engine = new TuiRegionSmoothScrollEngine(TicksPerSecond);
        engine.OnServerShift(Down3, CellHeight, 500);

        engine.Tick(400);

        Assert.Equal(60.0, engine.OffsetPx, 6);
    }
}
