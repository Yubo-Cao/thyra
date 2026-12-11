namespace Thyra.Core.Protocol;

public sealed class NetworkQualityMonitor
{
    private const double RttAlpha = 0.25;
    private const double JitterBeta = 0.25;
    private const int ExcellentRttThresholdMs = 60;
    private const int ExcellentJitterThresholdMs = 35;
    private const int WeakEnterRttThresholdMs = 180;
    private const int WeakEnterJitterThresholdMs = 90;
    private const int WeakExitRttThresholdMs = 140;
    private const int WeakExitJitterThresholdMs = 65;

    private readonly object _gate = new();
    private bool _hasSample;
    private double _smoothedRtt;
    private double _jitter;
    private NetworkQualityTier _tier = NetworkQualityTier.Good;
    private NetworkQualitySnapshot _snapshot = new(NetworkQualityTier.Good, null, null, false, 0);

    public NetworkQualitySnapshot Snapshot => Volatile.Read(ref _snapshot);

    public NetworkQualitySnapshot RecordSample(int rttMs, bool compressionEnabled)
    {
        var sample = Math.Max(0, rttMs);
        lock (_gate)
        {
            if (!_hasSample)
            {
                _smoothedRtt = sample;
                _jitter = 0.0;
                _hasSample = true;
            }
            else
            {
                var deviation = Math.Abs(sample - _smoothedRtt);
                _jitter = (1.0 - JitterBeta) * _jitter + JitterBeta * deviation;
                _smoothedRtt = (1.0 - RttAlpha) * _smoothedRtt + RttAlpha * sample;
            }

            var roundedRtt = (int)Math.Round(_smoothedRtt, MidpointRounding.AwayFromZero);
            var roundedJitter = (int)Math.Round(_jitter, MidpointRounding.AwayFromZero);
            _tier = Classify(_tier, roundedRtt, roundedJitter);
            var recommendedInterval = RecommendFrameInterval(_tier, roundedRtt);
            var snapshot = new NetworkQualitySnapshot(
                _tier, roundedRtt, roundedJitter, compressionEnabled, recommendedInterval);
            Volatile.Write(ref _snapshot, snapshot);
            return snapshot;
        }
    }

    public NetworkQualitySnapshot Reset(bool compressionEnabled = false)
    {
        lock (_gate)
        {
            _hasSample = false;
            _smoothedRtt = 0.0;
            _jitter = 0.0;
            _tier = NetworkQualityTier.Good;
            var snapshot = new NetworkQualitySnapshot(NetworkQualityTier.Good, null, null, compressionEnabled, 0);
            Volatile.Write(ref _snapshot, snapshot);
            return snapshot;
        }
    }

    private static NetworkQualityTier Classify(NetworkQualityTier current, int rttMs, int jitterMs)
    {
        if (current == NetworkQualityTier.Weak)
        {
            if (rttMs <= WeakExitRttThresholdMs && jitterMs <= WeakExitJitterThresholdMs)
                return rttMs < ExcellentRttThresholdMs && jitterMs < ExcellentJitterThresholdMs
                    ? NetworkQualityTier.Excellent
                    : NetworkQualityTier.Good;

            return NetworkQualityTier.Weak;
        }

        if (rttMs >= WeakEnterRttThresholdMs || jitterMs >= WeakEnterJitterThresholdMs)
            return NetworkQualityTier.Weak;

        return rttMs < ExcellentRttThresholdMs && jitterMs < ExcellentJitterThresholdMs
            ? NetworkQualityTier.Excellent
            : NetworkQualityTier.Good;
    }

    private static int RecommendFrameInterval(NetworkQualityTier tier, int rttMs)
    {
        if (tier != NetworkQualityTier.Weak)
            return 0;

        if (rttMs < 280)
            return 33;
        if (rttMs < 450)
            return 50;
        return 75;
    }
}
