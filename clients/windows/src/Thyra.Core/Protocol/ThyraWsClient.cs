using System.Buffers;
using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Thyra.Core.Services;
using Thyra.Core.Themes;

namespace Thyra.Core.Protocol;

public sealed class ThyraWsClient : IAsyncDisposable
{
    private static readonly TimeSpan ConnectTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan HeartbeatInterval = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan HeartbeatTimeout = TimeSpan.FromSeconds(6);
    private static readonly HttpMessageInvoker WebSocketHttp = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
    });

    private static readonly JsonSerializerOptions WireOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
    };

    private const int SocketBufferSize = 64 * 1024;
    internal const int MaxMessageSize = 16 * 1024 * 1024;
    internal const int MaxPipelinedReplies = 512;
    private const int MaxQueuedInputs = 256;
    private const int MaxQueuedInputBytes = 8 * 1024 * 1024;

    private readonly record struct TerminalWrite(string? Id, byte[]? Data = null, long? Seq = null, bool Resync = false);

    private readonly record struct Request(
        long Id, string Method, string? ConnectionId, int? Generation, object? Params, TerminalWrite Terminal = default);

    private sealed record TerminalDetach(string TerminalId);

    private readonly record struct PendingRequest(
        string Method, string? ConnectionId, int? Generation, string? DetachedTerminalId,
        TaskCompletionSource<JsonElement>? Reply, long SentAt);

    // Accessed only by the receive loop.
    private sealed class FrameScope(int generation)
    {
        public int Generation { get; } = generation;
        public TerminalFrameAssembler Assembler { get; } = new();
        public Dictionary<string, long> ResyncSent { get; } = new(StringComparer.Ordinal);

        public void Clear(string terminalId)
        {
            Assembler.Clear(terminalId);
            ResyncSent.Remove(terminalId);
        }
    }

    private sealed class Transport
    {
        private readonly Dictionary<long, PendingRequest> _pending = new();
        private int _pipelinedReplies;
        private int _queuedInputs;
        private long _queuedInputBytes;
        private IOException? _disconnectError;
        public volatile bool IsStopping;

        public Transport(ClientWebSocket socket, CancellationToken token)
        {
            Socket = socket;
            Token = token;
            Writer = new(SendBuffer);
        }

        public ClientWebSocket Socket { get; }
        public CancellationToken Token { get; }
        // All writers use the async queue and hold the gate only until the socket write completes.
        public SemaphoreSlim SendGate { get; } = new(1);
        public ArrayBufferWriter<byte> SendBuffer { get; set; } = new();
        public Utf8JsonWriter Writer { get; }
        public ConcurrentDictionary<string, int> Generations { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, FrameScope> Frames { get; } = new(StringComparer.Ordinal);

        public void ClearFrame(string connectionId, int generation, string terminalId)
        {
            if (Frames.TryGetValue(connectionId, out var scope) && scope.Generation == generation)
                scope.Clear(terminalId);
        }
        public bool NotifyFrameAck { get; set; }
        public bool RequiresReplyGeneration { get; set; }

        public int PendingCount
        {
            get { lock (_pending) return _pending.Count; }
        }

        public bool IsStale(string? connectionId, int? generation) =>
            connectionId is not null && Generations.TryGetValue(connectionId, out var current) && generation < current;

        public IOException Disconnected(Exception? cause = null) =>
            new("Thyra's WebSocket disconnected.", Volatile.Read(ref _disconnectError)?.InnerException ?? cause);

        public bool Track(Request request, TaskCompletionSource<JsonElement>? reply)
        {
            lock (_pending)
            {
                if (_disconnectError is not null)
                    throw Disconnected();
                if (IsStale(request.ConnectionId, request.Generation))
                {
                    if (request.Id == 0)
                        return false;
                    throw new BridgeRpcException(request.Method, "Stale Thyra connection generation.");
                }
                // Input completes on socket write. Reply tracking is diagnostic and must
                // not grow without bound when a peer reads writes without answering.
                if (request.Id != 0 && (reply is not null || _pipelinedReplies < MaxPipelinedReplies))
                {
                    _pending.Add(request.Id, new(request.Method, request.ConnectionId, request.Generation,
                        (request.Params as TerminalDetach)?.TerminalId, reply, Stopwatch.GetTimestamp()));
                    if (reply is null)
                        _pipelinedReplies++;
                }
                return true;
            }
        }

        public bool Remove(long id, out PendingRequest request)
        {
            lock (_pending)
            {
                if (!_pending.Remove(id, out request))
                    return false;
                if (request.Reply is null)
                    _pipelinedReplies--;
                return true;
            }
        }

        public bool ReserveInput(int bytes)
        {
            int count = Interlocked.Increment(ref _queuedInputs);
            long size = Interlocked.Add(ref _queuedInputBytes, bytes);
            if (count <= MaxQueuedInputs && size <= MaxQueuedInputBytes)
                return true;
            ReleaseInput(bytes);
            return false;
        }

        public void ReleaseInput(int bytes)
        {
            Interlocked.Add(ref _queuedInputBytes, -bytes);
            Interlocked.Decrement(ref _queuedInputs);
        }

        public void ExpirePipelinedReplies(TimeSpan timeout)
        {
            var now = Stopwatch.GetTimestamp();
            lock (_pending)
            {
                foreach (var (id, request) in _pending)
                {
                    if (request.Reply is null && Stopwatch.GetElapsedTime(request.SentAt, now) >= timeout)
                    {
                        _pending.Remove(id);
                        _pipelinedReplies--;
                        Debug.WriteLine($"Thyra did not reply to {request.Method} ({id}) in time.");
                    }
                }
            }
        }

        public void FailPending(IOException error)
        {
            lock (_pending)
            {
                Volatile.Write(ref _disconnectError, error);
                foreach (var request in _pending.Values)
                    request.Reply?.TrySetException(error);
                _pending.Clear();
                _pipelinedReplies = 0;
            }
        }
    }

    private sealed class ReceiveBuffer
    {
        private byte[] _bytes = new byte[SocketBufferSize];

        public async Task<JsonDocument> ReadMessageAsync(ClientWebSocket socket, CancellationToken cancellationToken)
        {
            var length = 0;
            while (true)
            {
                if (length == _bytes.Length)
                    Array.Resize(ref _bytes, Math.Min(_bytes.Length * 2, MaxMessageSize + 1));

                var result = await socket.ReceiveAsync(_bytes.AsMemory(length), cancellationToken).ConfigureAwait(false);
                if (result.MessageType == WebSocketMessageType.Close)
                    throw new IOException("Thyra closed the WebSocket.");
                if (result.MessageType != WebSocketMessageType.Text)
                    throw new IOException("Thyra sent an invalid WebSocket message.");

                length += result.Count;
                if (length > MaxMessageSize)
                    throw new IOException("Thyra exceeded the WebSocket message size limit.");
                if (result.EndOfMessage)
                {
                    var document = JsonDocument.Parse(_bytes.AsMemory(0, length));
                    // The document owns this view until dispatch completes.
                    if (_bytes.Length > SocketBufferSize)
                        _bytes = new byte[SocketBufferSize];
                    return document;
                }
            }
        }
    }

    private readonly TimeSpan _pipelinedReplyTimeout;

    public ThyraWsClient() : this(RequestTimeout) { }

    internal ThyraWsClient(TimeSpan pipelinedReplyTimeout) => _pipelinedReplyTimeout = pipelinedReplyTimeout;

    internal int PendingCount => _transport?.PendingCount ?? 0;

    private readonly SemaphoreSlim _lifecycle = new(1);
    private CancellationTokenSource? _lifetime;
    private Task? _connectionLoop;
    private volatile Transport? _transport;
    private volatile BridgeConnectionState _state = BridgeConnectionState.Disconnected;
    private bool _disposed;
    private long _requestId;
    private int _latencyMs = -1;

    public BridgeConnectionState State => _state;
    public BridgePrincipalInfo? Principal { get; private set; }
    public string? DefaultConnectionId { get; private set; }
    public string? ParticipantId { get; private set; }
    public string? LastError { get; private set; }
    public int? LatencyMs
    {
        get
        {
            var latency = Volatile.Read(ref _latencyMs);
            return latency < 0 ? null : latency;
        }
    }

    // Callbacks run on the transport loop. UI callers marshal updates to their dispatcher.
    public event Action<BridgeConnectionState>? StateChanged;
    public event Action<int?>? LatencyUpdated;
    public event Action<BridgePrincipalInfo>? HelloReceived;
    public event Action<TerminalFrameData>? TerminalFrameReceived;
    public event Action<TerminalClosedInfo>? TerminalClosed;
    public event Action<TerminalClipboardInfo>? TerminalClipboardReceived;
    public event Action<string, string, JsonElement>? HerdrEventReceived;

    public async Task ConnectAsync(
        string serverUrl, string? authCookie = null, CancellationToken cancellationToken = default)
    {
        var (endpoint, origin) = GetEndpoint(serverUrl);
        var cookie = string.IsNullOrWhiteSpace(authCookie) ? null : authCookie.Trim();
        if (cookie is not null && (authCookie!.Any(char.IsControl) || (endpoint.Scheme != "wss" && !endpoint.IsLoopback)))
            throw new ArgumentException("Use a single-line cookie and HTTPS for remote servers.", nameof(authCookie));

        var initialHello = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        CancellationTokenRegistration initialCancellation;
        await _lifecycle.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            await StopAsync().ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            var lifetime = new CancellationTokenSource();
            _lifetime = lifetime;
            initialCancellation = cancellationToken.Register(() =>
            {
                if (initialHello.TrySetCanceled(cancellationToken))
                    TryCancel(lifetime);
            });
            _connectionLoop = Task.Run(() => RunAsync(endpoint, origin, cookie, initialHello, lifetime.Token));
        }
        finally
        {
            _lifecycle.Release();
        }

        using (initialCancellation)
            await initialHello.Task.ConfigureAwait(false);
    }

    public async Task DisconnectAsync()
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            await StopAsync().ConfigureAwait(false);
        }
        finally
        {
            _lifecycle.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            _disposed = true;
            await StopAsync().ConfigureAwait(false);
        }
        finally
        {
            _lifecycle.Release();
        }
    }

    public Task<JsonElement> CallAsync(
        string method, object? parameters = null, string? connectionId = null, int? connectionGeneration = null,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var transport = _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        cancellationToken.ThrowIfCancellationRequested();
        if (connectionId is not null && connectionGeneration is null
            && transport.Generations.TryGetValue(connectionId, out var generation))
            connectionGeneration = generation;

        if ((connectionId is null) != (connectionGeneration is null))
            throw new ArgumentException("Scoped RPCs require a connection ID and generation.");

        if (connectionId is not null && connectionGeneration is int scopedGeneration)
            ObserveGeneration(transport, connectionId, scopedGeneration);

        return CallOnAsync(transport, method, parameters, connectionId, connectionGeneration, RequestTimeout,
            cancellationToken);
    }

    public async Task<IReadOnlyList<HerdrConnectionInfo>> ListConnectionsAsync(
        CancellationToken cancellationToken = default)
    {
        var transport = _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        var result = await CallOnAsync(transport, "connections.list", null, null, null, RequestTimeout, cancellationToken)
            .ConfigureAwait(false);
        var connections = ProtocolJson.ReadConnections(result);
        foreach (var connection in connections)
            if (connection.Generation > 0)
                ObserveGeneration(transport, connection.Id, connection.Generation);
        return connections;
    }

    public Task<JsonElement> GetBridgeStatusAsync(CancellationToken cancellationToken = default) =>
        CallAsync("bridge.status", cancellationToken: cancellationToken);

    public async Task<IReadOnlyList<WorkspaceInfo>> ListWorkspacesAsync(
        string connectionId, int generation, CancellationToken cancellationToken = default) =>
        ProtocolJson.ReadWorkspaces(await CallAsync("workspace.list", null, connectionId, generation, cancellationToken)
            .ConfigureAwait(false));

    public async Task<IReadOnlyList<TabInfo>> ListTabsAsync(
        string connectionId, int generation, CancellationToken cancellationToken = default) =>
        ProtocolJson.ReadTabs(await CallAsync("tab.list", null, connectionId, generation, cancellationToken)
            .ConfigureAwait(false));

    public async Task<IReadOnlyList<PaneInfo>> ListPanesAsync(
        string connectionId, int generation, CancellationToken cancellationToken = default) =>
        ProtocolJson.ReadPanes(await CallAsync("pane.list", null, connectionId, generation, cancellationToken)
            .ConfigureAwait(false));

    public Task<JsonElement> CreateWorkspaceAsync(
        string connectionId, int generation, string? label = null, string? cwd = null,
        CancellationToken cancellationToken = default) =>
        CallAsync("workspace.create", OptionalParams(("label", label), ("cwd", cwd)),
            connectionId, generation, cancellationToken);

    public Task<JsonElement> RenameWorkspaceAsync(
        string connectionId, int generation, string workspaceId, string label,
        CancellationToken cancellationToken = default) =>
        CallAsync("workspace.rename", new { workspaceId, label }, connectionId, generation, cancellationToken);

    public Task<JsonElement> CloseWorkspaceAsync(
        string connectionId, int generation, string workspaceId, CancellationToken cancellationToken = default) =>
        CallAsync("workspace.close", new { workspaceId }, connectionId, generation, cancellationToken);

    public Task<JsonElement> CreateTabAsync(
        string connectionId, int generation, string workspaceId, string? label = null,
        CancellationToken cancellationToken = default) =>
        CallAsync("tab.create", OptionalParams(("workspace_id", workspaceId), ("label", label)),
            connectionId, generation, cancellationToken);

    public Task<JsonElement> SplitPaneAsync(
        string connectionId, int generation, string paneId, string direction,
        CancellationToken cancellationToken = default) =>
        CallAsync("pane.split", new { paneId, direction }, connectionId, generation, cancellationToken);

    public Task<JsonElement> RenamePaneAsync(
        string connectionId, int generation, string paneId, string label,
        CancellationToken cancellationToken = default) =>
        CallAsync("pane.rename", new { paneId, label }, connectionId, generation, cancellationToken);

    public Task<JsonElement> ClosePaneAsync(
        string connectionId, int generation, string paneId, CancellationToken cancellationToken = default) =>
        CallAsync("pane.close", new { paneId }, connectionId, generation, cancellationToken);

    public Task<JsonElement> FocusPaneAsync(
        string connectionId, int generation, string paneId, CancellationToken cancellationToken = default) =>
        CallAsync("pane.focus", new { paneId }, connectionId, generation, cancellationToken);

    public Task<JsonElement> ScrollPaneAsync(
        string connectionId, int generation, string paneId, int offsetFromBottom, CancellationToken cancellationToken = default) =>
        CallAsync("pane.scroll", new { paneId, offsetFromBottom }, connectionId, generation, cancellationToken);

    public Task<JsonElement> ScrollTerminalAsync(
        string connectionId, int generation, string terminalId, string direction, int lines,
        int? column = null, int? row = null, string source = "wheel",
        CancellationToken cancellationToken = default)
    {
        var parameters = new Dictionary<string, object>
        {
            ["terminal_id"] = terminalId,
            ["direction"] = direction == "up" ? "up" : "down",
            ["lines"] = Math.Max(1, lines),
            ["source"] = source,
        };
        if (column is int col)
            parameters["column"] = col;
        if (row is int r)
            parameters["row"] = r;
        return CallAsync("terminal.scroll", parameters, connectionId, generation, cancellationToken);
    }

    public Task<JsonElement> SendPaneTextAsync(
        string connectionId, int generation, string paneId, string text, CancellationToken cancellationToken = default) =>
        CallAsync("pane.send_text", new { paneId, text }, connectionId, generation, cancellationToken);

    public Task<JsonElement> AttachTerminalAsync(
        string connectionId, int generation, string terminalId, string paneId, int cols, int rows,
        TerminalThemePalette? theme = null, bool follow = false, CancellationToken cancellationToken = default)
    {
        theme ??= TerminalThemePresets.Resolve(null, isSystemDark: true);
        return CallAsync("terminal.attach", new
        {
            terminalId,
            paneId,
            cols,
            rows,
            frameDelta = true,
            follow,
            hostTheme = new
            {
                appearance = theme.IsDark ? "dark" : "light",
                foreground = TerminalThemePresets.ToHexRgb(theme.ForegroundArgb),
                background = TerminalThemePresets.ToHexRgb(theme.BackgroundArgb),
                cursor = TerminalThemePresets.ToHexRgb(theme.CursorArgb),
                palette = theme.Ansi16Argb.Select(TerminalThemePresets.ToHexRgb).ToArray(),
            },
        }, connectionId, generation, cancellationToken);
    }

    public Task<JsonElement> DetachTerminalAsync(
        string connectionId, int generation, string terminalId, CancellationToken cancellationToken = default) =>
        CallAsync("terminal.detach", new TerminalDetach(terminalId), connectionId, generation, cancellationToken);

    public Task<JsonElement> ResizeTerminalAsync(
        string connectionId, int generation, string terminalId, int cols, int rows,
        CancellationToken cancellationToken = default) =>
        CallAsync("terminal.resize", new { terminalId, cols, rows }, connectionId, generation, cancellationToken);

    public Task<JsonElement> SendTerminalInputAsync(
        string connectionId, int generation, string terminalId, byte[] data,
        CancellationToken cancellationToken = default)
    {
        var transport = GetInputTransport(connectionId, generation, terminalId, data);
        return CallOnAsync(transport, "terminal.input", null, connectionId, generation, RequestTimeout, cancellationToken,
            new(terminalId, data));
    }

    public async Task SendTerminalInputPipelinedAsync(
        string connectionId, int generation, string terminalId, byte[] data,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var transport = GetInputTransport(connectionId, generation, terminalId, data);
        if (!transport.ReserveInput(data.Length))
            throw new InvalidOperationException("The terminal input queue is full or the input is too large.");

        try
        {
            using var linked = cancellationToken.CanBeCanceled
                ? CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, transport.Token)
                : null;
            var request = new Request(NextRequestId(), "terminal.input", connectionId, generation, null, new(terminalId, data));
            await SendAsync(transport, request, linked?.Token ?? transport.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException ex) when (!cancellationToken.IsCancellationRequested && transport.Token.IsCancellationRequested)
        {
            throw transport.Disconnected(ex);
        }
        finally
        {
            transport.ReleaseInput(data.Length);
        }
    }

    private Transport GetInputTransport(string connectionId, int generation, string terminalId, byte[] data)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(terminalId);
        ArgumentNullException.ThrowIfNull(data);
        var transport = _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        ObserveGeneration(transport, connectionId, generation);
        return transport;
    }

    private static void ObserveGeneration(Transport transport, string connectionId, int generation)
    {
        // The overwhelmingly common case avoids AddOrUpdate and its delegate entirely.
        if (!transport.Generations.TryGetValue(connectionId, out var known) || generation > known)
            transport.Generations.AddOrUpdate(connectionId, static (_, value) => value,
                static (_, current, value) => Math.Max(current, value), generation);
    }

    private long NextRequestId() => Interlocked.Increment(ref _requestId);

    private async Task RunAsync(
        Uri endpoint, string origin, string? cookie, TaskCompletionSource initialHello, CancellationToken cancellationToken)
    {
        var delay = TimeSpan.FromSeconds(1);
        SetState(BridgeConnectionState.Connecting);
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                using var socket = new ClientWebSocket();
                using var transportLifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                var transport = new Transport(socket, transportLifetime.Token);
                Task? heartbeat = null;
                Task? expiry = null;
                Exception? transportError = null;
                try
                {
                    socket.Options.KeepAliveInterval = HeartbeatInterval;
                    socket.Options.SetRequestHeader("Origin", origin);
                    if (cookie is not null)
                        socket.Options.SetRequestHeader("Cookie", cookie);

                    var receiveBuffer = new ReceiveBuffer();
                    using (var handshake = CancellationTokenSource.CreateLinkedTokenSource(transport.Token))
                    {
                        handshake.CancelAfter(ConnectTimeout);
                        await socket.ConnectAsync(endpoint, WebSocketHttp, handshake.Token).ConfigureAwait(false);
                        using var hello = await receiveBuffer.ReadMessageAsync(socket, handshake.Token)
                            .ConfigureAwait(false);
                        AcceptHello(transport, hello.RootElement);
                    }

                    delay = TimeSpan.FromSeconds(1);
                    LastError = null;
                    _transport = transport;
                    SetState(BridgeConnectionState.Connected);
                    Publish(HelloReceived, Principal!);
                    initialHello.TrySetResult();
                    heartbeat = RunHeartbeatAsync(transport, transportLifetime);
                    expiry = ExpirePipelinedRepliesAsync(transport);

                    while (!transport.Token.IsCancellationRequested)
                    {
                        using var message = await receiveBuffer.ReadMessageAsync(socket, transport.Token)
                            .ConfigureAwait(false);
                        await DispatchAsync(transport, message.RootElement).ConfigureAwait(false);
                    }
                }
                catch (Exception ex) when (ex is IOException or WebSocketException or OperationCanceledException or HttpRequestException
                    or JsonException or FormatException or ArgumentException or InvalidOperationException or BridgeRpcException)
                {
                    transportError = ex;
                    if (!cancellationToken.IsCancellationRequested && !transport.IsStopping)
                    {
                        var failure = ex is OperationCanceledException && !transport.Token.IsCancellationRequested
                            ? new TimeoutException("Timed out waiting for Thyra's WebSocket hello.", ex)
                            : ex;
                        LastError = failure.Message;
                        initialHello.TrySetException(failure);
                    }
                }
                finally
                {
                    transport.FailPending(new IOException("Thyra's WebSocket disconnected.", transportError));
                    _transport = null;
                    if (socket.State == WebSocketState.CloseReceived)
                        await SendCloseAsync(transport).ConfigureAwait(false);
                    transportLifetime.Cancel();
                    socket.Abort();
                    if (heartbeat is not null)
                        await heartbeat.ConfigureAwait(false);
                    if (expiry is not null)
                        await expiry.ConfigureAwait(false);

                    ClearConnectionInfo();
                }

                if (cancellationToken.IsCancellationRequested || transport.IsStopping)
                    break;

                SetState(initialHello.Task.IsFaulted ? BridgeConnectionState.Error : BridgeConnectionState.Reconnecting);
                await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
                SetState(BridgeConnectionState.Reconnecting);
                delay = TimeSpan.FromSeconds(Math.Min(delay.TotalSeconds * 2, 8));
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        finally
        {
            initialHello.TrySetCanceled(cancellationToken);
            SetState(BridgeConnectionState.Disconnected);
        }
    }

    private async Task StopAsync()
    {
        if (_lifetime is not null)
        {
            var transport = _transport;
            if (transport is not null)
            {
                transport.IsStopping = true;
                transport.FailPending(transport.Disconnected());
                await SendCloseAsync(transport).ConfigureAwait(false);
            }

            _lifetime.Cancel();
            try
            {
                await _connectionLoop!.ConfigureAwait(false);
            }
            finally
            {
                _lifetime.Dispose();
                _lifetime = null;
                _connectionLoop = null;
            }
        }

        ClearConnectionInfo();
        LastError = null;
    }

    private void AcceptHello(Transport transport, JsonElement hello)
    {
        if (!hello.Flag("hello"))
            throw new JsonException("The first Thyra WebSocket message must be hello.");

        Principal = ProtocolJson.ReadPrincipal(hello);
        DefaultConnectionId = hello.RequiredText("default_connection_id");
        ParticipantId = hello.Text("participant_id");
        var capabilities = hello.Field("capabilities");
        transport.NotifyFrameAck = capabilities.Flag("terminal_frame_ack_notify");
        transport.RequiresReplyGeneration = capabilities.Flag("connection_runtime_generation");
    }

    private void ClearConnectionInfo()
    {
        Principal = null;
        DefaultConnectionId = null;
        ParticipantId = null;
        if (Interlocked.Exchange(ref _latencyMs, -1) != -1)
            Publish(LatencyUpdated, null);
    }

    private async Task RunHeartbeatAsync(Transport transport, CancellationTokenSource lifetime)
    {
        try
        {
            using var timer = new PeriodicTimer(HeartbeatInterval);
            while (await timer.WaitForNextTickAsync(transport.Token).ConfigureAwait(false))
            {
                var start = Stopwatch.GetTimestamp();
                var result = await CallOnAsync(transport, "bridge.ping", null, null, null, HeartbeatTimeout, transport.Token,
                    limitSocketWrite: true)
                    .ConfigureAwait(false);
                transport.Token.ThrowIfCancellationRequested();
                if (!result.Flag("ok"))
                    throw new IOException("Thyra returned an invalid heartbeat reply.");

                var latency = (int)Stopwatch.GetElapsedTime(start).TotalMilliseconds;
                Interlocked.Exchange(ref _latencyMs, latency);
                Publish(LatencyUpdated, latency);
            }
        }
        catch (OperationCanceledException) when (transport.Token.IsCancellationRequested)
        {
        }
        catch (Exception ex) when (ex is IOException or WebSocketException or TimeoutException
            or BridgeRpcException or InvalidOperationException)
        {
            Debug.WriteLine(ex.Message);
            transport.Socket.Abort();
            lifetime.Cancel();
        }
    }

    private async Task ExpirePipelinedRepliesAsync(Transport transport)
    {
        try
        {
            using var timer = new PeriodicTimer(TimeSpan.FromTicks(Math.Min(TimeSpan.TicksPerSecond, _pipelinedReplyTimeout.Ticks)));
            while (await timer.WaitForNextTickAsync(transport.Token).ConfigureAwait(false))
                transport.ExpirePipelinedReplies(_pipelinedReplyTimeout);
        }
        catch (OperationCanceledException) when (transport.Token.IsCancellationRequested)
        {
        }
    }

    private async Task<JsonElement> CallOnAsync(
        Transport transport, string method, object? parameters, string? connectionId, int? generation, TimeSpan timeout,
        CancellationToken cancellationToken, TerminalWrite terminal = default, bool limitSocketWrite = false)
    {
        var request = new Request(NextRequestId(), method, connectionId, generation, parameters, terminal);
        var reply = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(transport.Token, cancellationToken);
        deadline.CancelAfter(timeout);
        try
        {
            await SendAsync(transport, request, deadline.Token, reply, limitSocketWrite ? deadline.Token : transport.Token)
                .ConfigureAwait(false);
            return await reply.Task.WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException ex) when (!cancellationToken.IsCancellationRequested)
        {
            if (transport.Token.IsCancellationRequested)
                throw transport.Disconnected(ex);

            throw new TimeoutException($"Thyra did not reply to {method} in time.", ex);
        }
        finally
        {
            transport.Remove(request.Id, out _);
            // Sending may have failed concurrently with dispatch or transport shutdown.
            reply.TrySetCanceled();
            _ = reply.Task.Exception;
        }
    }

    private static async Task SendAsync(
        Transport transport, Request request, CancellationToken cancellationToken, TaskCompletionSource<JsonElement>? reply = null,
        CancellationToken socketCancellation = default)
    {
        await transport.SendGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        var buffer = transport.SendBuffer;
        var writer = transport.Writer;
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            writer.Reset(buffer);
            WriteRequest(writer, request);
            writer.Flush();
            cancellationToken.ThrowIfCancellationRequested();
            if (!transport.Track(request, reply))
                return;
            try
            {
                // Canceling an active WebSocket write can abort the entire transport.
                // Caller cancellation applies until the frame is committed to the socket.
                await transport.Socket.SendAsync(buffer.WrittenMemory, WebSocketMessageType.Text, true,
                    socketCancellation.CanBeCanceled ? socketCancellation : transport.Token).ConfigureAwait(false);
            }
            catch
            {
                transport.Remove(request.Id, out _);
                throw;
            }
        }
        finally
        {
            buffer.Clear();
            if (buffer.Capacity > SocketBufferSize)
            {
                transport.SendBuffer = new();
                writer.Reset(transport.SendBuffer);
            }

            transport.SendGate.Release();
        }
    }

    private static void WriteRequest(Utf8JsonWriter writer, Request request)
    {
        writer.WriteStartObject();
        if (request.Id != 0)
        {
            Span<byte> id = stackalloc byte[20];
            Utf8Formatter.TryFormat(request.Id, id, out var length);
            writer.WriteString("id"u8, id[..length]);
        }
        writer.WriteString("method"u8, request.Method);
        if (request.ConnectionId is string connectionId)
            writer.WriteString("connection_id"u8, connectionId);
        if (request.Generation is int generation)
            writer.WriteNumber("connection_generation"u8, generation);
        writer.WritePropertyName("params"u8);
        if (request.Terminal.Id is string terminalId)
        {
            writer.WriteStartObject();
            writer.WriteString("terminal_id"u8, terminalId);
            if (request.Terminal.Data is byte[] data)
                writer.WriteBase64String("data"u8, data);
            if (request.Terminal.Seq is long seq)
                writer.WriteNumber("seq"u8, seq);
            if (request.Terminal.Resync)
                writer.WriteBoolean("resync"u8, true);
            writer.WriteEndObject();
        }
        else if (request.Params is object parameters)
        {
            JsonSerializer.Serialize(writer, parameters, WireOptions);
        }
        else
        {
            writer.WriteStartObject();
            writer.WriteEndObject();
        }
        writer.WriteEndObject();
    }

    private static async Task SendCloseAsync(Transport transport)
    {
        using var deadline = new CancellationTokenSource(TimeSpan.FromMilliseconds(250));
        try
        {
            await transport.SendGate.WaitAsync(deadline.Token).ConfigureAwait(false);
            try
            {
                if (transport.Socket.State is not (WebSocketState.Open or WebSocketState.CloseReceived))
                    return;
                var status = transport.Socket.CloseStatus;
                await transport.Socket.CloseOutputAsync(
                    status is null or WebSocketCloseStatus.Empty ? WebSocketCloseStatus.NormalClosure : status.Value,
                    null, deadline.Token).ConfigureAwait(false);
            }
            finally
            {
                transport.SendGate.Release();
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or WebSocketException or IOException or InvalidOperationException)
        {
            Debug.WriteLine(ex.Message);
        }
    }

    private async Task DispatchAsync(Transport transport, JsonElement message)
    {
        var replyId = message.Field("id");
        if (replyId.ValueKind == JsonValueKind.String)
        {
            var text = replyId.GetString()!;
            if (text.Length > 0 && text[0] != '0'
                && long.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var id)
                && transport.Remove(id, out var pending))
                CompleteReply(transport, pending, message);
            return;
        }

        if (message.Text("connection_id") is not { Length: > 0 } connectionId)
            return;

        var generation = message.Number("connection_generation");
        if (transport.Generations.TryGetValue(connectionId, out var knownGeneration))
        {
            if ((generation is int actual && actual != knownGeneration)
                || (generation is null && transport.RequiresReplyGeneration))
                return;

            generation ??= knownGeneration;
        }

        var terminal = message.Field("terminal");
        if (terminal.Text("terminal_id") is { Length: > 0 } terminalId && generation is int frameGeneration)
        {
            try
            {
                await DispatchFrameAsync(transport, terminal, terminalId, connectionId, frameGeneration)
                    .ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is JsonException or FormatException)
            {
                Debug.WriteLine(ex.Message);
            }
            return;
        }

        var closed = message.Field("terminal_closed");
        if (closed.Text("terminal_id") is { Length: > 0 } closedId)
        {
            if (generation is int closedGeneration)
                transport.ClearFrame(connectionId, closedGeneration, closedId);
            Publish(TerminalClosed, ProtocolJson.ReadTerminalClosed(connectionId, closed));
            return;
        }

        var clipboard = message.Field("terminal_clipboard");
        if (clipboard.Text("terminal_id") is { Length: > 0 } clipboardId && clipboard.Text("data") is string encoded)
        {
            if (DecodeClipboard(encoded) is string text)
                Publish(TerminalClipboardReceived, new(connectionId, clipboardId, text));
            return;
        }

        if (message.Text("event") is string name && message.Field("data") is { ValueKind: JsonValueKind.Object } data)
            Publish(HerdrEventReceived, (connectionId, name, data.Clone()));
    }

    private Task DispatchFrameAsync(
        Transport transport, JsonElement terminal, string terminalId, string connectionId, int generation)
    {
        if (terminal.Number("width") is not >= 0 || terminal.Number("height") is not >= 0
            || terminal.Field("full").ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Task.CompletedTask;

        if (!transport.Frames.TryGetValue(connectionId, out var scope) || scope.Generation != generation)
            transport.Frames[connectionId] = scope = new(generation);

        var (bytes, needsResync) = scope.Assembler.Assemble(terminalId, terminal);
        if (needsResync)
        {
            if (!scope.ResyncSent.TryGetValue(terminalId, out var sent)
                || Stopwatch.GetElapsedTime(sent) >= TimeSpan.FromSeconds(2))
            {
                scope.ResyncSent[terminalId] = Stopwatch.GetTimestamp();
                _ = SendAckRequestAsync(transport, connectionId, generation, new(terminalId, Resync: true));
            }
            return Task.CompletedTask;
        }

        if (bytes is null)
            return Task.CompletedTask;

        scope.ResyncSent.Remove(terminalId);
        var frame = ProtocolJson.ReadFrame(connectionId, terminalId, terminal, bytes) with { ConnectionGeneration = generation };
        Publish(TerminalFrameReceived, frame);
        if (frame.FrameSeq is not long seq)
            return Task.CompletedTask;

        var parameters = new TerminalWrite(terminalId, Seq: seq);
        if (transport.NotifyFrameAck)
            return SendAsync(transport, new(0, "terminal.frame_ack", connectionId, generation, null, parameters), transport.Token);

        _ = SendAckRequestAsync(transport, connectionId, generation, parameters);
        return Task.CompletedTask;
    }

    private async Task SendAckRequestAsync(Transport transport, string connectionId, int generation, TerminalWrite parameters)
    {
        try
        {
            await CallOnAsync(transport, "terminal.frame_ack", null, connectionId, generation, HeartbeatTimeout,
                transport.Token, parameters).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or WebSocketException or OperationCanceledException
            or TimeoutException or BridgeRpcException or InvalidOperationException)
        {
            Debug.WriteLine(ex.Message);
        }
    }

    private static void CompleteReply(Transport transport, PendingRequest pending, JsonElement message)
    {
        var connectionId = message.Text("connection_id");
        var generationField = message.Field("connection_generation");
        var generation = message.Number("connection_generation");
        var result = message.Field("result");
        var error = message.Field("error");

        // Routing failures can report the current server generation or omit it.
        string? failure = null;
        if (error.Text("message") is string errorMessage
            && (connectionId == pending.ConnectionId || connectionId is null))
            failure = errorMessage;
        else if (result.ValueKind == JsonValueKind.Undefined || error.ValueKind != JsonValueKind.Undefined
            || connectionId != pending.ConnectionId
            || transport.IsStale(pending.ConnectionId, pending.Generation)
            || (generationField.ValueKind != JsonValueKind.Undefined
                && (generation is null || generation != pending.Generation))
            || (pending.Generation is not null && transport.RequiresReplyGeneration && generation is null))
            failure = "Invalid or stale Thyra RPC reply.";

        if (failure is not null)
        {
            if (pending.Reply is not null)
                pending.Reply.TrySetException(new BridgeRpcException(pending.Method, failure));
            else
                Debug.WriteLine($"Thyra {pending.Method}: {failure}");
            return;
        }

        if (pending.DetachedTerminalId is string terminalId && pending.ConnectionId is string scope
            && pending.Generation is int version)
            transport.ClearFrame(scope, version, terminalId);

        pending.Reply?.TrySetResult(result.Clone());
    }

    private static (Uri Endpoint, string Origin) GetEndpoint(string serverUrl)
    {
        if (Uri.TryCreate(serverUrl, UriKind.Absolute, out var uri) && uri.Scheme is "ws" or "wss")
            serverUrl = new UriBuilder(uri) { Scheme = uri.Scheme == "wss" ? "https" : "http" }.Uri.AbsoluteUri;

        if (!UrlRouting.TryNormalizeServerUrl(serverUrl, out var normalized, out var error))
            throw new ArgumentException(error, nameof(serverUrl));

        var server = new Uri(normalized);
        var endpoint = new UriBuilder(server)
        {
            Scheme = server.Scheme == "https" ? "wss" : "ws",
            Path = "/ws",
            Query = "",
            Fragment = "",
        };
        return (endpoint.Uri, server.GetLeftPart(UriPartial.Authority));
    }

    private static Dictionary<string, string> OptionalParams(params (string Name, string? Value)[] entries) =>
        entries.Where(entry => entry.Value is not null).ToDictionary(entry => entry.Name, entry => entry.Value!);

    private static string? DecodeClipboard(string data)
    {
        try
        {
            return Encoding.UTF8.GetString(Convert.FromBase64String(data));
        }
        catch (FormatException)
        {
            return null;
        }
    }

    private static void TryCancel(CancellationTokenSource lifetime)
    {
        try
        {
            lifetime.Cancel();
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private void SetState(BridgeConnectionState state)
    {
        if (_state == state)
            return;

        _state = state;
        Publish(StateChanged, state);
    }

    private static void Publish<T>(Action<T>? handlers, T value)
    {
        if (handlers is null)
            return;

        foreach (Action<T> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(value);
            }
            catch (Exception ex)
            {
                Debug.WriteLine(ex.Message);
            }
        }
    }

    private static void Publish(Action<string, string, JsonElement>? handlers, (string Id, string Name, JsonElement Data) evt)
    {
        if (handlers is null)
            return;

        foreach (Action<string, string, JsonElement> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(evt.Id, evt.Name, evt.Data);
            }
            catch (Exception ex)
            {
                Debug.WriteLine(ex.Message);
            }
        }
    }
}
