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
    public async Task CoalescesSignedDeltasAndCapsEachRequest()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var coalescer = new TerminalScrollCoalescer(ScrollAsync);
        coalescer.Enqueue(1);
        var first = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("up", 1), (first.Direction, first.Lines));

        coalescer.Enqueue(10);
        coalescer.Enqueue(-100);
        coalescer.Enqueue(12);
        Assert.False(_requests.Reader.TryRead(out _));
        first.Completion.SetResult();

        var second = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("down", 60), (second.Direction, second.Lines));
        second.Completion.SetResult();
        var third = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("down", 18), (third.Direction, third.Lines));

        coalescer.Enqueue(-3);
        coalescer.Enqueue(3);
        coalescer.Enqueue(2);
        third.Completion.SetResult();
        var fourth = await _requests.Reader.ReadAsync(timeout.Token);
        Assert.Equal(("up", 2), (fourth.Direction, fourth.Lines));
        fourth.Completion.SetResult();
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
