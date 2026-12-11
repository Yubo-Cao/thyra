using System.Diagnostics;

namespace Thyra.Core.Protocol;

public sealed class TerminalScrollCoalescer(Func<string, int, CancellationToken, Task> scrollAsync) : IDisposable
{
    private const int MaxLinesPerRequest = 60;

    private readonly object _gate = new();
    private readonly Func<string, int, CancellationToken, Task> _scrollAsync =
        scrollAsync ?? throw new ArgumentNullException(nameof(scrollAsync));
    private CancellationTokenSource? _inFlight;
    private Task? _cancellation;
    private long _pending;
    private bool _draining;
    private bool _disposed;

    public void Enqueue(int delta)
    {
        lock (_gate)
        {
            if (_disposed || delta == 0)
                return;

            _pending += delta;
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
        _pending = 0;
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
                if (_pending == 0)
                {
                    _draining = false;
                    return;
                }

                delta = (int)Math.Clamp(_pending, -MaxLinesPerRequest, MaxLinesPerRequest);
                _pending -= delta;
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
