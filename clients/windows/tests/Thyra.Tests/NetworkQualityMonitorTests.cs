using Thyra.Core.Protocol;

namespace Thyra.Tests;

public sealed class NetworkQualityMonitorTests
{
    [Fact]
    public void InitialSnapshotIsGoodWithNoSamples()
    {
        var monitor = new NetworkQualityMonitor();
        Assert.Equal(new NetworkQualitySnapshot(NetworkQualityTier.Good, null, null, false, 0), monitor.Snapshot);
    }

    [Fact]
    public void ClampsNegativeRttToZeroAndTracksCompression()
    {
        var monitor = new NetworkQualityMonitor();
        var snapshot = monitor.RecordSample(-25, compressionEnabled: true);

        Assert.Equal(NetworkQualityTier.Excellent, snapshot.Tier);
        Assert.Equal(0, snapshot.RttMs);
        Assert.Equal(0, snapshot.JitterMs);
        Assert.True(snapshot.CompressionEnabled);
        Assert.Equal(0, snapshot.RecommendedMinFrameIntervalMs);
        Assert.Equal(snapshot, monitor.Snapshot);
    }

    [Theory]
    [InlineData(25, NetworkQualityTier.Excellent, 0)]
    [InlineData(59, NetworkQualityTier.Excellent, 0)]
    [InlineData(60, NetworkQualityTier.Good, 0)]
    [InlineData(179, NetworkQualityTier.Good, 0)]
    [InlineData(180, NetworkQualityTier.Weak, 33)]
    [InlineData(279, NetworkQualityTier.Weak, 33)]
    [InlineData(280, NetworkQualityTier.Weak, 50)]
    [InlineData(449, NetworkQualityTier.Weak, 50)]
    [InlineData(450, NetworkQualityTier.Weak, 75)]
    [InlineData(800, NetworkQualityTier.Weak, 75)]
    public void ClassifiesFirstSampleAndRecommendsFrameInterval(
        int rttMs, NetworkQualityTier expectedTier, int expectedIntervalMs)
    {
        var monitor = new NetworkQualityMonitor();
        var snapshot = monitor.RecordSample(rttMs, compressionEnabled: false);

        Assert.Equal(expectedTier, snapshot.Tier);
        Assert.Equal(rttMs, snapshot.RttMs);
        Assert.Equal(0, snapshot.JitterMs);
        Assert.Equal(expectedIntervalMs, snapshot.RecommendedMinFrameIntervalMs);
    }

    [Fact]
    public void SmoothsRttAndJitterWithEwma()
    {
        var monitor = new NetworkQualityMonitor();
        var first = monitor.RecordSample(100, compressionEnabled: true);
        Assert.Equal(100, first.RttMs);
        Assert.Equal(0, first.JitterMs);

        // deviation = |140 - 100| = 40 -> jitter = 0.25 * 40 = 10, srtt = 0.75 * 100 + 0.25 * 140 = 110
        var second = monitor.RecordSample(140, compressionEnabled: true);
        Assert.Equal(110, second.RttMs);
        Assert.Equal(10, second.JitterMs);
        Assert.Equal(NetworkQualityTier.Good, second.Tier);
    }

    [Fact]
    public void AppliesHysteresisBeforeExitingWeakTier()
    {
        var monitor = new NetworkQualityMonitor();
        var weak = monitor.RecordSample(200, compressionEnabled: false);
        Assert.Equal(NetworkQualityTier.Weak, weak.Tier);
        Assert.Equal(33, weak.RecommendedMinFrameIntervalMs);

        // Bring smoothed RTT into the hysteresis band (141..179 ms) with low jitter: must stay Weak.
        NetworkQualitySnapshot current = weak;
        for (int i = 0; i < 12; i++)
            current = monitor.RecordSample(155, compressionEnabled: false);

        Assert.InRange(current.RttMs!.Value, 141, 179);
        Assert.True(current.JitterMs <= 65);
        Assert.Equal(NetworkQualityTier.Weak, current.Tier);
        Assert.Equal(33, current.RecommendedMinFrameIntervalMs);

        // Drop smoothed RTT to <= 140 ms with jitter <= 65 ms: exits Weak back to Good.
        for (int i = 0; i < 20; i++)
            current = monitor.RecordSample(120, compressionEnabled: false);

        Assert.True(current.RttMs <= 140);
        Assert.True(current.JitterMs <= 65);
        Assert.Equal(NetworkQualityTier.Good, current.Tier);
        Assert.Equal(0, current.RecommendedMinFrameIntervalMs);

        // Continue improving below 60 ms / 35 ms jitter: reaches Excellent.
        for (int i = 0; i < 25; i++)
            current = monitor.RecordSample(30, compressionEnabled: false);

        Assert.Equal(NetworkQualityTier.Excellent, current.Tier);
        Assert.Equal(0, current.RecommendedMinFrameIntervalMs);
    }

    [Fact]
    public void EntersWeakTierOnHighJitterAndRecoversWhenStable()
    {
        var monitor = new NetworkQualityMonitor();
        NetworkQualitySnapshot current = monitor.Snapshot;

        // Oscillate between 10 ms and 250 ms: average RTT stays below 180 ms while jitter exceeds 90 ms.
        for (int i = 0; i < 16; i++)
            current = monitor.RecordSample(i % 2 == 0 ? 10 : 250, compressionEnabled: true);

        Assert.True(current.RttMs < 180);
        Assert.True(current.JitterMs >= 90);
        Assert.Equal(NetworkQualityTier.Weak, current.Tier);
        Assert.Equal(33, current.RecommendedMinFrameIntervalMs);

        // Stabilize around 120 ms so jitter decays <= 65 ms.
        for (int i = 0; i < 20; i++)
            current = monitor.RecordSample(120, compressionEnabled: true);

        Assert.Equal(NetworkQualityTier.Good, current.Tier);
        Assert.Equal(0, current.RecommendedMinFrameIntervalMs);
    }

    [Fact]
    public void ResetClearsSamplesAndUpdatesCompressionFlag()
    {
        var monitor = new NetworkQualityMonitor();
        monitor.RecordSample(400, compressionEnabled: true);
        Assert.Equal(NetworkQualityTier.Weak, monitor.Snapshot.Tier);

        var resetWithCompression = monitor.Reset(compressionEnabled: true);
        Assert.Equal(new NetworkQualitySnapshot(NetworkQualityTier.Good, null, null, true, 0), resetWithCompression);
        Assert.Equal(resetWithCompression, monitor.Snapshot);

        var resetDefault = monitor.Reset();
        Assert.Equal(new NetworkQualitySnapshot(NetworkQualityTier.Good, null, null, false, 0), resetDefault);
        Assert.Equal(resetDefault, monitor.Snapshot);
    }

    [Fact]
    public async Task IsThreadSafeUnderConcurrentUpdates()
    {
        var monitor = new NetworkQualityMonitor();
        var tasks = Enumerable.Range(0, 8).Select(worker => Task.Run(() =>
        {
            for (int i = 0; i < 200; i++)
            {
                if (i % 50 == 0)
                    monitor.Reset(worker % 2 == 0);
                else
                    monitor.RecordSample((worker * 37 + i * 13) % 600, worker % 2 == 0);

                var snapshot = monitor.Snapshot;
                if (snapshot.RttMs is int rtt)
                    Assert.True(rtt >= 0);
                if (snapshot.JitterMs is int jitter)
                    Assert.True(jitter >= 0);
                Assert.True(snapshot.RecommendedMinFrameIntervalMs >= 0);
            }
        }));

        await Task.WhenAll(tasks);
    }
}
