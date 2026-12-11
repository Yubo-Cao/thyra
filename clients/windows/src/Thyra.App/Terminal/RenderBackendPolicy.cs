using System.Diagnostics;
using Thyra.Core.Models;

namespace Thyra.App.Terminal;

internal enum RenderBackend { Hardware, Cpu, PowerSaver, GpuFallback }

internal sealed class RenderBackendPolicy
{
    private static readonly TimeSpan RecoveryDelay = TimeSpan.FromSeconds(15);
    private TerminalRenderMode _mode;
    private int _failureCount;
    private int _slowFrames;
    private int _healthyFrames;
    private long? _lastFrameEnd;
    private long _lastFailure;

    public RenderBackend Choose(TerminalRenderMode mode, bool energySaver, long now)
    {
        if (_mode != mode)
        {
            _mode = mode;
            _failureCount = 0;
            ResetTiming();
        }

        if (mode == TerminalRenderMode.Cpu)
            return RenderBackend.Cpu;
        if (mode == TerminalRenderMode.Auto && energySaver)
            return RenderBackend.PowerSaver;
        if (_failureCount >= 2 || (_failureCount == 1 && mode == TerminalRenderMode.Auto &&
            Stopwatch.GetElapsedTime(_lastFailure, now) < RecoveryDelay))
            return RenderBackend.GpuFallback;
        return RenderBackend.Hardware;
    }

    public bool ObserveFrame(long start, TimeSpan elapsed)
    {
        bool continuous = _lastFrameEnd is long last && Stopwatch.GetElapsedTime(last, start) < TimeSpan.FromMilliseconds(250);
        _lastFrameEnd = start + (long)(elapsed.TotalSeconds * Stopwatch.Frequency);
        bool slow = elapsed.TotalMilliseconds > 40;
        _slowFrames = continuous && slow ? _slowFrames + 1 : 0;
        if (_failureCount == 1)
        {
            // Idle time alone cannot make a recovery probe count as healthy.
            _healthyFrames = continuous && !slow ? _healthyFrames + 1 : 0;
            if (_healthyFrames == 60)
                _failureCount = 0;
        }

        return _mode == TerminalRenderMode.Auto && _slowFrames >= 6;
    }

    public void RecordFailure(long now)
    {
        _failureCount++;
        _lastFailure = now;
        ResetTiming();
    }

    public void ResetTiming()
    {
        _slowFrames = 0;
        _healthyFrames = 0;
        _lastFrameEnd = null;
    }

    public static TimeSpan FrameInterval(RenderBackend backend) => backend switch
    {
        RenderBackend.PowerSaver => TimeSpan.FromMilliseconds(33.34),
        RenderBackend.Cpu or RenderBackend.GpuFallback => TimeSpan.FromMilliseconds(16.67),
        _ => TimeSpan.Zero,
    };
}
