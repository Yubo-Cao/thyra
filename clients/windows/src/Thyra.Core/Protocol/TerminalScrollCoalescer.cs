using System.Diagnostics;

namespace Thyra.Core.Protocol;

public sealed class TerminalScrollCoalescer(Func<string, int, CancellationToken, Task> scrollAsync) : IDisposable
{
    private const int MaxLinesPerRequest = 60;
    private const int MaxPendingRuns = 64;
    private const int MaxPendingRunLines = 600;

    private readonly object _gate = new();
    private readonly Func<string, int, CancellationToken, Task> _scrollAsync =
        scrollAsync ?? throw new ArgumentNullException(nameof(scrollAsync));
    private CancellationTokenSource? _inFlight;
    private Task? _cancellation;
    private readonly int[] _pending = new int[MaxPendingRuns];
    private int _head;
    private int _count;
    private bool _draining;
    private bool _disposed;

    public void Enqueue(int delta)
    {
        lock (_gate)
        {
            if (_disposed || delta == 0)
                return;

            // Reversals cannot cancel: scrolling is clamped at each end of history.
            int tail = (_head + _count - 1 + MaxPendingRuns) % MaxPendingRuns;
            if (_count > 0 && Math.Sign(_pending[tail]) == Math.Sign(delta))
            {
                _pending[tail] = (int)Math.Clamp((long)_pending[tail] + delta, -MaxPendingRunLines, MaxPendingRunLines);
            }
            else if (_count < MaxPendingRuns)
            {
                _pending[(_head + _count) % MaxPendingRuns] = Math.Clamp(delta, -MaxPendingRunLines, MaxPendingRunLines);
                _count++;
            }

            if (_draining)
                return;

            _draining = true;
            _ = Task.Run(DrainAsync);
        }
    }

    public void Reset()
    {
        lock (_gate)
            ResetPending();
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            ResetPending();
        }
    }

    private void ResetPending()
    {
        _head = _count = 0;
        if (_inFlight is not null)
            _cancellation ??= _inFlight.CancelAsync();
    }

    private async Task DrainAsync()
    {
        while (true)
        {
            int delta;
            CancellationTokenSource request;
            lock (_gate)
            {
                if (_count == 0)
                {
                    _draining = false;
                    return;
                }

                delta = Math.Clamp(_pending[_head], -MaxLinesPerRequest, MaxLinesPerRequest);
                _pending[_head] -= delta;
                if (_pending[_head] == 0)
                {
                    _head = (_head + 1) % MaxPendingRuns;
                    _count--;
                }
                _inFlight = request = new CancellationTokenSource();
            }

            using var requestLifetime = request;
            try
            {
                request.Token.ThrowIfCancellationRequested();
                await _scrollAsync(delta > 0 ? "up" : "down", Math.Abs(delta), request.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (request.IsCancellationRequested)
            {
            }
            catch (Exception ex)
            {
                Debug.WriteLine(ex.Message);
            }

            Task? cancellation;
            lock (_gate)
            {
                _inFlight = null;
                cancellation = _cancellation;
                _cancellation = null;
            }

            if (cancellation is not null)
            {
                try
                {
                    await cancellation.ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    Debug.WriteLine(ex.Message);
                }
            }
        }
    }
}
