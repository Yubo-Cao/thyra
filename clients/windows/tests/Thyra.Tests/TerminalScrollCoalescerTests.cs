using System.Threading.Channels;
using Thyra.Core.Protocol;

namespace Thyra.Tests;

public sealed class TerminalScrollCoalescerTests
{
    private sealed record Scroll(string Direction, int Lines, CancellationToken Token)
    {
        public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private readonly Channel<Scroll> _requests = Channel.CreateUnbounded<Scroll>();

    [Fact]
    public async Task DispatchesOneLineIncrementalScrollsImmediatelyAndIgnoresZero()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var coalescer = new TerminalScrollCoalescer(ScrollAsync);

        coalescer.Enqueue(0);
        Assert.False(_requests.Reader.TryRead(out _));

        coalescer.Enqueue(1);
        var up = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("up", 1), (up.Direction, up.Lines));
        up.Completion.SetResult();

        coalescer.Enqueue(-1);
        var down = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("down", 1), (down.Direction, down.Lines));
        down.Completion.SetResult();
    }

    [Fact]
    public async Task CoalescesAdjacentDeltasAndPreservesReversals()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var coalescer = new TerminalScrollCoalescer(ScrollAsync);
        coalescer.Enqueue(1);
        var first = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("up", 1), (first.Direction, first.Lines));

        coalescer.Enqueue(10);
        coalescer.Enqueue(12);
        coalescer.Enqueue(-100);
        coalescer.Enqueue(3);
        Assert.False(_requests.Reader.TryRead(out _));
        first.Completion.SetResult();

        foreach (var expected in new[] { ("up", 22), ("down", 60), ("down", 40), ("up", 3) })
        {
            var request = await _requests.Reader.ReadAsync(timeout.Token);
            Assert.Equal(expected, (request.Direction, request.Lines));
            request.Completion.SetResult();
        }
    }

    [Fact]
    public async Task CoalescesIntoRemainingChunkAndClampsExtremeDeltas()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var coalescer = new TerminalScrollCoalescer(ScrollAsync);

        coalescer.Enqueue(100);
        var first = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("up", 60), (first.Direction, first.Lines));

        // Merge additional same-direction scrolls into the remaining 40-line run.
        coalescer.Enqueue(5);
        coalescer.Enqueue(10);
        first.Completion.SetResult();

        var second = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("up", 55), (second.Direction, second.Lines));
        second.Completion.SetResult();

        // Extreme delta is clamped to 600 lines (10 x 60).
        coalescer.Enqueue(int.MinValue);
        int totalDown = 0;
        for (int i = 0; i < 10; i++)
        {
            var chunk = await _requests.Reader.ReadAsync(timeout.Token);
            Assert.Equal(("down", 60), (chunk.Direction, chunk.Lines));
            totalDown += chunk.Lines;
            chunk.Completion.SetResult();
        }

        Assert.Equal(600, totalDown);
        using var quiet = new CancellationTokenSource(TimeSpan.FromMilliseconds(50));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => _requests.Reader.ReadAsync(quiet.Token).AsTask());
    }

    [Fact]
    public async Task ResetCancelsTheActiveCallAndDiscardsOldDeltas()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var coalescer = new TerminalScrollCoalescer(ScrollAsync);
        coalescer.Enqueue(5);
        var first = await _requests.Reader.ReadAsync(timeout.Token);
        coalescer.Enqueue(20);

        coalescer.Reset();
        Assert.True(first.Token.IsCancellationRequested);
        coalescer.Enqueue(-4);
        Assert.False(_requests.Reader.TryRead(out _));
        first.Completion.SetCanceled(first.Token);

        var next = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("down", 4), (next.Direction, next.Lines));
        Assert.False(next.Token.IsCancellationRequested);
        next.Completion.SetResult();
    }

    [Fact]
    public async Task RecoversAfterSynchronousAndAsynchronousErrors()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var attempts = Channel.CreateUnbounded<int>();
        using var coalescer = new TerminalScrollCoalescer((direction, lines, token) =>
        {
            attempts.Writer.TryWrite(lines);
            return lines switch
            {
                1 => throw new IOException("Synchronous failure"),
                2 => Task.FromException(new IOException("Asynchronous failure")),
                _ => ScrollAsync(direction, lines, token),
            };
        });

        foreach (var lines in new[] { 1, 2, 3 })
        {
            coalescer.Enqueue(lines);
            Assert.Equal(lines, await attempts.Reader.ReadAsync(timeout.Token));
        }
        var successful = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(3, successful.Lines);
        successful.Completion.SetResult();
    }

    [Fact]
    public async Task DisposeCancelsActiveCallAndIgnoresEnqueues()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var coalescer = new TerminalScrollCoalescer(ScrollAsync);
        coalescer.Enqueue(1);
        var first = await _requests.Reader.ReadAsync(timeout.Token);
        coalescer.Enqueue(3);

        coalescer.Dispose();
        Assert.True(first.Token.IsCancellationRequested);
        first.Completion.SetResult();
        coalescer.Enqueue(4);

        using var quiet = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => _requests.Reader.ReadAsync(quiet.Token).AsTask());
    }

    private Task ScrollAsync(string direction, int lines, CancellationToken token)
    {
        var scroll = new Scroll(direction, lines, token);
        _requests.Writer.TryWrite(scroll);
        return scroll.Completion.Task;
    }
}
