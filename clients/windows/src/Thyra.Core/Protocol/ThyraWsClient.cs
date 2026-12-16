using Wire = Thyra.Core.Protocol.Generated;
using System.Buffers;
using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.NetworkInformation;
using System.Net.Sockets;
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
    private static readonly TimeSpan WeakHeartbeatInterval = TimeSpan.FromSeconds(8);
    private static readonly TimeSpan HeartbeatTimeout = TimeSpan.FromSeconds(6);
    private static readonly TimeSpan InitialReconnectDelay = TimeSpan.FromMilliseconds(250);
    private static readonly TimeSpan MaxReconnectDelay = TimeSpan.FromSeconds(4);
    private static readonly TimeSpan ImageUploadTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan VoiceStatusTimeout = TimeSpan.FromSeconds(10);
    // The server allows 75 s per segment and 60 s per cleanup.
    private static readonly TimeSpan VoiceTranscribeTimeout = TimeSpan.FromSeconds(90);
    private static readonly TimeSpan VoiceCleanupTimeout = TimeSpan.FromSeconds(70);
    // A hover lookup is optional; a slow one is stale by the time it answers.
    private static readonly TimeSpan LinkResolveTimeout = TimeSpan.FromSeconds(3);
    private const int VoiceBusyRetries = 3;
    // Matches the server's MAX_FILE_RESOLUTION_CANDIDATES.
    private const int MaxFileResolutionCandidates = 32;

    // Matches the server's IMAGE_UPLOAD_MAX_BYTES.
    public const int MaxImageUploadBytes = 25 * 1024 * 1024;
    private const int MaxImageUploadReplyBytes = 256 * 1024;

    /// <summary>How often presence is refreshed; the bridge's participant lease is 45 s.</summary>
    public static readonly TimeSpan PresenceHeartbeatInterval = TimeSpan.FromSeconds(12);
    /// <summary>Typing presence is re-sent at most this often while keys arrive.</summary>
    public static readonly TimeSpan TypingRefreshInterval = TimeSpan.FromMilliseconds(800);
    /// <summary>Typing presence is cleared after this much quiet.</summary>
    public static readonly TimeSpan TypingIdleTimeout = TimeSpan.FromMilliseconds(1600);
    /// <summary>Taking control holds off other people's takeovers this long.</summary>
    public const int PaneControlProtectMs = 15_000;
    public const string CollaborationSurface = "windows";
    /// <summary>The server's text preview limit; larger files arrive truncated.</summary>
    public const int MaxFilePreviewBytes = 512 * 1024;

    private static readonly HttpMessageInvoker WebSocketHttp = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        ConnectTimeout = ConnectTimeout,
        PooledConnectionLifetime = TimeSpan.FromMinutes(2),
        ConnectCallback = ConnectSocketStreamAsync,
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
    internal const int MaxCoalescedInputBytes = 4096;

    private readonly record struct TerminalWrite(string? Id, byte[]? Data = null, long? Seq = null, bool Resync = false);

    private readonly record struct Request(
        long Id, string Method, string? ConnectionId, int? Generation, object? Params, TerminalWrite Terminal = default);


    private readonly record struct PendingRequest(
        string Method, string? ConnectionId, int? Generation, string? DetachedTerminalId,
        TaskCompletionSource<JsonElement>? Reply, long SentAt);

    private readonly record struct TerminalAckKey(string ConnectionId, int Generation, string TerminalId);

    private readonly record struct PendingFrameAck(long? Seq, bool Resync);

    private sealed class QueuedInput(
        string connectionId, int generation, string terminalId, byte[] data, CancellationToken callerToken)
    {
        public string ConnectionId { get; } = connectionId;
        public int Generation { get; } = generation;
        public string TerminalId { get; } = terminalId;
        public byte[] Data { get; } = data;
        public CancellationToken CallerToken { get; } = callerToken;
        public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public LinkedListNode<QueuedInput>? Node;
        public bool Dequeued;
    }

    private sealed class GateReleaser(SemaphoreSlim gate) : IDisposable
    {
        private SemaphoreSlim? _gate = gate;

        public void Dispose() => Interlocked.Exchange(ref _gate, null)?.Release();
    }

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
        private readonly Dictionary<TerminalAckKey, PendingFrameAck> _pendingAcks = new();
        private readonly SemaphoreSlim _ackSignal = new(0);
        private bool _ackSignaled;

        private readonly object _inputGate = new();
        private readonly LinkedList<QueuedInput> _inputQueue = new();
        private readonly SemaphoreSlim _inputSignal = new(0);
        private bool _inputActive;
        private IOException? _inputFailedError;

        private int _pipelinedReplies;
        private int _queuedInputs;
        private long _queuedInputBytes;
        private IOException? _disconnectError;
        public volatile bool IsStopping;

        public Transport(ClientWebSocket socket, CancellationToken token, bool compressionEnabled)
        {
            Socket = socket;
            Token = token;
            CompressionEnabled = compressionEnabled;
            Writer = new(SendBuffer);
        }

        public ClientWebSocket Socket { get; }
        public CancellationToken Token { get; }
        public bool CompressionEnabled { get; }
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
            lock (_pendingAcks)
                _pendingAcks.Remove(new TerminalAckKey(connectionId, generation, terminalId));
        }

        public bool StreamAnsi { get; set; }
        public bool StreamDeltaV2 { get; set; }
        public bool StreamAdaptive { get; set; }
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

        public void EnqueueFrameAck(string connectionId, int generation, string terminalId, long? seq, bool resync)
        {
            var key = new TerminalAckKey(connectionId, generation, terminalId);
            bool signal = false;
            lock (_pendingAcks)
            {
                if (resync)
                {
                    _pendingAcks[key] = new PendingFrameAck(null, Resync: true);
                }
                else if (seq is long nextSeq)
                {
                    if (_pendingAcks.TryGetValue(key, out var existing) && !existing.Resync
                        && existing.Seq is long existingSeq)
                        nextSeq = Math.Max(existingSeq, nextSeq);
                    _pendingAcks[key] = new PendingFrameAck(nextSeq, Resync: false);
                }
                else
                {
                    return;
                }

                if (!_ackSignaled)
                {
                    _ackSignaled = true;
                    signal = true;
                }
            }

            if (signal)
                _ackSignal.Release();
        }

        public bool TryDequeueFrameAck(out TerminalAckKey key, out PendingFrameAck ack)
        {
            lock (_pendingAcks)
            {
                if (_pendingAcks.Count == 0)
                {
                    _ackSignaled = false;
                    key = default;
                    ack = default;
                    return false;
                }

                using var enumerator = _pendingAcks.GetEnumerator();
                enumerator.MoveNext();
                var entry = enumerator.Current;
                _pendingAcks.Remove(entry.Key);
                key = entry.Key;
                ack = entry.Value;
                return true;
            }
        }

        public Task WaitForFrameAckAsync(CancellationToken cancellationToken) =>
            _ackSignal.WaitAsync(cancellationToken);

        public bool TryAcquireFastPathInput(
            string connectionId, int generation, string terminalId, byte[] data, CancellationToken callerToken,
            out QueuedInput? queued, out bool signalDrainer)
        {
            lock (_inputGate)
            {
                if (_inputFailedError is not null)
                    throw Disconnected();

                if (!_inputActive && _inputQueue.Count == 0 && SendGate.Wait(0))
                {
                    _inputActive = true;
                    queued = null;
                    signalDrainer = false;
                    return true;
                }

                queued = new QueuedInput(connectionId, generation, terminalId, data, callerToken);
                queued.Node = _inputQueue.AddLast(queued);
                if (!_inputActive)
                {
                    _inputActive = true;
                    signalDrainer = true;
                }
                else
                {
                    signalDrainer = false;
                }
                return false;
            }
        }

        public void CompleteFastPathInput()
        {
            bool signal = false;
            lock (_inputGate)
            {
                if (_inputFailedError is not null || _inputQueue.Count == 0)
                    _inputActive = false;
                else
                    signal = true;
            }

            if (signal)
                _inputSignal.Release();
        }

        public void SignalInputDrainer() => _inputSignal.Release();

        public void CancelQueuedInput(QueuedInput item)
        {
            bool canceled = false;
            lock (_inputGate)
            {
                if (!item.Dequeued && item.Node is not null)
                {
                    _inputQueue.Remove(item.Node);
                    item.Node = null;
                    item.Dequeued = true;
                    canceled = true;
                }
            }

            if (canceled)
                item.Completion.TrySetCanceled(item.CallerToken);
        }

        public bool TryDequeueCoalescedInput(List<QueuedInput> batch, out byte[] payload)
        {
            batch.Clear();
            lock (_inputGate)
            {
                if (_inputQueue.Count == 0)
                {
                    _inputActive = false;
                    payload = Array.Empty<byte>();
                    return false;
                }

                var first = _inputQueue.First!.Value;
                _inputQueue.RemoveFirst();
                first.Node = null;
                first.Dequeued = true;
                batch.Add(first);
                int totalBytes = first.Data.Length;

                while (_inputQueue.First is LinkedListNode<QueuedInput> nextNode)
                {
                    var next = nextNode.Value;
                    if (next.Generation != first.Generation
                        || !string.Equals(next.ConnectionId, first.ConnectionId, StringComparison.Ordinal)
                        || !string.Equals(next.TerminalId, first.TerminalId, StringComparison.Ordinal))
                        break;

                    if (totalBytes + next.Data.Length > MaxCoalescedInputBytes)
                        break;

                    _inputQueue.RemoveFirst();
                    next.Node = null;
                    next.Dequeued = true;
                    batch.Add(next);
                    totalBytes += next.Data.Length;
                }

                if (batch.Count == 1)
                {
                    payload = first.Data;
                }
                else
                {
                    payload = new byte[totalBytes];
                    int offset = 0;
                    for (int i = 0; i < batch.Count; i++)
                    {
                        var chunk = batch[i].Data;
                        Buffer.BlockCopy(chunk, 0, payload, offset, chunk.Length);
                        offset += chunk.Length;
                    }
                }

                return true;
            }
        }

        public bool HasMoreQueuedInputOrFinish()
        {
            lock (_inputGate)
            {
                if (_inputQueue.Count > 0)
                    return true;
                _inputActive = false;
                return false;
            }
        }

        public Task WaitForInputAsync(CancellationToken cancellationToken) =>
            _inputSignal.WaitAsync(cancellationToken);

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
                        (request.Params as Wire.TerminalDetachParams)?.TerminalId, reply, Stopwatch.GetTimestamp()));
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

            List<QueuedInput>? failedInputs = null;
            lock (_inputGate)
            {
                _inputFailedError = error;
                if (_inputQueue.Count > 0)
                {
                    failedInputs = new List<QueuedInput>(_inputQueue.Count);
                    foreach (var item in _inputQueue)
                    {
                        item.Node = null;
                        item.Dequeued = true;
                        failedInputs.Add(item);
                    }
                    _inputQueue.Clear();
                }
                _inputActive = false;
            }

            if (failedInputs is not null)
            {
                foreach (var item in failedInputs)
                    item.Completion.TrySetException(error);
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
    private readonly NetworkQualityMonitor _networkQuality = new();

    public ThyraWsClient() : this(RequestTimeout) { }

    internal ThyraWsClient(TimeSpan pipelinedReplyTimeout) => _pipelinedReplyTimeout = pipelinedReplyTimeout;

    internal int PendingCount => _transport?.PendingCount ?? 0;

    internal async Task<IDisposable> HoldSendGateForTestingAsync(CancellationToken cancellationToken = default)
    {
        var transport = _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        await transport.SendGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        return new GateReleaser(transport.SendGate);
    }

    internal static TimeSpan ApplyReconnectJitter(TimeSpan baseDelay)
    {
        double factor = 0.8 + Random.Shared.NextDouble() * 0.4;
        return TimeSpan.FromMilliseconds(Math.Max(50, baseDelay.TotalMilliseconds * factor));
    }

    internal static TimeSpan NextReconnectDelay(TimeSpan currentDelay) =>
        TimeSpan.FromMilliseconds(Math.Min(currentDelay.TotalMilliseconds * 2, MaxReconnectDelay.TotalMilliseconds));

    private readonly SemaphoreSlim _lifecycle = new(1);
    private CancellationTokenSource? _lifetime;
    private Task? _connectionLoop;
    private volatile Transport? _transport;
    private volatile BridgeConnectionState _state = BridgeConnectionState.Disconnected;
    private bool _disposed;
    private long _requestId;
    private int _latencyMs = -1;
    private readonly object _collaborationGate = new();
    private readonly Dictionary<string, (int? Generation, CollaborationSnapshotInfo Snapshot)> _collaboration =
        new(StringComparer.Ordinal);

    public BridgeConnectionState State => _state;
    public BridgePrincipalInfo? Principal { get; private set; }
    public string? DefaultConnectionId { get; private set; }
    public string? ParticipantId { get; private set; }
    /// <summary>Set by <see cref="GetBridgeIdentityAsync"/>; cleared on disconnect.</summary>
    public BridgeIdentityInfo? Identity { get; private set; }
    public string? LastError { get; private set; }
    public NetworkQualitySnapshot NetworkQuality => _networkQuality.Snapshot;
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
    public event Action<NetworkQualitySnapshot>? NetworkQualityChanged;
    public event Action<BridgePrincipalInfo>? HelloReceived;
    public event Action<TerminalFrameData>? TerminalFrameReceived;
    public event Action<TerminalClosedInfo>? TerminalClosed;
    public event Action<TerminalClipboardInfo>? TerminalClipboardReceived;
    public event Action<string, string, JsonElement>? HerdrEventReceived;
    public event Action<BridgeIdentityInfo>? BridgeIdentityReceived;
    /// <summary>
    /// The connection's latest presence snapshot, from RPC replies, <c>collaboration.updated</c>, and
    /// <c>collaboration.focus</c>/<c>collaboration.display</c> applied to the previous snapshot.
    /// </summary>
    public event Action<string, CollaborationSnapshotInfo>? CollaborationSnapshotReceived;
    public event Action<string, IReadOnlyList<Wire.CollaborationDisplayOwner>>? DisplayOwnersReceived;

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
        CancellationToken cancellationToken = default) =>
        CallWithTimeoutAsync(method, parameters, connectionId, connectionGeneration, RequestTimeout, cancellationToken);

    private Task<JsonElement> CallWithTimeoutAsync(
        string method, object? parameters, string? connectionId, int? connectionGeneration, TimeSpan timeout,
        CancellationToken cancellationToken, Transport? transport = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        transport ??= _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        cancellationToken.ThrowIfCancellationRequested();
        if (connectionId is not null && connectionGeneration is null
            && transport.Generations.TryGetValue(connectionId, out var generation))
            connectionGeneration = generation;

        if ((connectionId is null) != (connectionGeneration is null))
            throw new ArgumentException("Scoped RPCs require a connection ID and generation.");

        if (connectionId is not null && connectionGeneration is int scopedGeneration)
            ObserveGeneration(transport, connectionId, scopedGeneration);

        return CallOnAsync(transport, method, parameters, connectionId, connectionGeneration, timeout,
            cancellationToken);
    }

    public async Task<IReadOnlyList<HerdrConnectionInfo>> ListConnectionsAsync(
        CancellationToken cancellationToken = default)
    {
        var transport = _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        var result = await CallOnAsync(transport, Wire.RpcMethod.ConnectionsList, null, null, null, RequestTimeout, cancellationToken)
            .ConfigureAwait(false);
        var connections = ProtocolJson.ReadConnections(result);
        foreach (var connection in connections)
            if (connection.Generation > 0)
                ObserveGeneration(transport, connection.Id, connection.Generation);
        return connections;
    }

    public Task<JsonElement> GetBridgeStatusAsync(CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.BridgeStatus, cancellationToken: cancellationToken);

    public async Task<IReadOnlyList<WorkspaceInfo>> ListWorkspacesAsync(
        string connectionId, int generation, CancellationToken cancellationToken = default) =>
        ProtocolJson.ReadWorkspaces(await CallAsync(Wire.RpcMethod.WorkspaceList, null, connectionId, generation, cancellationToken)
            .ConfigureAwait(false));

    public async Task<IReadOnlyList<Wire.Tab>> ListTabsAsync(
        string connectionId, int generation, CancellationToken cancellationToken = default) =>
        ProtocolJson.ReadTabs(await CallAsync(Wire.RpcMethod.TabList, null, connectionId, generation, cancellationToken)
            .ConfigureAwait(false));

    public async Task<IReadOnlyList<PaneInfo>> ListPanesAsync(
        string connectionId, int generation, CancellationToken cancellationToken = default) =>
        ProtocolJson.ReadPanes(await CallAsync(Wire.RpcMethod.PaneList, null, connectionId, generation, cancellationToken)
            .ConfigureAwait(false));

    public Task<JsonElement> CreateWorkspaceAsync(
        string connectionId, int generation, string? label = null, string? cwd = null,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.WorkspaceCreate, new Wire.WorkspaceCreateParams { Label = label, Cwd = cwd },
            connectionId, generation, cancellationToken);

    public Task<JsonElement> RenameWorkspaceAsync(
        string connectionId, int generation, string workspaceId, string label,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.WorkspaceRename, new Wire.WorkspaceRenameParams { WorkspaceId = workspaceId, Label = label }, connectionId, generation, cancellationToken);

    public Task<JsonElement> CloseWorkspaceAsync(
        string connectionId, int generation, string workspaceId, CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.WorkspaceClose, new Wire.WorkspaceCloseParams { WorkspaceId = workspaceId }, connectionId, generation, cancellationToken);

    public Task<JsonElement> CreateTabAsync(
        string connectionId, int generation, string workspaceId, string? label = null,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.TabCreate, new Wire.TabCreateParams { WorkspaceId = workspaceId, Label = label },
            connectionId, generation, cancellationToken);

    public Task<JsonElement> SplitPaneAsync(
        string connectionId, int generation, string paneId, string direction,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneSplit, new Wire.PaneSplitParams { TargetPaneId = paneId, Direction = direction }, connectionId, generation, cancellationToken);

    public Task<JsonElement> RenamePaneAsync(
        string connectionId, int generation, string paneId, string label,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneRename, new Wire.PaneRenameParams { PaneId = paneId, Label = label }, connectionId, generation, cancellationToken);

    public Task<JsonElement> ClosePaneAsync(
        string connectionId, int generation, string paneId, CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneClose, new Wire.PaneCloseParams { PaneId = paneId }, connectionId, generation, cancellationToken);

    public async Task<Wire.PaneLayout?> GetPaneLayoutAsync(
        string connectionId, int generation, string paneId, CancellationToken cancellationToken = default)
    {
        var result = await CallAsync(Wire.RpcMethod.PaneLayout, new Wire.PaneLayoutParams { PaneId = paneId }, connectionId, generation, cancellationToken)
            .ConfigureAwait(false);
        return ProtocolJson.ReadPaneLayout(result);
    }

    public Task<JsonElement> ResizePaneAsync(
        string connectionId, int generation, string paneId, string direction, double amount,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneResize, new Wire.PaneResizeParams { PaneId = paneId, Direction = direction, Amount = Math.Clamp(amount, 0.01, 0.5) },
            connectionId, generation, cancellationToken);

    public Task<JsonElement> ZoomPaneAsync(
        string connectionId, int generation, string paneId, CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneZoom, new Wire.PaneZoomParams { PaneId = paneId }, connectionId, generation, cancellationToken);

    /// <remarks>The bridge authorizes swaps only when both panes are named as source and target.</remarks>
    public Task<JsonElement> SwapPanesAsync(
        string connectionId, int generation, string paneId, string targetPaneId,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneSwap, new Wire.PaneSwapParams { SourcePaneId = paneId, TargetPaneId = targetPaneId }, connectionId, generation,
            cancellationToken);

    public Task<JsonElement> FocusPaneDirectionAsync(
        string connectionId, int generation, string paneId, string direction,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneFocusDirection, new Wire.PaneFocusDirectionParams { PaneId = paneId, Direction = direction }, connectionId, generation, cancellationToken);

    public Task<JsonElement> FocusTerminalAsync(
        string connectionId, int generation, string terminalId, CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.TerminalFocus, new Wire.TerminalFocusParams { TerminalId = terminalId }, connectionId, generation, cancellationToken);

    /// <summary>
    /// The link under a cell of the frame named by <paramref name="linkFrame"/> (<see cref="TerminalFrameData.LinkFrame"/>).
    /// Null when that frame has moved on, the terminal cannot resolve links, or Thyra does not answer promptly.
    /// </summary>
    public async Task<Wire.TerminalLinkResolveResult?> ResolveTerminalLinkAsync(
        string connectionId, int generation, string terminalId, string linkFrame, int row, int col,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(terminalId);
        if (string.IsNullOrEmpty(linkFrame) || row < 0 || col < 0)
            return null;
        try
        {
            var result = await CallWithTimeoutAsync(Wire.RpcMethod.TerminalLinkResolve, new Wire.TerminalLinkResolveParams
            {
                TerminalId = terminalId,
                Frame = linkFrame,
                Row = row,
                Col = col,
            }, connectionId, generation, LinkResolveTimeout, cancellationToken).ConfigureAwait(false);
            return ProtocolJson.ReadResolvedTerminalLink(result);
        }
        catch (Exception ex) when (ex is BridgeRpcException or TimeoutException)
        {
            return null;
        }
    }

    public async Task<Wire.TerminalHistoryData> GetTerminalHistoryAsync(
        string connectionId, int generation, string paneId, int lines = 300,
        CancellationToken cancellationToken = default)
    {
        var clamped = Math.Clamp(lines, 1, 1000);
        var result = await CallAsync(Wire.RpcMethod.TerminalHistory, new Wire.TerminalHistoryParams { PaneId = paneId, Lines = clamped }, connectionId, generation,
                cancellationToken)
            .ConfigureAwait(false);
        return ProtocolJson.ReadTerminalHistory(result);
    }

    public Task<JsonElement> ConfigureTerminalStreamAsync(
        string connectionId, int generation, string terminalId, int? minFrameIntervalMs = null, bool? paused = null,
        CancellationToken cancellationToken = default) =>
        ConfigureTerminalStreamAsync(connectionId, generation, terminalId, minFrameIntervalMs, paused, resync: false,
            cancellationToken);

    /// <param name="resync">Asks for a full frame, for a viewer that no longer holds the screen it paused on.</param>
    public Task<JsonElement> ConfigureTerminalStreamAsync(
        string connectionId, int generation, string terminalId, int? minFrameIntervalMs, bool? paused, bool resync,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(terminalId);
        var parameters = new Wire.TerminalStreamParams
        {
            TerminalId = terminalId, Paused = paused, Resync = resync ? true : null,
            MinFrameIntervalMs = minFrameIntervalMs is int interval ? Math.Clamp(interval, 0, 10000) : null,
        };
        return CallAsync(Wire.RpcMethod.TerminalStream, parameters, connectionId, generation, cancellationToken);
    }

    public Task<JsonElement> ScrollTerminalAsync(
        string connectionId, int generation, string terminalId, string direction, int lines,
        int? column = null, int? row = null, string source = "wheel",
        CancellationToken cancellationToken = default)
    {
        var parameters = new Wire.TerminalScrollParams
        {
            TerminalId = terminalId, Direction = direction == "up" ? "up" : "down",
            Lines = Math.Max(1, lines), Source = source, Column = column, Row = row,
        };
        return CallAsync(Wire.RpcMethod.TerminalScroll, parameters, connectionId, generation, cancellationToken);
    }

    public Task<JsonElement> SendPaneTextAsync(
        string connectionId, int generation, string paneId, string text, CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneSendText, new Wire.PaneSendTextParams { PaneId = paneId, Text = text }, connectionId, generation, cancellationToken);

    /// <summary>
    /// Pastes text the way the web terminal does: Herdr applies bracketed paste from the PTY's own mode,
    /// so multi-line text never runs line by line in a shell that asked for bracketed paste.
    /// </summary>
    public Task<JsonElement> SendPaneInputTextAsync(
        string connectionId, int generation, string paneId, string text, CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.PaneSendInput, new Wire.PaneSendInputParams { PaneId = paneId, Text = NormalizePasteLineEndings(text), Keys = Array.Empty<string>() },
            connectionId, generation, cancellationToken);

    public static string NormalizePasteLineEndings(string text) => VtInputEncoder.NormalizePasteLineEndings(text);

    /// <param name="preserveSize">
    /// Attach without resizing the pane: a viewer, or a device typing into a pane another device displays.
    /// </param>
    public Task<JsonElement> AttachTerminalAsync(
        string connectionId, int generation, string terminalId, string paneId, int cols, int rows,
        TerminalThemePalette? theme = null, bool follow = false, bool preserveSize = false,
        CancellationToken cancellationToken = default)
    {
        theme ??= TerminalThemePresets.Resolve(null, isSystemDark: true);
        cancellationToken.ThrowIfCancellationRequested();
        var transport = _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        var parameters = new Wire.TerminalAttachParams
        {
            TerminalId = terminalId, PaneId = paneId, Cols = cols, Rows = rows,
            FrameDelta = true, Encoding = transport.StreamAnsi ? Wire.StreamEncoding.Ansi : null,
            DeltaV2 = transport.StreamDeltaV2 ? true : null,
            Adaptive = transport.StreamAdaptive ? true : null,
            Follow = follow, PreserveSize = preserveSize,
            HostTheme = new Wire.HostTheme
            {
                Appearance = theme.IsDark ? "dark" : "light",
                Foreground = TerminalThemePresets.ToHexRgb(theme.ForegroundArgb),
                Background = TerminalThemePresets.ToHexRgb(theme.BackgroundArgb),
                Cursor = TerminalThemePresets.ToHexRgb(theme.CursorArgb),
                Palette = theme.Ansi16Argb.Select(TerminalThemePresets.ToHexRgb).ToArray(),
            },
        };
        return CallWithTimeoutAsync(Wire.RpcMethod.TerminalAttach, parameters, connectionId, generation,
            RequestTimeout, cancellationToken, transport);
    }

    public Task<JsonElement> DetachTerminalAsync(
        string connectionId, int generation, string terminalId, CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.TerminalDetach, new Wire.TerminalDetachParams { TerminalId = terminalId }, connectionId, generation, cancellationToken);

    public Task<JsonElement> ResizeTerminalAsync(
        string connectionId, int generation, string terminalId, int cols, int rows,
        CancellationToken cancellationToken = default) =>
        CallAsync(Wire.RpcMethod.TerminalResize, new Wire.TerminalResizeParams { TerminalId = terminalId, Cols = cols, Rows = rows }, connectionId, generation, cancellationToken);

    /// <summary>
    /// Asks the bridge which person and device this client is (call after every hello) and raises
    /// <see cref="BridgeIdentityReceived"/>. Null when the bridge could not resolve one.
    /// </summary>
    public async Task<BridgeIdentityInfo?> GetBridgeIdentityAsync(CancellationToken cancellationToken = default)
    {
        var result = await CallAsync(Wire.RpcMethod.BridgeIdentity, new Wire.BridgeIdentityParams { Hints = DeviceHints() },
            cancellationToken: cancellationToken).ConfigureAwait(false);
        if (ProtocolJson.ReadBridgeIdentity(result) is not { } identity)
            return null;
        Identity = identity;
        Publish(BridgeIdentityReceived, identity);
        return identity;
    }

    /// <summary>The latest snapshot this client saw for a connection, or null.</summary>
    public CollaborationSnapshotInfo? GetCachedCollaborationSnapshot(string connectionId)
    {
        lock (_collaborationGate)
            return _collaboration.TryGetValue(connectionId, out var cached) ? cached.Snapshot : null;
    }

    public async Task<CollaborationSnapshotInfo> GetCollaborationSnapshotAsync(
        string connectionId, int generation, CancellationToken cancellationToken = default)
    {
        var result = await CallAsync(Wire.RpcMethod.CollaborationList, null, connectionId, generation, cancellationToken)
            .ConfigureAwait(false);
        return AcceptSnapshotReply(Wire.RpcMethod.CollaborationList, connectionId, generation, result);
    }

    /// <summary>
    /// Registers or refreshes this client's presence (<c>collaboration.update</c>); send it every
    /// <see cref="PresenceHeartbeatInterval"/> and whenever focus or typing changes. The bridge
    /// replaces the participant id, role, name and color with the ones it assigned this socket.
    /// </summary>
    /// <param name="activity">"active", "idle" or "away".</param>
    public async Task<CollaborationSnapshotInfo> UpdateCollaborationPresenceAsync(
        string connectionId, int generation, string participantId, string displayName, string color,
        string activity, string? workspaceId, string? tabId, string? paneId, bool typing = false,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(participantId);
        var parameters = new Wire.CollaborationUpdateParams
        {
            ParticipantId = participantId, DisplayName = displayName, Color = color, Role = "editor",
            Activity = activity is "idle" or "away" ? activity : "active", Surface = CollaborationSurface,
            Typing = typing,
            WorkspaceId = string.IsNullOrEmpty(workspaceId) ? null : workspaceId,
            TabId = string.IsNullOrEmpty(tabId) ? null : tabId,
            PaneId = string.IsNullOrEmpty(paneId) ? null : paneId,
        };
        var result = await CallAsync(Wire.RpcMethod.CollaborationUpdate, parameters, connectionId, generation, cancellationToken)
            .ConfigureAwait(false);
        return AcceptSnapshotReply(Wire.RpcMethod.CollaborationUpdate, connectionId, generation, result);
    }

    /// <summary>
    /// Takes control of a pane ("Take control" / "Type here"), protected from other people's takeovers
    /// for <see cref="PaneControlProtectMs"/>, then republishes the snapshot. Refresh presence first:
    /// the bridge grants claims only to registered participants.
    /// </summary>
    /// <param name="takeDisplay">
    /// Also take the display for this window, overriding any device pin.
    /// </param>
    /// <param name="pinDisplay">Pin the display here ("Display on this device") instead of taking it.</param>
    public async Task<PaneClaimResult> ClaimPaneControlAsync(
        string connectionId, int generation, string paneId, string participantId, bool takeDisplay,
        bool pinDisplay = false, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(paneId);
        ArgumentException.ThrowIfNullOrEmpty(participantId);
        var result = await CallAsync(Wire.RpcMethod.CollaborationClaim, new Wire.CollaborationClaimParams
        {
            PaneId = paneId,
            ParticipantId = participantId,
            Takeover = true,
            ProtectMs = PaneControlProtectMs,
        }, connectionId, generation, cancellationToken).ConfigureAwait(false);
        if (!result.Flag("granted"))
            return new PaneClaimResult(false, null, null);

        IReadOnlyList<Wire.CollaborationDisplayOwner>? owners = null;
        if (takeDisplay || pinDisplay)
            owners = await SetPaneDisplayOwnerAsync(connectionId, generation, paneId, pinDisplay, cancellationToken)
                .ConfigureAwait(false);
        var snapshot = await GetCollaborationSnapshotAsync(connectionId, generation, cancellationToken)
            .ConfigureAwait(false);
        return new PaneClaimResult(true, snapshot, owners);
    }

    /// <summary>Releases the input claim independently of the display and republishes the snapshot; false when this client held no claim.</summary>
    public async Task<bool> ReleasePaneControlAsync(
        string connectionId, int generation, string paneId, string participantId,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(paneId);
        ArgumentException.ThrowIfNullOrEmpty(participantId);
        var result = await CallAsync(Wire.RpcMethod.CollaborationRelease, new Wire.CollaborationReleaseParams
        {
            PaneId = paneId,
            ParticipantId = participantId,
        }, connectionId, generation, cancellationToken).ConfigureAwait(false);
        await GetCollaborationSnapshotAsync(connectionId, generation, cancellationToken).ConfigureAwait(false);
        return result.Flag("released");
    }

    /// <summary>
    /// Makes this device the one that sizes the pane: <paramref name="pinned"/> keeps it for the device
    /// ("Display on this device"), otherwise it lasts until another device takes it. The bridge
    /// identifies the device by this socket.
    /// </summary>
    public Task<IReadOnlyList<Wire.CollaborationDisplayOwner>> SetPaneDisplayOwnerAsync(
        string connectionId, int generation, string paneId, bool pinned, CancellationToken cancellationToken = default) =>
        PaneDisplayAsync(connectionId, generation, paneId, pinned ? "pin" : "take", cancellationToken);

    public Task<IReadOnlyList<Wire.CollaborationDisplayOwner>> ClearPaneDisplayOwnerAsync(
        string connectionId, int generation, string paneId, CancellationToken cancellationToken = default) =>
        PaneDisplayAsync(connectionId, generation, paneId, "release", cancellationToken);

    /// <summary>Foreground activity and background release respect device pins.</summary>
    public Task<IReadOnlyList<Wire.CollaborationDisplayOwner>> UpdatePaneDisplayActivityAsync(
        string connectionId, int generation, string paneId, bool active, bool reconnect = false,
        CancellationToken cancellationToken = default) =>
        PaneDisplayAsync(connectionId, generation, paneId, !active ? "release" : reconnect ? "join" : "take",
            cancellationToken, automatic: true);

    private async Task<IReadOnlyList<Wire.CollaborationDisplayOwner>> PaneDisplayAsync(
        string connectionId, int generation, string paneId, string action, CancellationToken cancellationToken,
        bool? automatic = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(paneId);
        var result = await CallAsync(Wire.RpcMethod.TerminalDisplay, new Wire.TerminalDisplayParams
        {
            PaneId = paneId,
            Action = action,
            Automatic = automatic,
        }, connectionId, generation, cancellationToken).ConfigureAwait(false);
        var owners = ProtocolJson.ReadDisplayOwners(result.Field("display_owners"))
            ?? throw new BridgeRpcException(Wire.RpcMethod.TerminalDisplay, "Thyra returned invalid display owners.");
        PublishDisplayOwners(connectionId, generation, owners);
        return owners;
    }

    /// <param name="path">Checkout-relative, or an absolute host path (<c>/…</c>, <c>C:\…</c>, <c>~/…</c>).</param>
    public async Task<Wire.FileExplorerList> ListWorkspaceFilesAsync(
        string connectionId, int generation, string workspaceId, string? path = null, bool showHidden = false,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(workspaceId);
        var parameters = new Wire.FileListParams
        {
            WorkspaceId = workspaceId, Path = path ?? "", ShowHidden = showHidden,
            Scope = IsFilesystemPath(path) ? "filesystem" : null,
        };
        return ProtocolJson.ReadFileList(await CallAsync(Wire.RpcMethod.FileList, parameters, connectionId, generation,
            cancellationToken).ConfigureAwait(false));
    }

    /// <summary>A file's preview (<c>file.read</c>): text up to <see cref="MaxFilePreviewBytes"/>, or binary metadata.</summary>
    public async Task<Wire.FilePreview> ReadWorkspaceFileAsync(
        string connectionId, int generation, string workspaceId, string path,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(workspaceId);
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        var parameters = new Wire.FileReadParams
        {
            WorkspaceId = workspaceId, Path = path, Scope = IsFilesystemPath(path) ? "filesystem" : null,
        };
        return ProtocolJson.ReadFilePreview(await CallAsync(Wire.RpcMethod.FileRead, parameters, connectionId, generation,
            cancellationToken).ConfigureAwait(false));
    }

    /// <summary>The file's text, or null for binary files and directories.</summary>
    public async Task<string?> ReadWorkspaceFileTextAsync(
        string connectionId, int generation, string workspaceId, string path,
        CancellationToken cancellationToken = default)
    {
        var preview = await ReadWorkspaceFileAsync(connectionId, generation, workspaceId, path, cancellationToken)
            .ConfigureAwait(false);
        return preview.Binary || preview.Type == "directory" ? null : preview.Text;
    }

    /// <summary>
    /// Which of the paths a terminal showed name existing files (<c>file.resolve</c>), as candidate → path.
    /// Absent candidates do not exist or could not be checked.
    /// </summary>
    public async Task<IReadOnlyDictionary<string, string>> ResolveWorkspaceFilesAsync(
        string connectionId, int generation, string workspaceId, IReadOnlyList<string> paths,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(workspaceId);
        var candidates = paths.Where(path => !string.IsNullOrWhiteSpace(path)).Distinct(StringComparer.Ordinal)
            .Take(MaxFileResolutionCandidates).ToArray();
        var resolved = new Dictionary<string, string>(StringComparer.Ordinal);
        if (candidates.Length == 0)
            return resolved;
        var result = await CallAsync(Wire.RpcMethod.FileResolve, new Wire.FileResolveParams
        {
            WorkspaceId = workspaceId,
            Paths = candidates,
        }, connectionId, generation, cancellationToken).ConfigureAwait(false);
        foreach (var file in ProtocolJson.ReadResolvedWorkspaceFiles(result))
            if (candidates.Contains(file.Candidate, StringComparer.Ordinal))
                resolved.TryAdd(file.Candidate, file.Path);
        return resolved;
    }

    /// <summary>Host paths (absolute or <c>~</c>) use the filesystem scope; others are checkout-relative.</summary>
    public static bool IsFilesystemPath(string? path) =>
        path is { Length: > 0 }
        && (path[0] == '/'
            || (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && path[2] is '\\' or '/')
            || path == "~" || path.StartsWith("~/", StringComparison.Ordinal));

    /// <summary>
    /// Downloads a workspace or host file through <c>/api/connections/{id}/file/download</c> using the
    /// bridge's authenticated HTTP pipeline (avoiding browser cross-site restrictions for inline previews).
    /// </summary>
    public async Task<(byte[] Bytes, string? ContentType)> DownloadWorkspaceFileBytesAsync(
        string serverUrl, string? authCookie, string connectionId, int generation, string workspaceId, string path,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionId);
        ArgumentOutOfRangeException.ThrowIfNegative(generation);
        ArgumentException.ThrowIfNullOrWhiteSpace(workspaceId);
        ArgumentException.ThrowIfNullOrWhiteSpace(path);

        var (origin, cookie) = GetHttpScope(serverUrl, authCookie);
        var url = WorkspaceUrlBuilder.BuildDownloadFileUrl(serverUrl, connectionId, generation, workspaceId, path, inline: true)
            ?? throw new ArgumentException("Could not build a file download URL for this connection.", nameof(path));
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(url));
        request.Headers.TryAddWithoutValidation("Origin", origin);
        if (cookie is not null)
            request.Headers.TryAddWithoutValidation("Cookie", cookie);

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(ImageUploadTimeout);
        try
        {
            using var response = await WebSocketHttp.SendAsync(request, deadline.Token).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode)
            {
                var body = await ReadBoundedTextAsync(response.Content, deadline.Token).ConfigureAwait(false);
                var detail = ReadJsonError(body) ?? body.Trim();
                if (detail.Length > 300)
                    detail = detail[..300];
                var status = $"{(int)response.StatusCode} {response.ReasonPhrase}".TrimEnd();
                throw new InvalidOperationException(detail.Length == 0
                    ? $"File preview failed ({status})."
                    : $"File preview failed ({status}): {detail}");
            }

            await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token).ConfigureAwait(false);
            using var buffer = new MemoryStream();
            var chunk = new byte[16 * 1024];
            while (true)
            {
                int read = await stream.ReadAsync(chunk, deadline.Token).ConfigureAwait(false);
                if (read == 0)
                    break;
                if (buffer.Length + read > MaxImageUploadBytes)
                    throw new InvalidOperationException("The file is larger than Thyra's 25 MB inline preview limit.");
                buffer.Write(chunk, 0, read);
            }

            return (buffer.ToArray(), response.Content.Headers.ContentType?.MediaType);
        }
        catch (OperationCanceledException ex) when (!cancellationToken.IsCancellationRequested)
        {
            throw new TimeoutException("Thyra did not finish loading the file preview in time.", ex);
        }
    }

    /// <summary>
    /// Stores an image on the connection's host through its HTTP upload endpoint and returns the host path.
    /// The upload never writes to a terminal; callers decide where the path goes.
    /// </summary>
    public async Task<string> UploadImageAsync(
        string serverUrl, string? authCookie, string connectionId, int generation,
        ReadOnlyMemory<byte> imageBytes, string extension = "png", string contentType = "image/png",
        CancellationToken cancellationToken = default)
    {
        if (imageBytes.Length == 0)
            throw new ArgumentException("The image is empty.", nameof(imageBytes));
        if (imageBytes.Length > MaxImageUploadBytes)
            throw new ArgumentException("The image is larger than Thyra's 25 MB upload limit.", nameof(imageBytes));
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionId);
        ArgumentOutOfRangeException.ThrowIfNegative(generation);

        var (origin, cookie) = GetHttpScope(serverUrl, authCookie);
        var uploadUri = new Uri(
            $"{origin}/api/connections/{Uri.EscapeDataString(connectionId)}/upload-image" +
            $"?connection_generation={generation.ToString(CultureInfo.InvariantCulture)}");
        if (!MediaTypeHeaderValue.TryParse(contentType, out var mediaType)
            || !mediaType.MediaType!.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
            mediaType = new MediaTypeHeaderValue("image/png");

        using var request = new HttpRequestMessage(HttpMethod.Post, uploadUri);
        request.Content = new ReadOnlyMemoryContent(imageBytes);
        request.Content.Headers.ContentType = mediaType;
        request.Headers.TryAddWithoutValidation("x-image-ext", SanitizeImageExtension(extension));
        // Allow a slow uplink (16 KiB/s) without extending unrelated RPC deadlines.
        var uploadTimeout = ImageUploadTimeout + TimeSpan.FromSeconds(imageBytes.Length / 16384.0);
        var reply = await SendHttpAsync(request, origin, cookie, uploadTimeout, "image upload", cancellationToken)
            .ConfigureAwait(false);
        return ReadUploadedImagePath(reply.SuccessBody("Image upload"));
    }

    /// <summary>Whether this server can transcribe dictation (<c>GET /api/voice/status</c>).</summary>
    public async Task<VoiceStatusInfo> GetVoiceStatusAsync(
        string serverUrl, string? authCookie, CancellationToken cancellationToken = default)
    {
        var (origin, cookie) = GetHttpScope(serverUrl, authCookie);
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri($"{origin}/api/voice/status"));
        var reply = await SendHttpAsync(request, origin, cookie, VoiceStatusTimeout, "voice status check",
            cancellationToken).ConfigureAwait(false);
        if (!reply.IsSuccess)
            return new VoiceStatusInfo(false, null, false, null);
        try
        {
            using var document = JsonDocument.Parse(reply.Body);
            return ProtocolJson.ReadVoiceStatus(document.RootElement);
        }
        catch (JsonException)
        {
            return new VoiceStatusInfo(false, null, false, null);
        }
    }

    /// <summary>
    /// Transcribes one 16 kHz mono PCM16 WAV (<c>POST /api/voice/transcribe</c>), retrying while the
    /// server's recognizer is busy, and returns the trimmed text.
    /// </summary>
    public async Task<string> TranscribeVoiceWavAsync(
        string serverUrl, string? authCookie, byte[] wavBytes, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(wavBytes);
        if (VoiceWav.Validate(wavBytes) is { } invalid)
            throw new ArgumentException($"Thyra cannot send this recording: {invalid}.", nameof(wavBytes));
        var (origin, cookie) = GetHttpScope(serverUrl, authCookie);
        for (var attempt = 0; ; attempt++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, new Uri($"{origin}/api/voice/transcribe"));
            request.Content = new ByteArrayContent(wavBytes);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("audio/wav");
            var reply = await SendHttpAsync(request, origin, cookie, VoiceTranscribeTimeout, "transcription",
                cancellationToken).ConfigureAwait(false);
            if (reply.Status == HttpStatusCode.TooManyRequests && attempt < VoiceBusyRetries)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(800 * (attempt + 1)), cancellationToken)
                    .ConfigureAwait(false);
                continue;
            }
            return (ReadJsonString(reply.SuccessBody("Transcription"), "text") ?? "").Trim();
        }
    }

    /// <summary>Rewrites dictated text with the server's cleanup model (<c>POST /api/voice/cleanup</c>).</summary>
    /// <param name="mode">"tidy", "verbatim", "typeset" or "polish".</param>
    public async Task<VoiceCleanupResult> CleanupVoiceTextAsync(
        string serverUrl, string? authCookie, string text, string mode = "typeset",
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(text);
        if (mode is not ("tidy" or "verbatim" or "typeset" or "polish"))
            throw new ArgumentException("Voice cleanup mode must be tidy, verbatim, typeset or polish.", nameof(mode));
        var (origin, cookie) = GetHttpScope(serverUrl, authCookie);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri($"{origin}/api/voice/cleanup"));
        request.Content = new StringContent(JsonSerializer.Serialize(new { text, mode }), Encoding.UTF8,
            "application/json");
        var reply = await SendHttpAsync(request, origin, cookie, VoiceCleanupTimeout, "voice cleanup",
            cancellationToken).ConfigureAwait(false);
        var body = reply.SuccessBody("Voice cleanup");
        return new VoiceCleanupResult(ReadJsonString(body, "text") ?? "", ReadJsonString(body, "model"));
    }

    private readonly record struct HttpReply(HttpStatusCode Status, string? Reason, string Body)
    {
        public bool IsSuccess => (int)Status is >= 200 and < 300;

        public string SuccessBody(string operation)
        {
            if (IsSuccess)
                return Body;
            var detail = ReadJsonError(Body) ?? Body.Trim();
            if (detail.Length > 300)
                detail = detail[..300];
            var status = $"{(int)Status} {Reason}".TrimEnd();
            throw new InvalidOperationException(detail.Length == 0
                ? $"{operation} failed ({status})."
                : $"{operation} failed ({status}): {detail}");
        }
    }

    private static (string Origin, string? Cookie) GetHttpScope(string serverUrl, string? authCookie)
    {
        var (endpoint, origin) = GetEndpoint(serverUrl);
        var cookie = string.IsNullOrWhiteSpace(authCookie) ? null : authCookie.Trim();
        if (cookie is not null && (authCookie!.Any(char.IsControl) || (endpoint.Scheme != "wss" && !endpoint.IsLoopback)))
            throw new ArgumentException("Use a single-line cookie and HTTPS for remote servers.", nameof(authCookie));
        return (origin, cookie);
    }

    /// <param name="operation">Lower-case noun for the timeout message, e.g. "image upload".</param>
    private static async Task<HttpReply> SendHttpAsync(
        HttpRequestMessage request, string origin, string? cookie, TimeSpan timeout, string operation,
        CancellationToken cancellationToken)
    {
        request.Headers.TryAddWithoutValidation("Origin", origin);
        if (cookie is not null)
            request.Headers.TryAddWithoutValidation("Cookie", cookie);

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout);
        try
        {
            using var response = await WebSocketHttp.SendAsync(request, deadline.Token).ConfigureAwait(false);
            var body = await ReadBoundedTextAsync(response.Content, deadline.Token).ConfigureAwait(false);
            return new HttpReply(response.StatusCode, response.ReasonPhrase, body);
        }
        catch (OperationCanceledException ex) when (!cancellationToken.IsCancellationRequested)
        {
            throw new TimeoutException($"Thyra did not finish the {operation} in time.", ex);
        }
    }

    private static string? ReadJsonString(string body, string field)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            return document.RootElement.Text(field);
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException("Thyra's reply was not valid JSON.", ex);
        }
    }

    public Task<JsonElement> SendTerminalInputAsync(
        string connectionId, int generation, string terminalId, byte[] data,
        CancellationToken cancellationToken = default)
    {
        var transport = GetInputTransport(connectionId, generation, terminalId, data);
        return CallOnAsync(transport, Wire.RpcMethod.TerminalInput, null, connectionId, generation, RequestTimeout, cancellationToken,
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
            if (transport.TryAcquireFastPathInput(connectionId, generation, terminalId, data, cancellationToken,
                out var queued, out var signalDrainer))
            {
                try
                {
                    using var linked = cancellationToken.CanBeCanceled
                        ? CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, transport.Token)
                        : null;
                    var request = new Request(NextRequestId(), Wire.RpcMethod.TerminalInput, connectionId, generation, null,
                        new(terminalId, data));
                    await SendHeldAsync(transport, request, linked?.Token ?? transport.Token).ConfigureAwait(false);
                }
                finally
                {
                    transport.SendGate.Release();
                    transport.CompleteFastPathInput();
                }
                return;
            }

            if (signalDrainer)
                transport.SignalInputDrainer();

            using var cancelRegistration = cancellationToken.CanBeCanceled
                ? cancellationToken.Register(static state =>
                {
                    var (t, item) = ((Transport, QueuedInput))state!;
                    t.CancelQueuedInput(item);
                }, (transport, queued!))
                : default;
            await queued!.Completion.Task.ConfigureAwait(false);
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

    private static async ValueTask<Stream> ConnectSocketStreamAsync(
        SocketsHttpConnectionContext context, CancellationToken cancellationToken)
    {
        Socket socket = IPAddress.TryParse(context.DnsEndPoint.Host, out var address)
            ? new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp)
            : new Socket(SocketType.Stream, ProtocolType.Tcp);
        try
        {
            socket.NoDelay = true;
            socket.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.KeepAlive, true);
            if (address is not null)
                await socket.ConnectAsync(new IPEndPoint(address, context.DnsEndPoint.Port), cancellationToken)
                    .ConfigureAwait(false);
            else
                await socket.ConnectAsync(context.DnsEndPoint, cancellationToken).ConfigureAwait(false);
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    private static async Task<(ClientWebSocket Socket, bool CompressionEnabled)> ConnectSocketAsync(
        Uri endpoint, string origin, string? cookie, CancellationToken cancellationToken)
    {
        var socket = CreateWebSocket(origin, cookie, enableDeflate: true);
        try
        {
            await socket.ConnectAsync(endpoint, WebSocketHttp, cancellationToken).ConfigureAwait(false);
            return (socket, HasNegotiatedDeflate(socket));
        }
        catch (WebSocketException ex) when (!cancellationToken.IsCancellationRequested && IsDeflateNegotiationError(ex))
        {
            Debug.WriteLine($"WebSocket deflate negotiation failed, retrying uncompressed: {ex.Message}");
            socket.Dispose();
        }
        catch
        {
            socket.Dispose();
            throw;
        }

        var fallback = CreateWebSocket(origin, cookie, enableDeflate: false);
        try
        {
            await fallback.ConnectAsync(endpoint, WebSocketHttp, cancellationToken).ConfigureAwait(false);
            return (fallback, false);
        }
        catch
        {
            fallback.Dispose();
            throw;
        }
    }

    private static ClientWebSocket CreateWebSocket(string origin, string? cookie, bool enableDeflate)
    {
        var socket = new ClientWebSocket();
        socket.Options.KeepAliveInterval = HeartbeatInterval;
        socket.Options.CollectHttpResponseDetails = true;
        socket.Options.SetRequestHeader("Origin", origin);
        if (cookie is not null)
            socket.Options.SetRequestHeader("Cookie", cookie);
        if (enableDeflate)
        {
            socket.Options.DangerousDeflateOptions = new WebSocketDeflateOptions
            {
                ClientContextTakeover = true,
                ServerContextTakeover = true,
                ClientMaxWindowBits = 15,
                ServerMaxWindowBits = 15,
            };
        }
        return socket;
    }

    private static bool IsDeflateNegotiationError(WebSocketException ex) =>
        ex.WebSocketErrorCode == WebSocketError.HeaderError
        || ex.Message.Contains("deflate", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("extension", StringComparison.OrdinalIgnoreCase);

    private static bool HasNegotiatedDeflate(ClientWebSocket socket)
    {
        if (socket.Options.DangerousDeflateOptions is null || socket.HttpResponseHeaders is null)
            return false;

        foreach (var (name, values) in socket.HttpResponseHeaders)
        {
            if (!string.Equals(name, "Sec-WebSocket-Extensions", StringComparison.OrdinalIgnoreCase))
                continue;
            foreach (var value in values)
            {
                if (value.Contains("permessage-deflate", StringComparison.OrdinalIgnoreCase))
                    return true;
            }
        }
        return false;
    }

    private async Task RunAsync(
        Uri endpoint, string origin, string? cookie, TaskCompletionSource initialHello, CancellationToken cancellationToken)
    {
        var delay = InitialReconnectDelay;
        SetState(BridgeConnectionState.Connecting);
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                ClientWebSocket? socket = null;
                using var transportLifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                Transport? transport = null;
                Task? frameAckLoop = null;
                Task? inputDrainLoop = null;
                Task? heartbeat = null;
                Task? expiry = null;
                Exception? transportError = null;
                try
                {
                    var receiveBuffer = new ReceiveBuffer();
                    using (var handshake = CancellationTokenSource.CreateLinkedTokenSource(transportLifetime.Token))
                    {
                        handshake.CancelAfter(ConnectTimeout);
                        var (connectedSocket, compressionEnabled) = await ConnectSocketAsync(
                            endpoint, origin, cookie, handshake.Token).ConfigureAwait(false);
                        socket = connectedSocket;
                        transport = new Transport(socket, transportLifetime.Token, compressionEnabled);
                        using var hello = await receiveBuffer.ReadMessageAsync(socket, handshake.Token)
                            .ConfigureAwait(false);
                        AcceptHello(transport, hello.RootElement);
                    }

                    delay = InitialReconnectDelay;
                    LastError = null;
                    _transport = transport;
                    ResetNetworkQuality(transport.CompressionEnabled);
                    SetState(BridgeConnectionState.Connected);
                    Publish(HelloReceived, Principal!);
                    frameAckLoop = RunFrameAckLoopAsync(transport);
                    inputDrainLoop = RunInputDrainLoopAsync(transport);
                    expiry = ExpirePipelinedRepliesAsync(transport);
                    heartbeat = RunHeartbeatAsync(transport, transportLifetime);
                    initialHello.TrySetResult();

                    while (!transport.Token.IsCancellationRequested)
                    {
                        using var message = await receiveBuffer.ReadMessageAsync(socket, transport.Token)
                            .ConfigureAwait(false);
                        Dispatch(transport, message.RootElement);
                    }
                }
                catch (Exception ex) when (ex is IOException or WebSocketException or OperationCanceledException
                    or HttpRequestException or SocketException or JsonException or FormatException or ArgumentException
                    or InvalidOperationException or BridgeRpcException)
                {
                    transportError = ex;
                    if (!cancellationToken.IsCancellationRequested && transport?.IsStopping != true)
                    {
                        var failure = ex is OperationCanceledException && !transportLifetime.IsCancellationRequested
                            ? new TimeoutException("Timed out waiting for Thyra's WebSocket hello.", ex)
                            : ex;
                        LastError = failure.Message;
                        initialHello.TrySetException(failure);
                    }
                }
                finally
                {
                    transport?.FailPending(new IOException("Thyra's WebSocket disconnected.", transportError));
                    _transport = null;
                    if (transport is not null && socket?.State == WebSocketState.CloseReceived)
                        await SendCloseAsync(transport).ConfigureAwait(false);
                    transportLifetime.Cancel();
                    socket?.Abort();
                    if (frameAckLoop is not null)
                        await frameAckLoop.ConfigureAwait(false);
                    if (inputDrainLoop is not null)
                        await inputDrainLoop.ConfigureAwait(false);
                    if (heartbeat is not null)
                        await heartbeat.ConfigureAwait(false);
                    if (expiry is not null)
                        await expiry.ConfigureAwait(false);
                    socket?.Dispose();

                    ClearConnectionInfo();
                }

                if (cancellationToken.IsCancellationRequested || transport?.IsStopping == true)
                    break;

                SetState(initialHello.Task.IsFaulted ? BridgeConnectionState.Error : BridgeConnectionState.Reconnecting);
                await WaitForReconnectDelayAsync(ApplyReconnectJitter(delay), cancellationToken).ConfigureAwait(false);
                SetState(BridgeConnectionState.Reconnecting);
                delay = NextReconnectDelay(delay);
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

    private static async Task WaitForReconnectDelayAsync(TimeSpan delay, CancellationToken cancellationToken)
    {
        using var wake = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        void WakeAvailability(object? sender, NetworkAvailabilityEventArgs args)
        {
            if (args.IsAvailable)
                TryCancel(wake);
        }
        void WakeAddress(object? sender, EventArgs args) => TryCancel(wake);

        bool subscribed = false;
        try
        {
            try
            {
                NetworkChange.NetworkAvailabilityChanged += WakeAvailability;
                NetworkChange.NetworkAddressChanged += WakeAddress;
                subscribed = true;
            }
            catch (Exception ex) when (ex is PlatformNotSupportedException or NetworkInformationException)
            {
                Debug.WriteLine(ex.Message);
            }

            await Task.Delay(delay, wake.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
        }
        finally
        {
            if (subscribed)
            {
                try
                {
                    NetworkChange.NetworkAvailabilityChanged -= WakeAvailability;
                    NetworkChange.NetworkAddressChanged -= WakeAddress;
                }
                catch (Exception ex) when (ex is PlatformNotSupportedException or NetworkInformationException)
                {
                    Debug.WriteLine(ex.Message);
                }
            }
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
        transport.StreamAnsi = capabilities.Flag(Wire.Capability.TerminalStreamAnsi);
        transport.StreamDeltaV2 = transport.StreamAnsi && capabilities.Flag(Wire.Capability.TerminalStreamDeltaV2);
        transport.StreamAdaptive = capabilities.Flag(Wire.Capability.TerminalStreamAdaptive);
        transport.NotifyFrameAck = capabilities.Flag(Wire.Capability.TerminalFrameAckNotify);
        transport.RequiresReplyGeneration = capabilities.Flag(Wire.Capability.ConnectionRuntimeGeneration);
    }

    private void ClearConnectionInfo()
    {
        Principal = null;
        DefaultConnectionId = null;
        ParticipantId = null;
        Identity = null;
        lock (_collaborationGate)
            _collaboration.Clear();
        if (Interlocked.Exchange(ref _latencyMs, -1) != -1)
            Publish(LatencyUpdated, null);
        ResetNetworkQuality(compressionEnabled: false);
    }

    private void ResetNetworkQuality(bool compressionEnabled)
    {
        var previous = _networkQuality.Snapshot;
        var reset = _networkQuality.Reset(compressionEnabled);
        if (reset != previous)
            Publish(NetworkQualityChanged, reset);
    }

    private void RecordRttSample(Transport transport, int rttMs)
    {
        if (transport.Token.IsCancellationRequested || !ReferenceEquals(_transport, transport))
            return;

        var clamped = Math.Max(0, rttMs);
        var previous = _networkQuality.Snapshot;
        var snapshot = _networkQuality.RecordSample(clamped, transport.CompressionEnabled);
        var latency = snapshot.RttMs ?? clamped;
        if (Interlocked.Exchange(ref _latencyMs, latency) != latency)
            Publish(LatencyUpdated, latency);
        if (snapshot != previous)
            Publish(NetworkQualityChanged, snapshot);
    }

    private async Task RunHeartbeatAsync(Transport transport, CancellationTokenSource lifetime)
    {
        try
        {
            while (!transport.Token.IsCancellationRequested)
            {
                var start = Stopwatch.GetTimestamp();
                var result = await CallOnAsync(transport, Wire.RpcMethod.BridgePing, null, null, null, HeartbeatTimeout,
                        transport.Token, limitSocketWrite: true, sampleRtt: false)
                    .ConfigureAwait(false);
                transport.Token.ThrowIfCancellationRequested();
                if (!result.Flag("ok"))
                    throw new IOException("Thyra returned an invalid heartbeat reply.");

                var latency = (int)Stopwatch.GetElapsedTime(start).TotalMilliseconds;
                RecordRttSample(transport, latency);

                var interval = _networkQuality.Snapshot.Tier == NetworkQualityTier.Weak
                    ? WeakHeartbeatInterval
                    : HeartbeatInterval;
                await Task.Delay(interval, transport.Token).ConfigureAwait(false);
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

    private async Task RunFrameAckLoopAsync(Transport transport)
    {
        try
        {
            while (!transport.Token.IsCancellationRequested)
            {
                await transport.WaitForFrameAckAsync(transport.Token).ConfigureAwait(false);
                while (!transport.Token.IsCancellationRequested)
                {
                    if (transport.NotifyFrameAck)
                    {
                        await transport.SendGate.WaitAsync(transport.Token).ConfigureAwait(false);
                        TerminalAckKey resyncKey = default;
                        bool needsResync = false;
                        try
                        {
                            if (!transport.TryDequeueFrameAck(out var key, out var ack))
                                break;
                            if (transport.IsStale(key.ConnectionId, key.Generation))
                                continue;

                            if (ack.Resync)
                            {
                                resyncKey = key;
                                needsResync = true;
                            }
                            else if (ack.Seq is long seq)
                            {
                                var parameters = new TerminalWrite(key.TerminalId, Seq: seq);
                                try
                                {
                                    await SendHeldAsync(transport,
                                        new(0, Wire.RpcMethod.TerminalFrameAck, key.ConnectionId, key.Generation, null, parameters),
                                        transport.Token).ConfigureAwait(false);
                                }
                                catch (Exception ex) when (ex is IOException or WebSocketException
                                    or OperationCanceledException or InvalidOperationException or BridgeRpcException)
                                {
                                    Debug.WriteLine(ex.Message);
                                }
                            }
                        }
                        finally
                        {
                            transport.SendGate.Release();
                        }

                        if (needsResync)
                        {
                            await SendAckRequestAsync(transport, resyncKey.ConnectionId, resyncKey.Generation,
                                new(resyncKey.TerminalId, Resync: true)).ConfigureAwait(false);
                        }
                    }
                    else
                    {
                        if (!transport.TryDequeueFrameAck(out var key, out var ack))
                            break;
                        if (transport.IsStale(key.ConnectionId, key.Generation))
                            continue;

                        if (ack.Resync)
                        {
                            await SendAckRequestAsync(transport, key.ConnectionId, key.Generation,
                                new(key.TerminalId, Resync: true)).ConfigureAwait(false);
                        }
                        else if (ack.Seq is long seq)
                        {
                            await SendAckRequestAsync(transport, key.ConnectionId, key.Generation,
                                new(key.TerminalId, Seq: seq)).ConfigureAwait(false);
                        }
                    }
                }
            }
        }
        catch (OperationCanceledException) when (transport.Token.IsCancellationRequested)
        {
        }
    }

    private async Task RunInputDrainLoopAsync(Transport transport)
    {
        var batch = new List<QueuedInput>();
        try
        {
            while (!transport.Token.IsCancellationRequested)
            {
                await transport.WaitForInputAsync(transport.Token).ConfigureAwait(false);
                while (!transport.Token.IsCancellationRequested)
                {
                    await transport.SendGate.WaitAsync(transport.Token).ConfigureAwait(false);
                    bool hasBatch = false;
                    bool hasMore = false;
                    Exception? batchFailure = null;
                    try
                    {
                        hasBatch = transport.TryDequeueCoalescedInput(batch, out var payload);
                        if (!hasBatch)
                            break;

                        var first = batch[0];
                        var request = new Request(NextRequestId(), Wire.RpcMethod.TerminalInput, first.ConnectionId,
                            first.Generation, null, new(first.TerminalId, payload));
                        await SendHeldAsync(transport, request, transport.Token).ConfigureAwait(false);
                    }
                    catch (Exception ex) when (hasBatch)
                    {
                        batchFailure = ex is OperationCanceledException && transport.Token.IsCancellationRequested
                            ? transport.Disconnected(ex)
                            : ex;
                    }
                    finally
                    {
                        if (hasBatch)
                            hasMore = transport.HasMoreQueuedInputOrFinish();
                        transport.SendGate.Release();
                    }

                    if (hasBatch)
                    {
                        if (batchFailure is null)
                        {
                            for (int i = 0; i < batch.Count; i++)
                                batch[i].Completion.TrySetResult();
                        }
                        else
                        {
                            for (int i = 0; i < batch.Count; i++)
                                batch[i].Completion.TrySetException(batchFailure);
                        }
                        batch.Clear();
                    }

                    if (!hasMore)
                        break;
                }
            }
        }
        catch (OperationCanceledException) when (transport.Token.IsCancellationRequested)
        {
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
        CancellationToken cancellationToken, TerminalWrite terminal = default, bool limitSocketWrite = false,
        bool sampleRtt = true)
    {
        var request = new Request(NextRequestId(), method, connectionId, generation, parameters, terminal);
        var reply = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(transport.Token, cancellationToken);
        deadline.CancelAfter(timeout);
        var start = Stopwatch.GetTimestamp();
        try
        {
            await SendAsync(transport, request, deadline.Token, reply, limitSocketWrite ? deadline.Token : transport.Token)
                .ConfigureAwait(false);
            var result = await reply.Task.WaitAsync(deadline.Token).ConfigureAwait(false);
            if (sampleRtt)
                RecordRttSample(transport, (int)Stopwatch.GetElapsedTime(start).TotalMilliseconds);
            return result;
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
        try
        {
            await SendHeldAsync(transport, request, cancellationToken, reply, socketCancellation).ConfigureAwait(false);
        }
        finally
        {
            transport.SendGate.Release();
        }
    }

    private static async Task SendHeldAsync(
        Transport transport, Request request, CancellationToken cancellationToken,
        TaskCompletionSource<JsonElement>? reply = null, CancellationToken socketCancellation = default)
    {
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

    private void Dispatch(Transport transport, JsonElement message)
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
                DispatchFrame(transport, terminal, terminalId, connectionId, frameGeneration);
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
        {
            AcceptCollaborationEvent(connectionId, generation, name, data);
            Publish(HerdrEventReceived, (connectionId, name, data.Clone()));
        }
    }

    private void AcceptCollaborationEvent(string connectionId, int? generation, string name, JsonElement data)
    {
        switch (name)
        {
            case "collaboration.updated" or "collaboration_updated":
                if (ProtocolJson.ReadCollaborationSnapshot(data, NowUnixMs()) is { } snapshot)
                    PublishCollaborationSnapshot(connectionId, generation, snapshot);
                break;
            case "collaboration.display":
                if (ProtocolJson.ReadDisplayOwners(data.Field("display_owners")) is { } owners)
                    PublishDisplayOwners(connectionId, generation, owners);
                break;
            case "collaboration.focus":
                CollaborationSnapshotInfo? focused = null;
                lock (_collaborationGate)
                {
                    if (_collaboration.TryGetValue(connectionId, out var cached) && cached.Generation == generation
                        && ProtocolJson.ApplyCollaborationFocus(cached.Snapshot, data.Field("focus")) is { } next)
                        _collaboration[connectionId] = (generation, focused = next);
                }
                if (focused is not null)
                    Publish(CollaborationSnapshotReceived, connectionId, focused);
                break;
        }
    }

    private CollaborationSnapshotInfo AcceptSnapshotReply(
        string method, string connectionId, int generation, JsonElement result)
    {
        var snapshot = ProtocolJson.ReadCollaborationSnapshot(result, NowUnixMs())
            ?? throw new BridgeRpcException(method, "Thyra returned an invalid collaboration snapshot.");
        PublishCollaborationSnapshot(connectionId, generation, snapshot);
        return snapshot;
    }

    private void PublishCollaborationSnapshot(string connectionId, int? generation, CollaborationSnapshotInfo snapshot)
    {
        lock (_collaborationGate)
            _collaboration[connectionId] = (generation, snapshot);
        Publish(CollaborationSnapshotReceived, connectionId, snapshot);
    }

    private void PublishDisplayOwners(
        string connectionId, int? generation, IReadOnlyList<Wire.CollaborationDisplayOwner> owners)
    {
        CollaborationSnapshotInfo? merged = null;
        lock (_collaborationGate)
        {
            if (_collaboration.TryGetValue(connectionId, out var cached) && cached.Generation == generation)
                _collaboration[connectionId] = (generation, merged = cached.Snapshot with { DisplayOwners = owners });
        }
        Publish(DisplayOwnersReceived, connectionId, owners);
        if (merged is not null)
            Publish(CollaborationSnapshotReceived, connectionId, merged);
    }

    private static long NowUnixMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    /// <summary>Coarse hints that let the bridge recognize this device; no fingerprinting.</summary>
    private static Wire.DeviceHints DeviceHints()
    {
        var zone = TimeZoneInfo.Local;
        return new()
        {
            Platform = OperatingSystem.IsWindows() ? "Windows" : Environment.OSVersion.Platform.ToString(),
            Language = CultureInfo.CurrentUICulture.Name,
            Standalone = true,
            Timezone = zone.HasIanaId ? zone.Id
                : TimeZoneInfo.TryConvertWindowsIdToIanaId(zone.Id, out var iana) ? iana : null,
        };
    }

    private void DispatchFrame(
        Transport transport, JsonElement terminal, string terminalId, string connectionId, int generation)
    {
        if (terminal.Number("width") is not >= 0 || terminal.Number("height") is not >= 0
            || terminal.Field("full").ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return;

        if (!transport.Frames.TryGetValue(connectionId, out var scope) || scope.Generation != generation)
            transport.Frames[connectionId] = scope = new(generation);

        var (bytes, needsResync) = scope.Assembler.Assemble(terminalId, terminal);
        if (needsResync)
        {
            if (!scope.ResyncSent.TryGetValue(terminalId, out var sent)
                || Stopwatch.GetElapsedTime(sent) >= TimeSpan.FromSeconds(2))
            {
                scope.ResyncSent[terminalId] = Stopwatch.GetTimestamp();
                transport.EnqueueFrameAck(connectionId, generation, terminalId, seq: null, resync: true);
            }
            return;
        }

        if (bytes is null)
            return;

        scope.ResyncSent.Remove(terminalId);
        var frame = ProtocolJson.ReadFrame(connectionId, terminalId, terminal, bytes) with { ConnectionGeneration = generation };
        Publish(TerminalFrameReceived, frame);
        if (frame.FrameSeq is long seq)
            transport.EnqueueFrameAck(connectionId, generation, terminalId, seq, resync: false);
    }

    private async Task SendAckRequestAsync(Transport transport, string connectionId, int generation, TerminalWrite parameters)
    {
        try
        {
            await CallOnAsync(transport, Wire.RpcMethod.TerminalFrameAck, null, connectionId, generation, HeartbeatTimeout,
                transport.Token, parameters, sampleRtt: false).ConfigureAwait(false);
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

    internal static string SanitizeImageExtension(string? extension)
    {
        Span<char> buffer = stackalloc char[16];
        int length = 0;
        foreach (var c in extension ?? "")
        {
            if (length == buffer.Length)
                break;
            var lower = char.ToLowerInvariant(c);
            if (lower is >= 'a' and <= 'z' or >= '0' and <= '9')
                buffer[length++] = lower;
        }
        return length == 0 ? "png" : new string(buffer[..length]);
    }

    private static async Task<string> ReadBoundedTextAsync(HttpContent content, CancellationToken cancellationToken)
    {
        using var stream = await content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        var buffer = new byte[MaxImageUploadReplyBytes];
        int length = 0;
        while (length < buffer.Length)
        {
            int read = await stream.ReadAsync(buffer.AsMemory(length), cancellationToken).ConfigureAwait(false);
            if (read == 0)
                break;
            length += read;
        }
        return Encoding.UTF8.GetString(buffer, 0, length);
    }

    private static string? ReadJsonError(string body)
    {
        if (string.IsNullOrWhiteSpace(body))
            return null;
        try
        {
            using var document = JsonDocument.Parse(body);
            return document.RootElement.ValueKind == JsonValueKind.Object
                && document.RootElement.TryGetProperty("error", out var error)
                && error.ValueKind == JsonValueKind.String
                && error.GetString() is { Length: > 0 } message
                    ? message
                    : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static string ReadUploadedImagePath(string body)
    {
        string? path;
        try
        {
            using var document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind != JsonValueKind.Object)
                throw new InvalidOperationException("Thyra's image upload response was not an object.");
            path = document.RootElement.TryGetProperty("path", out var value) && value.ValueKind == JsonValueKind.String
                ? value.GetString()
                : null;
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException("Thyra's image upload response was not valid JSON.", ex);
        }

        if (string.IsNullOrEmpty(path))
            throw new InvalidOperationException("Thyra's image upload response did not include a path.");
        // The path is pasted into a terminal, where a control character could run a command.
        if (path.Any(char.IsControl))
            throw new InvalidOperationException("Thyra's image upload response included an invalid path.");
        return path;
    }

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

    private static void Publish<T1, T2>(Action<T1, T2>? handlers, T1 first, T2 second)
    {
        if (handlers is null)
            return;

        foreach (Action<T1, T2> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(first, second);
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
