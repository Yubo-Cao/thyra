using Wire = Thyra.Core.Protocol.Generated;
using Thyra.Core.Protocol;
using Thyra.Core.Terminal;
using Xunit.Abstractions;

namespace Thyra.Tests;

public sealed class SmoothScrollEngineTests
{
    private const double CellHeight = 20.0;
    private const double Dt240Hz = 1.0 / 240.0;

    private const long UsPerSecond = 1_000_000;
    private const long Frame120HzUs = 8_333;

    private readonly ITestOutputHelper _output;

    public SmoothScrollEngineTests(ITestOutputHelper output) => _output = output;

    private sealed class FakeClock
    {
        public long Us;
        public long Now() => Us;
    }

    private readonly record struct WheelFrame(double TimeMs, double VelocityPxPerMs, double RemainingPx);

    // Stepped notches every intervalUs, each reconciled by the server immediately, rendered at 120 Hz.
    private static List<WheelFrame> SimulateWheelStream(int notches, long intervalUs, out double minRemainingPx)
    {
        var clock = new FakeClock();
        var engine = new SmoothScrollEngine(clock.Now, UsPerSecond);
        var frames = new List<WheelFrame>();
        minRemainingPx = double.PositiveInfinity;
        int sent = 0;
        for (long t = 0; t < notches * intervalUs + 1_000_000; t += Frame120HzUs)
        {
            while (sent < notches && sent * intervalUs <= t)
            {
                clock.Us = sent * intervalUs;
                int lines = engine.OnWheelDelta(120, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 100_000, linesBelowViewport: 0);
                Assert.Equal(3, lines);
                Assert.True(engine.TryReconcileServerScrollShift(lines, CellHeight));
                sent++;
            }

            clock.Us = t;
            double before = engine.VisualOffsetPx;
            double after = engine.Step(Frame120HzUs / (double)UsPerSecond, CellHeight);
            double remaining = engine.TargetOffsetPx - after;
            minRemainingPx = Math.Min(minRemainingPx, remaining);
            frames.Add(new WheelFrame(t / 1000.0, (after - before) / (Frame120HzUs / 1000.0), remaining));
            if (sent == notches && !engine.IsAnimating)
                break;
        }

        Assert.False(engine.IsAnimating);
        Assert.Equal(engine.TargetOffsetPx, engine.VisualOffsetPx);
        return frames;
    }

    [Fact]
    public void ContinuousWheelStream_FlatVelocityWithZeroOvershoot()
    {
        const long intervalUs = 90_000;
        var frames = SimulateWheelStream(10, intervalUs, out double minRemaining);

        var steady = frames
            .Where(f => f.TimeMs >= 3 * intervalUs / 1000.0 && f.TimeMs < 9 * intervalUs / 1000.0)
            .Select(f => f.VelocityPxPerMs)
            .ToList();
        double ripple = steady.Max() / steady.Min();
        _output.WriteLine($"wheel 90ms stream: v=[{steady.Min():F4}, {steady.Max():F4}] px/ms, ripple={ripple:F4}, minRemaining={minRemaining:F6}px");

        Assert.True(steady.Min() > 0.0);
        Assert.True(ripple < 1.35, $"ripple {ripple:F4}");
        Assert.True(minRemaining >= -1e-9, $"overshoot {-minRemaining}px");
    }

    [Fact]
    public void ContinuousWheelStream_StopDeceleratesMonotonicallyWithoutSignFlips()
    {
        const long intervalUs = 90_000;
        var frames = SimulateWheelStream(10, intervalUs, out double minRemaining);
        double lastNotchMs = 9 * intervalUs / 1000.0;

        Assert.All(frames, f => Assert.True(f.VelocityPxPerMs >= 0.0, $"sign flip at {f.TimeMs}ms"));
        Assert.True(minRemaining >= -1e-9);

        // Once the stream grace window (1.45 x interval) lapses the speed never increases again.
        var stopping = frames.Where(f => f.TimeMs > lastNotchMs + 1.45 * intervalUs / 1000.0 && f.RemainingPx > 0.0)
            .Select(f => f.VelocityPxPerMs)
            .ToList();
        Assert.NotEmpty(stopping);
        for (int i = 1; i < stopping.Count; i++)
            Assert.True(stopping[i] <= stopping[i - 1] + 1e-9, $"speed rose {stopping[i - 1]} -> {stopping[i]}");

        double settleMs = frames[^1].TimeMs - lastNotchMs;
        _output.WriteLine($"wheel stop: settled {settleMs:F1}ms after last notch");
        Assert.InRange(settleMs, 0.0, 400.0);
    }

    [Fact]
    public void ContinuousWheelStream_DirectionReversalRestartsWithoutOvershoot()
    {
        var clock = new FakeClock();
        var engine = new SmoothScrollEngine(clock.Now, UsPerSecond);
        for (int i = 0; i < 4; i++)
        {
            clock.Us = i * 90_000L;
            engine.TryReconcileServerScrollShift(engine.OnWheelDelta(120, CellHeight), CellHeight);
            for (int f = 0; f < 10; f++)
                engine.Step(0.009, CellHeight);
        }

        clock.Us = 400_000;
        engine.TryReconcileServerScrollShift(engine.OnWheelDelta(-120, CellHeight), CellHeight);
        double previous = engine.VisualOffsetPx;
        int direction = Math.Sign(engine.TargetOffsetPx - previous);
        for (int f = 0; f < 120 && engine.IsAnimating; f++)
        {
            double next = engine.Step(Frame120HzUs / (double)UsPerSecond, CellHeight);
            Assert.True((next - previous) * direction >= -1e-9);
            Assert.True((engine.TargetOffsetPx - next) * direction >= -1e-9);
            previous = next;
        }
        Assert.False(engine.IsAnimating);
        Assert.Equal(engine.TargetOffsetPx, engine.VisualOffsetPx);
    }

    [Fact]
    public void PrecisionTouchpad_TracksFingerOneToOneWithZeroLag()
    {
        var clock = new FakeClock();
        var engine = new SmoothScrollEngine(clock.Now, UsPerSecond);
        int[] deltas = [8, 15, 30, 60, 90, 240, 360, 150, -45, -20];
        foreach (int delta in deltas)
        {
            clock.Us += 8_000;
            int lines = engine.OnWheelDelta(delta, CellHeight, linesAboveViewport: 100_000, linesBelowViewport: 100_000);
            Assert.Equal(engine.TargetOffsetPx, engine.VisualOffsetPx);
            if (lines != 0)
                engine.TryReconcileServerScrollShift(lines, CellHeight);
            Assert.Equal(engine.TargetOffsetPx, engine.VisualOffsetPx);
            Assert.Equal(engine.TargetOffsetPx, engine.Step(Frame120HzUs / (double)UsPerSecond, CellHeight));
        }
    }

    [Fact]
    public void PrecisionTouchpad_StaysStickyForFlicksAndOnlyExitsOnDetentAfterWindow()
    {
        var clock = new FakeClock();
        var engine = new SmoothScrollEngine(clock.Now, UsPerSecond);

        engine.OnWheelDelta(30, CellHeight);
        clock.Us = 400_000; // within 500 ms: a fast flick reporting a full detent stays precision
        engine.OnWheelDelta(240, CellHeight);
        Assert.Equal(engine.TargetOffsetPx, engine.VisualOffsetPx);

        clock.Us = 1_200_000; // past the window, but not a detent multiple: still precision
        engine.OnWheelDelta(150, CellHeight);
        Assert.Equal(engine.TargetOffsetPx, engine.VisualOffsetPx);

        clock.Us = 2_000_000; // past the window with an exact detent: stepped wheel glide
        double before = engine.VisualOffsetPx;
        engine.OnWheelDelta(120, CellHeight);
        Assert.Equal(before, engine.VisualOffsetPx);
        Assert.True(engine.TargetOffsetPx > engine.VisualOffsetPx);
    }

    [Fact]
    public void FractionalTrackpadScroll_HoldsExactHalfLineWithoutPrematureServerScroll()
    {
        var engine = new SmoothScrollEngine();

        // delta = 20 with linesPerNotch = 3.0 => (20 / 120) * 3.0 = +0.5 lines (+10 px)
        int linesToSend = engine.OnWheelDelta(20, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 100, linesBelowViewport: 0);

        Assert.Equal(0, linesToSend);
        Assert.Equal(10.0, engine.TargetOffsetPx, precision: 6);
        Assert.Equal(10.0, engine.VisualOffsetPx, precision: 6);
        Assert.False(engine.IsAnimating);

        // Resting past the 0.55s reconciliation timeout MUST hold the half-line steady without snapping back.
        for (int i = 0; i < 480; i++)
            engine.Step(Dt240Hz, CellHeight, atTopBoundary: false, atBottomBoundary: true);

        Assert.False(engine.IsAnimating);
        Assert.Equal(10.0, engine.VisualOffsetPx, precision: 6);
        Assert.Equal(10.0, engine.TargetOffsetPx, precision: 6);
    }

    [Fact]
    public void SecondHalfLineScroll_CrossesOneLineAndReconcilesWithZeroVisualJump()
    {
        var engine = new SmoothScrollEngine();

        Assert.Equal(0, engine.OnWheelDelta(20, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 100, linesBelowViewport: 0));
        Assert.Equal(10.0, engine.VisualOffsetPx, precision: 6);

        // Second +0.5 line crosses 1.0 => emits +1 line to server immediately and tracks 1:1.
        int linesToSend = engine.OnWheelDelta(20, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 100, linesBelowViewport: 0);
        Assert.Equal(1, linesToSend);
        Assert.Equal(20.0, engine.TargetOffsetPx, precision: 6);
        Assert.Equal(20.0, engine.VisualOffsetPx, precision: 6);
        Assert.True(engine.IsAnimating); // awaiting server reconciliation

        double visualBefore = engine.VisualOffsetPx;

        // Position of row -1 before server shift:
        double rowMinus1YBefore = -CellHeight + visualBefore;

        // Server shifts viewport UP by +1 (old row -1 becomes new row 0).
        engine.OnServerScrollShift(+1, CellHeight);

        // Position of new row 0 after server shift MUST match old row -1 identically (ZERO jump).
        double row0YAfter = 0.0 + engine.VisualOffsetPx;
        Assert.Equal(rowMinus1YBefore, row0YAfter, precision: 9);
        Assert.Equal(0.0, engine.TargetOffsetPx, precision: 6);
        Assert.Equal(0.0, engine.VisualOffsetPx, precision: 6);
        Assert.False(engine.IsAnimating);
    }

    [Fact]
    public void DetentedMouseWheel_GlidesSmoothlyAcross240HzFramesAndConverges()
    {
        var engine = new SmoothScrollEngine();

        int linesToSend = engine.OnWheelDelta(120, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 100, linesBelowViewport: 0);
        Assert.Equal(3, linesToSend);
        Assert.Equal(60.0, engine.TargetOffsetPx, precision: 6);
        Assert.True(engine.IsAnimating);

        // First 240 Hz frame moves only a smooth fraction (no single-frame teleport).
        double first = engine.Step(Dt240Hz, CellHeight);
        Assert.InRange(first, 2.0, 10.0);

        double previous = first;
        for (int i = 0; i < 20; i++)
        {
            double next = engine.Step(Dt240Hz, CellHeight);
            Assert.True(next > previous);
            previous = next;
        }
        Assert.True(previous < 60.0);

        // Reconcile server reply mid-glide: zero jump and clean convergence to 0.
        double expectedAfterShift = engine.VisualOffsetPx - 3 * CellHeight;
        engine.OnServerScrollShift(+3, CellHeight);
        Assert.Equal(expectedAfterShift, engine.VisualOffsetPx, precision: 9);
        Assert.Equal(0.0, engine.TargetOffsetPx, precision: 6);

        int frames = 0;
        while (engine.IsAnimating && frames < 400)
        {
            engine.Step(Dt240Hz, CellHeight);
            frames++;
        }

        Assert.False(engine.IsAnimating);
        Assert.Equal(0.0, engine.VisualOffsetPx, precision: 6);
    }

    [Fact]
    public void PrecisionTrackpad_TracksImmediatelyWhileDetentedWheelGlides()
    {
        var trackpad = new SmoothScrollEngine();
        var wheel = new SmoothScrollEngine();

        trackpad.OnWheelDelta(40, CellHeight, linesPerNotch: 3.0); // 1 line, < 120 => precision 1:1
        wheel.OnWheelDelta(120, CellHeight, linesPerNotch: 3.0);   // 3 lines, >= 120 => wheel glide

        double trackpadFraction = trackpad.Step(Dt240Hz, CellHeight) / trackpad.TargetOffsetPx;
        double wheelFraction = wheel.Step(Dt240Hz, CellHeight) / wheel.TargetOffsetPx;

        Assert.Equal(1.0, trackpadFraction, precision: 9);
        Assert.InRange(wheelFraction, 0.01, 0.2);
    }

    [Fact]
    public void BoundaryClamping_PreventsOvershootAtTopAndBottom()
    {
        var engine = new SmoothScrollEngine();

        // At top boundary: scrolling up does nothing.
        Assert.Equal(0, engine.OnWheelDelta(120, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 0, linesBelowViewport: 50));
        Assert.Equal(0.0, engine.TargetOffsetPx);
        Assert.Equal(0.0, engine.VisualOffsetPx);
        Assert.False(engine.IsAnimating);

        // At bottom boundary: scrolling down does nothing.
        Assert.Equal(0, engine.OnWheelDelta(-120, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 50, linesBelowViewport: 0));
        Assert.Equal(0.0, engine.TargetOffsetPx);
        Assert.False(engine.IsAnimating);

        // Scroll up 0.5 lines from bottom, then scroll down past bottom => clamps cleanly at 0.
        Assert.Equal(0, engine.OnWheelDelta(20, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 50, linesBelowViewport: 0));
        Assert.Equal(10.0, engine.TargetOffsetPx, precision: 6);
        Assert.Equal(0, engine.OnWheelDelta(-120, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 50, linesBelowViewport: 0));
        Assert.Equal(0.0, engine.TargetOffsetPx, precision: 6);

        // Near top boundary (only 2 lines above): 3-line notch clamps cleanly to 2 lines, and repeat does not spam.
        engine.Reset();
        Assert.Equal(2, engine.OnWheelDelta(120, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 2, linesBelowViewport: 50));
        Assert.Equal(40.0, engine.TargetOffsetPx, precision: 6);
        Assert.Equal(0, engine.OnWheelDelta(120, CellHeight, linesPerNotch: 3.0, linesAboveViewport: 2, linesBelowViewport: 50));
        Assert.Equal(40.0, engine.TargetOffsetPx, precision: 6);
    }

    [Fact]
    public void TimeoutDecay_WhenServerDoesNotShift_DecaysExcessLinesBackToZeroOrRemainder()
    {
        // Full integer scroll with no server response decays cleanly back to 0 after 0.55s.
        var engine = new SmoothScrollEngine();
        Assert.Equal(3, engine.OnWheelDelta(120, CellHeight, linesPerNotch: 3.0));

        // Before 0.55s timeout: approaches 60 px and remains animating (awaiting reconciliation).
        for (int i = 0; i < 100; i++) // ~0.417s
            engine.Step(Dt240Hz, CellHeight);
        Assert.True(engine.VisualOffsetPx > 55.0);
        Assert.True(engine.IsAnimating);

        // Step past 0.55s timeout until settled.
        int postFrames = 0;
        while (engine.IsAnimating && postFrames < 400)
        {
            engine.Step(Dt240Hz, CellHeight);
            postFrames++;
        }

        Assert.False(engine.IsAnimating);
        Assert.Equal(0.0, engine.VisualOffsetPx, precision: 6);
        Assert.Equal(0.0, engine.TargetOffsetPx, precision: 6);

        // 3.5-line scroll with no server response decays the 3 excess whole lines and preserves +0.5 line remainder.
        var fractional = new SmoothScrollEngine();
        Assert.Equal(3, fractional.OnWheelDelta(140, CellHeight, linesPerNotch: 3.0));
        Assert.Equal(70.0, fractional.TargetOffsetPx, precision: 6);

        for (int i = 0; i < 480; i++)
            fractional.Step(Dt240Hz, CellHeight);

        Assert.False(fractional.IsAnimating);
        Assert.Equal(10.0, fractional.VisualOffsetPx, precision: 6);
        Assert.Equal(10.0, fractional.TargetOffsetPx, precision: 6);
    }

    [Fact]
    public void SnapToZero_GlidesSmoothlyOnTypingAndClearsPendingState()
    {
        var engine = new SmoothScrollEngine();
        engine.OnWheelDelta(20, CellHeight, linesPerNotch: 3.0);
        while (engine.IsAnimating)
            engine.Step(Dt240Hz, CellHeight);
        Assert.Equal(10.0, engine.VisualOffsetPx, precision: 6);

        engine.SnapToZero(animate: true);
        Assert.Equal(0.0, engine.TargetOffsetPx);
        Assert.Equal(0.0, engine.PendingServerLines);
        Assert.True(engine.IsAnimating);

        double firstStep = engine.Step(Dt240Hz, CellHeight);
        Assert.True(firstStep > 0.0 && firstStep < 10.0);

        int frames = 0;
        while (engine.IsAnimating && frames < 240)
        {
            engine.Step(Dt240Hz, CellHeight);
            frames++;
        }

        Assert.False(engine.IsAnimating);
        Assert.Equal(0.0, engine.VisualOffsetPx, precision: 6);

        // Immediate snap without animation:
        engine.OnWheelDelta(20, CellHeight, linesPerNotch: 3.0);
        engine.Step(0.05, CellHeight);
        engine.SnapToZero(animate: false);
        Assert.False(engine.IsAnimating);
        Assert.Equal(0.0, engine.VisualOffsetPx);
    }

    [Fact]
    public void TryReconcileServerScrollShift_IgnoresUnrelatedOutputWhenNoScrollInFlight()
    {
        var engine = new SmoothScrollEngine();

        // Live terminal streaming when idle must not shift visual offset.
        Assert.False(engine.TryReconcileServerScrollShift(-3, CellHeight));
        Assert.Equal(0.0, engine.VisualOffsetPx);
        Assert.Equal(0.0, engine.TargetOffsetPx);

        // Client-initiated scroll IS reconciled once.
        Assert.Equal(1, engine.OnWheelDelta(40, CellHeight, linesPerNotch: 3.0));
        Assert.True(engine.TryReconcileServerScrollShift(+1, CellHeight));
        Assert.Equal(0.0, engine.TargetOffsetPx, precision: 6);
        Assert.False(engine.TryReconcileServerScrollShift(-2, CellHeight));
    }

    [Fact]
    public void ScrollShiftDetector_UsesExactHistoryDeltaWhenRevisionAndGeometryMatch()
    {
        var prev = new Wire.TerminalHistoryViewport { Revision = 7, Top = 120, Total = 200, Cols = 80, Rows = 24 };
        var scrolledUp = new Wire.TerminalHistoryViewport { Revision = 7, Top = 117, Total = 200, Cols = 80, Rows = 24 };
        var scrolledDown = new Wire.TerminalHistoryViewport { Revision = 7, Top = 125, Total = 200, Cols = 80, Rows = 24 };
        var resized = new Wire.TerminalHistoryViewport { Revision = 7, Top = 110, Total = 200, Cols = 100, Rows = 24 };

        Assert.Equal(+3, ScrollShiftDetector.Detect(prev, scrolledUp, [], []));
        Assert.Equal(-5, ScrollShiftDetector.Detect(prev, scrolledDown, [], []));
        Assert.Equal(0, ScrollShiftDetector.Detect(prev, prev, [], []));
        Assert.Equal(0, ScrollShiftDetector.Detect(prev, resized, [], []));
    }

    [Fact]
    public void ScrollShiftDetector_HashFallback_DetectsUpAndDownShiftsAccurately()
    {
        const int rows = 24;
        ulong[] prev = Enumerable.Range(100, rows).Select(i => (ulong)i * 0x9E3779B97F4A7C15UL).ToArray();

        foreach (int k in new[] { 1, 3, 6 })
        {
            // Scroll UP (+k): content moves DOWN by k rows; new lines appear at top [0..k-1].
            var nextUp = new ulong[rows];
            for (int i = 0; i < k; i++)
                nextUp[i] = (ulong)(1000 + i);
            Array.Copy(prev, 0, nextUp, k, rows - k);

            Assert.Equal(+k, ScrollShiftDetector.Detect(null, null, prev, nextUp));

            // Scroll DOWN (-k): content moves UP by k rows; new lines appear at bottom [rows-k..rows-1].
            var nextDown = new ulong[rows];
            Array.Copy(prev, k, nextDown, 0, rows - k);
            for (int i = 0; i < k; i++)
                nextDown[rows - k + i] = (ulong)(2000 + i);

            Assert.Equal(-k, ScrollShiftDetector.Detect(null, null, prev, nextDown));
        }

        // Different history revision falls back to hashes seamlessly.
        var prevMeta = new Wire.TerminalHistoryViewport { Revision = 1, Top = 50, Total = 100, Cols = 80, Rows = rows };
        var nextMeta = new Wire.TerminalHistoryViewport { Revision = 2, Top = 48, Total = 100, Cols = 80, Rows = rows };
        var shiftedUp2 = new ulong[rows];
        shiftedUp2[0] = 9001;
        shiftedUp2[1] = 9002;
        Array.Copy(prev, 0, shiftedUp2, 2, rows - 2);
        Assert.Equal(+2, ScrollShiftDetector.Detect(prevMeta, nextMeta, prev, shiftedUp2));
    }

    [Fact]
    public void ScrollShiftDetector_HashFallback_IgnoresUniformBlankRowsAndUnrelatedRedraws()
    {
        const int rows = 24;
        const ulong blank = 0xCAFEBABEUL;

        // 1. All-blank terminal never produces a false shift.
        ulong[] allBlank = Enumerable.Repeat(blank, rows).ToArray();
        Assert.Equal(0, ScrollShiftDetector.DetectFromHashes(allBlank, allBlank));

        // 2. Mostly-blank terminal where text rows are completely rewritten (NOT scrolled) => 0.
        ulong[] prevMostlyBlank = Enumerable.Repeat(blank, rows).ToArray();
        ulong[] nextRewritten = Enumerable.Repeat(blank, rows).ToArray();
        for (int i = 0; i < 4; i++)
        {
            prevMostlyBlank[i] = (ulong)(10 + i);
            nextRewritten[i] = (ulong)(500 + i);
        }
        Assert.Equal(0, ScrollShiftDetector.DetectFromHashes(prevMostlyBlank, nextRewritten));

        // 3. Mostly-blank terminal where those 4 distinct text rows genuinely scrolled UP by +2 => +2.
        ulong[] nextScrolled = Enumerable.Repeat(blank, rows).ToArray();
        nextScrolled[0] = 700;
        nextScrolled[1] = 701;
        for (int i = 0; i < 4; i++)
            nextScrolled[i + 2] = prevMostlyBlank[i];
        Assert.Equal(+2, ScrollShiftDetector.DetectFromHashes(prevMostlyBlank, nextScrolled));

        // 4. Only 1 non-uniform row shifting among blanks (< 2 distinct non-uniform rows) => 0.
        ulong[] prevSingle = Enumerable.Repeat(blank, rows).ToArray();
        ulong[] nextSingle = Enumerable.Repeat(blank, rows).ToArray();
        prevSingle[0] = 42;
        nextSingle[1] = 42;
        Assert.Equal(0, ScrollShiftDetector.DetectFromHashes(prevSingle, nextSingle));

        // 5. Completely unrelated redraw => 0.
        ulong[] screenA = Enumerable.Range(1, rows).Select(i => (ulong)i).ToArray();
        ulong[] screenB = Enumerable.Range(1001, rows).Select(i => (ulong)i).ToArray();
        Assert.Equal(0, ScrollShiftDetector.DetectFromHashes(screenA, screenB));

        // 6. Ambiguous alternating pattern (+1 and -1 tie identically) => 0.
        ulong[] altA = Enumerable.Range(0, rows).Select(i => i % 2 == 0 ? 11UL : 22UL).ToArray();
        ulong[] altB = Enumerable.Range(0, rows).Select(i => i % 2 == 0 ? 22UL : 11UL).ToArray();
        Assert.Equal(0, ScrollShiftDetector.DetectFromHashes(altA, altB));
    }

    [Fact]
    public void TryReconcileServerScrollShift_IgnoresOppositeSignStreamingOutputAndPreventsRunaway()
    {
        var engine = new SmoothScrollEngine();
        const double cellHeight = 20.0;

        // User scrolls UP into scrollback (+3 lines).
        int sent = engine.OnWheelDelta(120, cellHeight, linesPerNotch: 3.0, linesAboveViewport: 500, linesBelowViewport: 0);
        Assert.Equal(3, sent);
        Assert.Equal(3, engine.UnreconciledServerLines);
        double targetBefore = engine.TargetOffsetPx;

        // Live streaming output (e.g., Cursor Agent) shifts rows in the opposite direction (-1, -2, ...).
        // Previously this increased UnreconciledServerLines and VisualOffsetPx toward +infinity while resetting the timeout.
        for (int i = 0; i < 20; i++)
        {
            Assert.False(engine.TryReconcileServerScrollShift(-2, cellHeight));
            Assert.Equal(3, engine.UnreconciledServerLines);
            Assert.Equal(targetBefore, engine.TargetOffsetPx, precision: 6);
        }

        // Larger same-sign shift is capped to UnreconciledServerLines so it never overshoots or flips sign.
        Assert.True(engine.TryReconcileServerScrollShift(+5, cellHeight));
        Assert.Equal(0, engine.UnreconciledServerLines);
        Assert.Equal(0.0, engine.TargetOffsetPx, precision: 6);
    }

    [Fact]
    public void ScrollShiftDetector_ReturnsZeroWhenBothFramesRemainPinnedAtLiveBottom()
    {
        const int rows = 24;
        ulong[] prev = Enumerable.Range(1, rows).Select(i => (ulong)(i * 17)).ToArray();
        ulong[] next = new ulong[rows];
        Array.Copy(prev, 2, next, 0, rows - 2);
        next[rows - 2] = 90001;
        next[rows - 1] = 90002;

        // Both frames are at offset_from_bottom == 0 while live output pushed Revision & Total forward.
        var prevMeta = new Wire.TerminalHistoryViewport { Revision = 10, Top = 1000, Total = 1000 + rows, Cols = 80, Rows = rows };
        var nextMeta = new Wire.TerminalHistoryViewport { Revision = 11, Top = 1002, Total = 1002 + rows, Cols = 80, Rows = rows };

        Assert.Equal(0, ScrollShiftDetector.Detect(prevMeta, nextMeta, prev, next));
    }
}
