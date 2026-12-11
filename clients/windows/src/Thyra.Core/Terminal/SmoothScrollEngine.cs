using System.Diagnostics;

namespace Thyra.Core.Terminal;

/// <summary>
/// C¹-continuous adaptive-velocity pacer shared by <see cref="SmoothScrollEngine"/> and
/// <see cref="TuiRegionSmoothScrollEngine"/>. While discrete scroll arrivals form a stream, the glide speed tracks
/// the measured arrival rate (nudged by how full the remaining buffer is), so consecutive notches play back at a
/// flat velocity instead of an exponential spike-and-crawl per notch. Once the stream stops the speed only ever
/// decreases, and every step is capped at the remaining distance, so the offset can never overshoot its target.
/// </summary>
internal static class AdaptiveScrollPacer
{
    public const double MinSpeedPxPerMs = 0.06;
    public const double EmaAlpha = 0.35;
    public const double MinStreamDtMs = 12.0;
    public const double MaxStreamDtMs = 260.0;
    public const double StreamGraceFactor = 1.45;
    public const double StopTauMs = 48.0;
    public const double SingleTauMs = 55.0;
    public const double BlendTauMs = 18.0;
    public const double InitialSpeedFraction = 0.65;

    public static bool IsStreamActive(bool hasStream, double sinceLastArrivalMs, double avgIntervalMs, double arrivalRatePxPerMs) =>
        hasStream && sinceLastArrivalMs <= avgIntervalMs * StreamGraceFactor && arrivalRatePxPerMs > 0.0;

    public static double DesiredSpeed(
        double remainingPx,
        double cellHeightPx,
        bool streamActive,
        bool hasStream,
        double arrivalRatePxPerMs,
        double avgIntervalMs,
        double sinceLastArrivalMs,
        double currentSpeedPxPerMs,
        double settleTauMs)
    {
        if (streamActive)
        {
            double expectedBuffer = Math.Max(cellHeightPx, arrivalRatePxPerMs * avgIntervalMs);
            double ratio = Math.Clamp(remainingPx / expectedBuffer, 0.7, 2.0);
            double cruise = arrivalRatePxPerMs * (0.85 + 0.15 * ratio);
            // An overdue arrival may mean the stream ended: begin the stop curve while enough buffer remains to
            // decelerate, instead of cruising into the target and halting abruptly.
            return sinceLastArrivalMs > avgIntervalMs
                ? Math.Min(cruise, Math.Max(MinSpeedPxPerMs, remainingPx / StopTauMs))
                : cruise;
        }

        if (hasStream)
        {
            return Math.Min(
                Math.Max(currentSpeedPxPerMs, MinSpeedPxPerMs),
                Math.Max(MinSpeedPxPerMs, remainingPx / StopTauMs));
        }

        return Math.Max(MinSpeedPxPerMs, remainingPx / settleTauMs);
    }

    /// <summary>Blends <paramref name="speedPxPerMs"/> toward the desired speed and returns the distance to move.</summary>
    public static double Advance(ref double speedPxPerMs, double desiredSpeedPxPerMs, double dtMs, double remainingPx)
    {
        if (speedPxPerMs <= 0.0)
            speedPxPerMs = desiredSpeedPxPerMs * InitialSpeedFraction;
        else
            speedPxPerMs += (desiredSpeedPxPerMs - speedPxPerMs) * (1.0 - Math.Exp(-dtMs / BlendTauMs));

        return Math.Min(remainingPx, speedPxPerMs * dtMs);
    }

    public static double UpdateInterval(double avgIntervalMs, double sampleMs, double minMs, double maxMs) =>
        Math.Clamp(avgIntervalMs + (sampleMs - avgIntervalMs) * EmaAlpha, minMs, maxMs);
}

/// <summary>
/// Eases a full-screen TUI's server-side region scroll (see <see cref="TuiScrollRegionShift"/>) so the interior
/// glides while pinned chrome stays put. <see cref="OffsetPx"/> is the vertical pixel offset applied to the
/// CURRENT interior rows: it starts at <c>ShiftLines * cellHeightPx</c>, which places the new rows exactly where
/// the old rows were drawn, and glides to zero under <see cref="AdaptiveScrollPacer"/>. <see cref="ExitingDirection"/>
/// is -1 when rows exit past the region bottom (scrolled up) and +1 when they exit past the region top (scrolled down).
/// </summary>
public sealed class TuiRegionSmoothScrollEngine
{
    public const double SnapEpsilonPx = 0.35;
    public const int MaxOffsetRows = 12;
    public const int RegionEdgeToleranceRows = 2;
    public const double InitialIntervalMs = 80.0;
    public const double MinIntervalMs = 24.0;
    public const double MaxIntervalMs = 180.0;

    private readonly long _ticksPerSecond;
    private long _lastTicks;
    private long _lastShiftTicks;
    private long _lastSampleTicks;
    private double _samplePx;
    private int _streamDirection;
    private double _cellHeightPx;
    private double _speedPxPerMs;
    private double _arrivalRatePxPerMs;
    private double _avgIntervalMs = InitialIntervalMs;
    private bool _hasStream;

    /// <param name="ticksPerSecond">Units of the <c>nowTicks</c> arguments; defaults to <see cref="Stopwatch.Frequency"/>.</param>
    public TuiRegionSmoothScrollEngine(long ticksPerSecond = 0)
    {
        _ticksPerSecond = ticksPerSecond > 0 ? ticksPerSecond : Stopwatch.Frequency;
    }

    public bool Active { get; private set; }
    public int RegionTop { get; private set; }
    public int RegionBottom { get; private set; }
    public double OffsetPx { get; private set; }
    public int ExitingDirection { get; private set; }

    /// <summary>
    /// Applies a detected server shift. Returns true when the shift continues the running animation (same
    /// direction, region edges within <see cref="RegionEdgeToleranceRows"/>), so previously exiting rows stay
    /// adjacent to the newly exiting ones and the established band bounds are kept; false when the animation
    /// restarted from zero. The glide speed is never bumped here; it only follows the measured arrival rate.
    /// </summary>
    public bool OnServerShift(TuiScrollRegionShift shift, double cellHeightPx, long nowTicks)
    {
        if (shift.ShiftLines == 0 || shift.RegionTop < 0 || shift.RegionBottom < shift.RegionTop ||
            !double.IsFinite(cellHeightPx) || cellHeightPx <= 0)
        {
            return false;
        }

        int direction = Math.Sign(shift.ShiftLines);
        bool continuing = Active && ExitingDirection == direction &&
            Math.Abs(RegionTop - shift.RegionTop) <= RegionEdgeToleranceRows &&
            Math.Abs(RegionBottom - shift.RegionBottom) <= RegionEdgeToleranceRows;
        int regionTop = continuing ? RegionTop : shift.RegionTop;
        int regionBottom = continuing ? RegionBottom : shift.RegionBottom;
        double limit = Math.Min(regionBottom - regionTop + 1, MaxOffsetRows) * cellHeightPx;
        double start = continuing ? OffsetPx : 0.0;

        NoteArrival(direction, continuing || !Active, Math.Abs(shift.ShiftLines) * cellHeightPx, nowTicks);

        OffsetPx = Math.Clamp(start + shift.ShiftLines * cellHeightPx, -limit, limit);
        RegionTop = regionTop;
        RegionBottom = regionBottom;
        ExitingDirection = direction;
        _cellHeightPx = cellHeightPx;
        // A continuing glide keeps its frame clock so the time since the last Tick is not dropped.
        if (!continuing)
            _lastTicks = nowTicks;
        Active = Math.Abs(OffsetPx) >= SnapEpsilonPx;
        if (!Active)
            Reset();
        return continuing && Active;
    }

    /// <summary>Advances the adaptive-velocity glide toward zero. Returns whether the animation is still running.</summary>
    public bool Tick(long nowTicks)
    {
        if (!Active)
            return false;

        double dtMs = ElapsedMs(_lastTicks, nowTicks);
        _lastTicks = nowTicks;
        double remaining = Math.Abs(OffsetPx);
        double sinceShiftMs = ElapsedMs(_lastShiftTicks, nowTicks);
        bool streamActive = AdaptiveScrollPacer.IsStreamActive(_hasStream, sinceShiftMs, _avgIntervalMs, _arrivalRatePxPerMs);
        double desired = AdaptiveScrollPacer.DesiredSpeed(
            remaining, _cellHeightPx, streamActive, _hasStream, _arrivalRatePxPerMs, _avgIntervalMs, sinceShiftMs,
            _speedPxPerMs, AdaptiveScrollPacer.SingleTauMs);
        double move = AdaptiveScrollPacer.Advance(ref _speedPxPerMs, desired, dtMs, remaining);
        OffsetPx -= Math.Sign(OffsetPx) * move;

        if (Math.Abs(OffsetPx) < SnapEpsilonPx)
        {
            ClearAnimation();
            if (!streamActive)
                _speedPxPerMs = 0.0;
        }
        return Active;
    }

    public void Reset()
    {
        ClearAnimation();
        _lastTicks = 0;
        _lastShiftTicks = 0;
        _lastSampleTicks = 0;
        _samplePx = 0.0;
        _streamDirection = 0;
        _speedPxPerMs = 0.0;
        _arrivalRatePxPerMs = 0.0;
        _avgIntervalMs = InitialIntervalMs;
        _hasStream = false;
    }

    private void NoteArrival(int direction, bool sameAnimation, double shiftPx, long nowTicks)
    {
        double sampleDtMs = ElapsedMs(_lastSampleTicks, nowTicks);
        bool sameStream = sameAnimation && _streamDirection == direction && nowTicks >= _lastSampleTicks;
        _lastShiftTicks = nowTicks;
        _streamDirection = direction;

        if (sameStream && sampleDtMs < AdaptiveScrollPacer.MinStreamDtMs)
        {
            _samplePx += shiftPx;
            return;
        }

        if (sameStream && sampleDtMs <= AdaptiveScrollPacer.MaxStreamDtMs)
        {
            double rate = (_samplePx + shiftPx) / sampleDtMs;
            _avgIntervalMs = AdaptiveScrollPacer.UpdateInterval(_avgIntervalMs, sampleDtMs, MinIntervalMs, MaxIntervalMs);
            _arrivalRatePxPerMs = _hasStream
                ? _arrivalRatePxPerMs + (rate - _arrivalRatePxPerMs) * AdaptiveScrollPacer.EmaAlpha
                : rate;
            _hasStream = true;
        }
        else
        {
            _speedPxPerMs = 0.0;
            _hasStream = false;
            _arrivalRatePxPerMs = 0.0;
            _avgIntervalMs = InitialIntervalMs;
        }

        _samplePx = 0.0;
        _lastSampleTicks = nowTicks;
    }

    private void ClearAnimation()
    {
        Active = false;
        OffsetPx = 0.0;
        RegionTop = 0;
        RegionBottom = 0;
        ExitingDirection = 0;
    }

    private double ElapsedMs(long fromTicks, long toTicks) => Math.Max(0, toTicks - fromTicks) * 1000.0 / _ticksPerSecond;
}

/// <summary>
/// Frame-rate-independent sub-pixel smooth scroll physics engine (60 / 120 / 144 / 240 Hz).
/// Positive offsets shift the viewport UP toward older scrollback history (screen rows move DOWN,
/// revealing rows -1, -2, ... at the top edge). Negative offsets shift DOWN toward newer lines.
/// Precision-touchpad deltas track the finger 1:1 (the OS already supplies inertia); stepped wheel notches
/// glide under <see cref="AdaptiveScrollPacer"/> with zero overshoot.
/// </summary>
public sealed class SmoothScrollEngine
{
    public const double WheelTauSeconds = 0.055;
    public const double SnapTauSeconds = 0.036;
    public const double DecayTauSeconds = 0.065;
    public const double ReconcileTimeoutSeconds = 0.55;
    public const double SnapEpsilonPx = 0.20;
    public const double MinDtSeconds = 0.001;
    public const double MaxDtSeconds = 0.050;
    public const double PrecisionStickyMs = 500.0;
    public const double InitialWheelIntervalMs = 95.0;
    public const double MinWheelIntervalMs = 30.0;
    public const double MaxWheelIntervalMs = 180.0;

    private const int WheelNotch = 120;
    private const double LineStepEpsilon = 1e-6;
    private const int MaxClampLines = 1_000_000;

    private readonly Lock _gate = new();
    private readonly Func<long> _clock;
    private readonly long _ticksPerSecond;
    private double _visualOffsetPx;
    private double _targetOffsetPx;
    private double _pendingServerLines;
    private int _unreconciledServerLines;
    private double _timeSinceLastWheel;
    private double _settleTauMs = WheelTauSeconds * 1000.0;
    private bool _isAnimating;

    private int _motionSign;
    private double _wheelSpeedPxPerMs;
    private double _wheelArrivalRatePxPerMs;
    private double _wheelAvgIntervalMs = InitialWheelIntervalMs;
    private double _sinceLastWheelMs = double.PositiveInfinity;
    private long _lastWheelTicks;
    private bool _hasWheelStream;
    private int _wheelSign;
    private bool _hasWheelSample;
    private long _lastWheelSampleTicks;
    private double _wheelSamplePx;
    private bool _precisionMode;
    private long _lastPrecisionTicks;

    /// <param name="clock">Timestamp source for wheel events; defaults to <see cref="Stopwatch.GetTimestamp"/>.</param>
    /// <param name="ticksPerSecond">Units of <paramref name="clock"/>; defaults to <see cref="Stopwatch.Frequency"/>.</param>
    public SmoothScrollEngine(Func<long>? clock = null, long ticksPerSecond = 0)
    {
        _clock = clock ?? Stopwatch.GetTimestamp;
        _ticksPerSecond = ticksPerSecond > 0 ? ticksPerSecond : Stopwatch.Frequency;
    }

    public double VisualOffsetPx
    {
        get { lock (_gate) return _visualOffsetPx; }
    }

    public double TargetOffsetPx
    {
        get { lock (_gate) return _targetOffsetPx; }
    }

    public bool IsAnimating
    {
        get { lock (_gate) return _isAnimating; }
    }

    public double PendingServerLines
    {
        get { lock (_gate) return _pendingServerLines; }
    }

    public int UnreconciledServerLines
    {
        get { lock (_gate) return _unreconciledServerLines; }
    }

    /// <summary>
    /// Processes a raw Windows mouse-wheel or precision-touchpad delta (120 = one standard detent).
    /// Returns the signed integer number of lines to send immediately to the server
    /// (positive = scroll up into history, negative = scroll down toward live bottom),
    /// retaining any fractional sub-line remainder so half-line scrolls rest accurately.
    /// </summary>
    public int OnWheelDelta(
        int rawMouseWheelDelta,
        double cellHeightPx,
        double linesPerNotch = 3.0,
        int linesAboveViewport = int.MaxValue,
        int linesBelowViewport = int.MaxValue)
    {
        if (rawMouseWheelDelta == 0 ||
            !double.IsFinite(cellHeightPx) || cellHeightPx <= 0 ||
            !double.IsFinite(linesPerNotch) || linesPerNotch <= 0)
        {
            return 0;
        }

        int clampedAbove = Math.Max(0, linesAboveViewport);
        int clampedBelow = Math.Max(0, linesBelowViewport);

        double deltaLines = (rawMouseWheelDelta / 120.0) * linesPerNotch;
        double deltaPx = deltaLines * cellHeightPx;

        double maxUpPx = clampedAbove >= MaxClampLines ? double.PositiveInfinity : clampedAbove * cellHeightPx;
        double maxDownPx = clampedBelow >= MaxClampLines ? double.PositiveInfinity : clampedBelow * cellHeightPx;

        long now = _clock();

        lock (_gate)
        {
            bool precision = ClassifyPrecisionLocked(rawMouseWheelDelta, now);
            _timeSinceLastWheel = 0.0;
            _sinceLastWheelMs = 0.0;
            _lastWheelTicks = now;

            double clampedStart = Math.Clamp(_targetOffsetPx, -maxDownPx, maxUpPx);
            double clampedEnd = Math.Clamp(clampedStart + deltaPx, -maxDownPx, maxUpPx);
            double appliedDeltaLines = (clampedEnd - clampedStart) / cellHeightPx;
            _targetOffsetPx = clampedEnd;

            if (precision)
            {
                _visualOffsetPx = _targetOffsetPx;
                StopMotionLocked();
            }
            else
            {
                _settleTauMs = WheelTauSeconds * 1000.0;
                NoteSteppedNotchLocked(Math.Sign(rawMouseWheelDelta), Math.Abs(clampedEnd - clampedStart), now);
            }

            _pendingServerLines += appliedDeltaLines;

            int linesToSend = 0;
            if (_pendingServerLines >= 1.0 - LineStepEpsilon)
            {
                linesToSend = (int)Math.Floor(_pendingServerLines + LineStepEpsilon);
                if (linesToSend > clampedAbove)
                    linesToSend = clampedAbove;
                _pendingServerLines -= linesToSend;
                if (Math.Abs(_pendingServerLines) < LineStepEpsilon)
                    _pendingServerLines = 0.0;
            }
            else if (_pendingServerLines <= -(1.0 - LineStepEpsilon))
            {
                linesToSend = -(int)Math.Floor(-_pendingServerLines + LineStepEpsilon);
                if (-linesToSend > clampedBelow)
                    linesToSend = -clampedBelow;
                _pendingServerLines -= linesToSend;
                if (Math.Abs(_pendingServerLines) < LineStepEpsilon)
                    _pendingServerLines = 0.0;
            }

            _unreconciledServerLines += linesToSend;
            _isAnimating = NeedsAnimationLocked(cellHeightPx, clampedAbove == 0, clampedBelow == 0);
            return linesToSend;
        }
    }

    /// <summary>
    /// Reconciles a server-reported viewport shift (positive = server scrolled UP into older history,
    /// negative = server scrolled DOWN toward live bottom) with ZERO visual pixel jump.
    /// </summary>
    public void OnServerScrollShift(int deltaRows, double cellHeightPx)
    {
        if (deltaRows == 0 || !double.IsFinite(cellHeightPx) || cellHeightPx <= 0)
            return;

        lock (_gate)
        {
            ApplyServerShiftLocked(deltaRows, cellHeightPx);
        }
    }

    /// <summary>
    /// Reconciles a server shift only when this engine has outstanding client-initiated scroll lines in the
    /// same direction, preventing unrelated live terminal output (which shifts opposite to a scroll-up) or
    /// JumpToLiveBottom jumps from introducing bogus offset or causing runaway drift.
    /// </summary>
    public bool TryReconcileServerScrollShift(int deltaRows, double cellHeightPx)
    {
        if (deltaRows == 0 || !double.IsFinite(cellHeightPx) || cellHeightPx <= 0)
            return false;

        lock (_gate)
        {
            if (_unreconciledServerLines == 0)
                return false;

            if (Math.Sign(deltaRows) != Math.Sign(_unreconciledServerLines))
                return false;

            int maxExpected = Math.Max(64, Math.Abs(_unreconciledServerLines) * 2);
            if (Math.Abs(deltaRows) > maxExpected)
                return false;

            int applied = Math.Sign(deltaRows) * Math.Min(Math.Abs(deltaRows), Math.Abs(_unreconciledServerLines));
            ApplyServerShiftLocked(applied, cellHeightPx);
            return true;
        }
    }

    /// <summary>
    /// Advances the smooth-scroll interpolation by <paramref name="dtSeconds"/> (clamped to [1ms, 50ms]).
    /// Holds sub-line resting offsets steady; decays un-reconciled integer lines after 0.55s without a server shift.
    /// </summary>
    public double Step(
        double dtSeconds,
        double cellHeightPx,
        bool atTopBoundary = false,
        bool atBottomBoundary = false)
    {
        if (!double.IsFinite(dtSeconds) || dtSeconds <= 0 ||
            !double.IsFinite(cellHeightPx) || cellHeightPx <= 0)
        {
            lock (_gate)
                return _visualOffsetPx;
        }

        double dt = Math.Clamp(dtSeconds, MinDtSeconds, MaxDtSeconds);
        double dtMs = dt * 1000.0;
        long now = _clock();

        lock (_gate)
        {
            _timeSinceLastWheel += dt;
            _sinceLastWheelMs = ElapsedMs(_lastWheelTicks, now);

            if ((_targetOffsetPx > 0.0 && atTopBoundary) || (_targetOffsetPx < 0.0 && atBottomBoundary))
            {
                _targetOffsetPx = 0.0;
                _pendingServerLines = 0.0;
                _unreconciledServerLines = 0;
                BeginSettleLocked(DecayTauSeconds);
            }
            else if (Math.Abs(_targetOffsetPx) >= cellHeightPx - LineStepEpsilon &&
                     _timeSinceLastWheel >= ReconcileTimeoutSeconds)
            {
                double lines = _targetOffsetPx / cellHeightPx;
                double wholeLines = lines >= 0.0
                    ? Math.Floor(lines + LineStepEpsilon)
                    : Math.Ceiling(lines - LineStepEpsilon);
                double remainderPx = _targetOffsetPx - wholeLines * cellHeightPx;
                if ((remainderPx > 0.0 && atTopBoundary) ||
                    (remainderPx < 0.0 && atBottomBoundary) ||
                    Math.Abs(remainderPx) < SnapEpsilonPx)
                {
                    remainderPx = 0.0;
                }

                _targetOffsetPx = remainderPx;
                _pendingServerLines = remainderPx / cellHeightPx;
                _unreconciledServerLines = 0;
                BeginSettleLocked(DecayTauSeconds);
            }

            AdvanceGlideLocked(dtMs, cellHeightPx);

            _isAnimating = NeedsAnimationLocked(cellHeightPx, atTopBoundary, atBottomBoundary);
            return _visualOffsetPx;
        }
    }

    public void SnapToZero(bool animate = true)
    {
        lock (_gate)
        {
            _targetOffsetPx = 0.0;
            _pendingServerLines = 0.0;
            _unreconciledServerLines = 0;
            _timeSinceLastWheel = 0.0;
            if (!animate || Math.Abs(_visualOffsetPx) < SnapEpsilonPx)
            {
                _visualOffsetPx = 0.0;
                StopMotionLocked();
                _isAnimating = false;
            }
            else
            {
                BeginSettleLocked(SnapTauSeconds);
                _isAnimating = true;
            }
        }
    }

    public void Reset()
    {
        lock (_gate)
        {
            _visualOffsetPx = 0.0;
            _targetOffsetPx = 0.0;
            _pendingServerLines = 0.0;
            _unreconciledServerLines = 0;
            _timeSinceLastWheel = 0.0;
            _settleTauMs = WheelTauSeconds * 1000.0;
            _isAnimating = false;
            StopMotionLocked();
            _wheelAvgIntervalMs = InitialWheelIntervalMs;
            _sinceLastWheelMs = double.PositiveInfinity;
            _precisionMode = false;
        }
    }

    private void AdvanceGlideLocked(double dtMs, double cellHeightPx)
    {
        double diff = _targetOffsetPx - _visualOffsetPx;
        double remaining = Math.Abs(diff);
        bool streamActive = AdaptiveScrollPacer.IsStreamActive(
            _hasWheelStream, _sinceLastWheelMs, _wheelAvgIntervalMs, _wheelArrivalRatePxPerMs);

        if (remaining < SnapEpsilonPx)
        {
            _visualOffsetPx = _targetOffsetPx;
            if (!streamActive)
            {
                _wheelSpeedPxPerMs = 0.0;
                _motionSign = 0;
            }
            return;
        }

        int sign = Math.Sign(diff);
        if (_motionSign != 0 && sign != _motionSign)
        {
            ResetWheelStreamLocked();
            streamActive = false;
        }
        _motionSign = sign;

        double desired = AdaptiveScrollPacer.DesiredSpeed(
            remaining, cellHeightPx, streamActive, _hasWheelStream, _wheelArrivalRatePxPerMs, _wheelAvgIntervalMs,
            _sinceLastWheelMs, _wheelSpeedPxPerMs, _settleTauMs);
        double move = AdaptiveScrollPacer.Advance(ref _wheelSpeedPxPerMs, desired, dtMs, remaining);
        _visualOffsetPx += sign * move;
        if (Math.Abs(_targetOffsetPx - _visualOffsetPx) < SnapEpsilonPx)
            _visualOffsetPx = _targetOffsetPx;
    }

    /// <summary>
    /// Sub-detent deltas are precision-touchpad input. Precision stays sticky for <see cref="PrecisionStickyMs"/>
    /// after the last precision event so fast flicks (which report large deltas) never fall back to the wheel
    /// glide mid-gesture, and afterwards only an exact multiple of a detent leaves precision mode.
    /// </summary>
    private bool ClassifyPrecisionLocked(int rawMouseWheelDelta, long now)
    {
        long magnitude = Math.Abs((long)rawMouseWheelDelta);
        bool precision = magnitude < WheelNotch ||
            (_precisionMode &&
             (ElapsedMs(_lastPrecisionTicks, now) <= PrecisionStickyMs || magnitude % WheelNotch != 0));
        _precisionMode = precision;
        if (precision)
            _lastPrecisionTicks = now;
        return precision;
    }

    private void NoteSteppedNotchLocked(int sign, double appliedPx, long now)
    {
        if (appliedPx <= 0.0)
            return;

        if (_hasWheelSample && sign != _wheelSign)
            ResetWheelStreamLocked();

        bool sameDirection = _hasWheelSample && sign == _wheelSign && now >= _lastWheelSampleTicks;
        double dtMs = ElapsedMs(_lastWheelSampleTicks, now);
        _wheelSign = sign;
        _hasWheelSample = true;

        if (sameDirection && dtMs < AdaptiveScrollPacer.MinStreamDtMs)
        {
            _wheelSamplePx += appliedPx;
            return;
        }

        if (sameDirection && dtMs <= AdaptiveScrollPacer.MaxStreamDtMs)
        {
            double rate = (_wheelSamplePx + appliedPx) / dtMs;
            _wheelAvgIntervalMs = AdaptiveScrollPacer.UpdateInterval(
                _wheelAvgIntervalMs, dtMs, MinWheelIntervalMs, MaxWheelIntervalMs);
            _wheelArrivalRatePxPerMs = _hasWheelStream
                ? _wheelArrivalRatePxPerMs + (rate - _wheelArrivalRatePxPerMs) * AdaptiveScrollPacer.EmaAlpha
                : rate;
            _hasWheelStream = true;
        }
        else
        {
            _hasWheelStream = false;
            _wheelArrivalRatePxPerMs = 0.0;
        }

        _wheelSamplePx = 0.0;
        _lastWheelSampleTicks = now;
    }

    private void BeginSettleLocked(double tauSeconds)
    {
        _settleTauMs = tauSeconds * 1000.0;
        _hasWheelStream = false;
        _wheelArrivalRatePxPerMs = 0.0;
    }

    private void ResetWheelStreamLocked()
    {
        _wheelSpeedPxPerMs = 0.0;
        _hasWheelStream = false;
        _wheelArrivalRatePxPerMs = 0.0;
    }

    private void StopMotionLocked()
    {
        ResetWheelStreamLocked();
        _motionSign = 0;
        _hasWheelSample = false;
        _wheelSamplePx = 0.0;
    }

    private double ElapsedMs(long fromTicks, long toTicks) => Math.Max(0, toTicks - fromTicks) * 1000.0 / _ticksPerSecond;

    private void ApplyServerShiftLocked(int deltaRows, double cellHeightPx)
    {
        double shiftPx = deltaRows * cellHeightPx;
        _visualOffsetPx -= shiftPx;
        _targetOffsetPx -= shiftPx;
        _unreconciledServerLines -= deltaRows;
        _timeSinceLastWheel = 0.0;

        if (Math.Abs(_targetOffsetPx) < SnapEpsilonPx && Math.Abs(_pendingServerLines) < LineStepEpsilon)
            _targetOffsetPx = 0.0;

        if (Math.Abs(_targetOffsetPx - _visualOffsetPx) < SnapEpsilonPx)
            _visualOffsetPx = _targetOffsetPx;

        _isAnimating = NeedsAnimationLocked(cellHeightPx, atTopBoundary: false, atBottomBoundary: false);
    }

    private bool NeedsAnimationLocked(double cellHeightPx, bool atTopBoundary, bool atBottomBoundary)
    {
        if (Math.Abs(_targetOffsetPx - _visualOffsetPx) >= SnapEpsilonPx)
            return true;

        if ((_targetOffsetPx > 0.0 && atTopBoundary) || (_targetOffsetPx < 0.0 && atBottomBoundary))
            return true;

        if (cellHeightPx > 0.0 && Math.Abs(_targetOffsetPx) >= cellHeightPx - LineStepEpsilon)
            return true;

        return false;
    }
}
