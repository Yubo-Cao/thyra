using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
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

    private sealed record Request(
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Id,
        string Method,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ConnectionId,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ConnectionGeneration,
        object Params);

    private sealed record TerminalDetach(string TerminalId);

    private sealed record PendingRequest(Request Request, TaskCompletionSource<JsonElement> Reply);

    private sealed class Transport(ClientWebSocket socket, CancellationToken token)
    {
        public ClientWebSocket Socket { get; } = socket;
        public CancellationToken Token { get; } = token;
        public SemaphoreSlim SendGate { get; } = new(1);
        public ConcurrentDictionary<string, PendingRequest> Pending { get; } = new();
        public ConcurrentDictionary<string, int> Generations { get; } = new(StringComparer.Ordinal);
        public Dictionary<(string ConnectionId, int Generation), TerminalFrameAssembler> Frames { get; } = new();
        public Dictionary<(string ConnectionId, int Generation, string TerminalId), long> ResyncSent { get; } = new();
        public bool NotifyFrameAck { get; set; }
        public bool RequiresReplyGeneration { get; set; }
    }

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
            initialCancellation = cancellationToken.Register(() => TryCancel(lifetime));
            _connectionLoop = Task.Run(() => RunAsync(endpoint, origin, cookie, initialHello, lifetime.Token));
        }
        finally
        {
            _lifecycle.Release();
        }

        using (initialCancellation)
            await initialHello.Task.WaitAsync(cancellationToken).ConfigureAwait(false);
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
        var transport = _transport ?? throw new InvalidOperationException("Thyra is disconnected.");
        if (connectionId is not null && connectionGeneration is null
            && transport.Generations.TryGetValue(connectionId, out var generation))
            connectionGeneration = generation;

        if ((connectionId is null) != (connectionGeneration is null))
            throw new ArgumentException("Scoped RPCs require a connection ID and generation.");

        if (connectionId is not null && connectionGeneration is int scopedGeneration)
            transport.Generations.AddOrUpdate(connectionId, scopedGeneration, (_, known) => Math.Max(known, scopedGeneration));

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
                transport.Generations.AddOrUpdate(connection.Id, connection.Generation,
                    (_, current) => Math.Max(current, connection.Generation));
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
        CancellationToken cancellationToken = default) =>
        CallAsync("terminal.input", new { terminalId, data }, connectionId, generation, cancellationToken);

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
                try
                {
                    socket.Options.SetRequestHeader("Origin", origin);
                    if (cookie is not null)
                        socket.Options.SetRequestHeader("Cookie", cookie);

                    using var buffer = new MemoryStream();
                    var receiveBuffer = new byte[16384];
                    using (var handshake = CancellationTokenSource.CreateLinkedTokenSource(transport.Token))
                    {
                        handshake.CancelAfter(ConnectTimeout);
                        await socket.ConnectAsync(endpoint, WebSocketHttp, handshake.Token).ConfigureAwait(false);
                        using var hello = await ReadMessageAsync(socket, buffer, receiveBuffer, handshake.Token)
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

                    while (!transport.Token.IsCancellationRequested)
                    {
                        using var message = await ReadMessageAsync(socket, buffer, receiveBuffer, transport.Token)
                            .ConfigureAwait(false);
                        await DispatchAsync(transport, message.RootElement).ConfigureAwait(false);
                    }
                }
                catch (Exception ex) when (ex is IOException or WebSocketException or OperationCanceledException
                    or JsonException or FormatException or ArgumentException or InvalidOperationException)
                {
                    if (!cancellationToken.IsCancellationRequested)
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
                    _transport = null;
                    transportLifetime.Cancel();
                    socket.Abort();
                    if (heartbeat is not null)
                        await heartbeat.ConfigureAwait(false);

                    ClearConnectionInfo();
                }

                if (cancellationToken.IsCancellationRequested)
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
                var result = await CallOnAsync(transport, "bridge.ping", null, null, null, HeartbeatTimeout, transport.Token)
                    .ConfigureAwait(false);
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

    private async Task<JsonElement> CallOnAsync(
        Transport transport, string method, object? parameters, string? connectionId, int? generation, TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var id = Interlocked.Increment(ref _requestId).ToString(CultureInfo.InvariantCulture);
        var pending = new PendingRequest(new(id, method, connectionId, generation, parameters ?? new { }),
            new(TaskCreationOptions.RunContinuationsAsynchronously));
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(transport.Token, cancellationToken);
        deadline.CancelAfter(timeout);
        deadline.Token.ThrowIfCancellationRequested();
        transport.Pending[id] = pending;
        try
        {
            await SendAsync(transport, pending.Request, deadline.Token).ConfigureAwait(false);
            return await pending.Reply.Task.WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException ex) when (!cancellationToken.IsCancellationRequested)
        {
            if (transport.Token.IsCancellationRequested)
                throw new IOException("Thyra's WebSocket disconnected.", ex);

            throw new TimeoutException($"Thyra did not reply to {method} in time.", ex);
        }
        finally
        {
            transport.Pending.TryRemove(id, out _);
        }
    }

    private static async Task SendAsync(Transport transport, Request request, CancellationToken cancellationToken)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(request, WireOptions);
        await transport.SendGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await transport.Socket.SendAsync(bytes.AsMemory(), WebSocketMessageType.Text, true, cancellationToken)
                .ConfigureAwait(false);
        }
        finally
        {
            transport.SendGate.Release();
        }
    }

    private static async Task<JsonDocument> ReadMessageAsync(
        ClientWebSocket socket, MemoryStream buffer, byte[] fragment, CancellationToken cancellationToken)
    {
        buffer.SetLength(0);
        while (true)
        {
            var result = await socket.ReceiveAsync(fragment.AsMemory(), cancellationToken).ConfigureAwait(false);
            if (result.MessageType == WebSocketMessageType.Close)
                throw new IOException("Thyra closed the WebSocket.");
            if (result.MessageType != WebSocketMessageType.Text)
                throw new IOException("Thyra sent an invalid WebSocket message.");

            buffer.Write(fragment, 0, result.Count);
            if (result.EndOfMessage)
                return JsonDocument.Parse(buffer.GetBuffer().AsMemory(0, (int)buffer.Length));
        }
    }

    private async Task DispatchAsync(Transport transport, JsonElement message)
    {
        if (message.Text("id") is string id)
        {
            if (transport.Pending.TryRemove(id, out var pending))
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
            {
                if (transport.Frames.TryGetValue((connectionId, closedGeneration), out var assembler))
                    assembler.Clear(closedId);
                transport.ResyncSent.Remove((connectionId, closedGeneration, closedId));
            }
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

        var scope = (connectionId, generation);
        if (!transport.Frames.TryGetValue(scope, out var assembler))
            transport.Frames[scope] = assembler = new();

        var (bytes, needsResync) = assembler.Assemble(terminalId, terminal);
        var resyncKey = (connectionId, generation, terminalId);
        if (needsResync)
        {
            if (!transport.ResyncSent.TryGetValue(resyncKey, out var sent)
                || Stopwatch.GetElapsedTime(sent) >= TimeSpan.FromSeconds(2))
            {
                transport.ResyncSent[resyncKey] = Stopwatch.GetTimestamp();
                _ = SendAckRequestAsync(transport, connectionId, generation, new { terminalId, resync = true });
            }
            return Task.CompletedTask;
        }

        if (bytes is null)
            return Task.CompletedTask;

        transport.ResyncSent.Remove(resyncKey);
        var frame = ProtocolJson.ReadFrame(connectionId, terminalId, terminal, bytes);
        Publish(TerminalFrameReceived, frame);
        if (frame.FrameSeq is not int seq)
            return Task.CompletedTask;

        var parameters = new { terminalId, seq };
        if (transport.NotifyFrameAck)
            return SendAsync(transport, new(null, "terminal.frame_ack", connectionId, generation, parameters), transport.Token);

        _ = SendAckRequestAsync(transport, connectionId, generation, parameters);
        return Task.CompletedTask;
    }

    private async Task SendAckRequestAsync(Transport transport, string connectionId, int generation, object parameters)
    {
        try
        {
            await CallOnAsync(transport, "terminal.frame_ack", parameters, connectionId, generation, HeartbeatTimeout,
                transport.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or WebSocketException or OperationCanceledException
            or TimeoutException or BridgeRpcException or InvalidOperationException)
        {
            Debug.WriteLine(ex.Message);
        }
    }

    private static void CompleteReply(Transport transport, PendingRequest pending, JsonElement message)
    {
        var request = pending.Request;
        var connectionId = message.Text("connection_id");
        var generation = message.Number("connection_generation");
        var result = message.Field("result");
        var error = message.Field("error");

        // Routing failures can report the current server generation or omit it.
        if (error.Text("message") is string errorMessage
            && (connectionId == request.ConnectionId || connectionId is null))
            pending.Reply.TrySetException(new BridgeRpcException(request.Method, errorMessage));
        else if (result.ValueKind == JsonValueKind.Undefined || error.ValueKind != JsonValueKind.Undefined
            || connectionId != request.ConnectionId
            || (request.ConnectionId is null && generation is not null)
            || (request.ConnectionId is not null && transport.RequiresReplyGeneration
                && generation != request.ConnectionGeneration))
            pending.Reply.TrySetException(new BridgeRpcException(request.Method, "Invalid or stale Thyra RPC reply."));
        else
        {
            if (request.Method == "terminal.detach" && request.ConnectionId is string scope
                && request.ConnectionGeneration is int version
                && request.Params is TerminalDetach detach)
            {
                if (transport.Frames.TryGetValue((scope, version), out var assembler))
                    assembler.Clear(detach.TerminalId);
                transport.ResyncSent.Remove((scope, version, detach.TerminalId));
            }

            pending.Reply.TrySetResult(result.Clone());
        }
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
