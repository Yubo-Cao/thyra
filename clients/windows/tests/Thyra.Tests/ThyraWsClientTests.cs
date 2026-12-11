using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Thyra.Core.Protocol;
using Thyra.Core.Themes;

namespace Thyra.Tests;

public sealed class ThyraWsClientTests
{
    private const string Hello = """
        {"hello":true,"principal":{"kind":"local","role":"admin","user":null},"bridge_protocol_version":2,
         "default_connection_id":"local","participant_id":"participant",
         "capabilities":{"connection_runtime_generation":true,"terminal_frame_ack_notify":true}}
        """;

    [Fact]
    public async Task SendsScopedRpcAndAcknowledgesFragmentedFramesAndSequenceGaps()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var frames = Channel.CreateUnbounded<TerminalFrameData>();
        var closed = new TaskCompletionSource<TerminalClosedInfo>(TaskCreationOptions.RunContinuationsAsynchronously);
        var clipboard = new TaskCompletionSource<TerminalClipboardInfo>(TaskCreationOptions.RunContinuationsAsynchronously);
        var herdrEvent = new TaskCompletionSource<(string, string, JsonElement)>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        client.TerminalFrameReceived += frame => frames.Writer.TryWrite(frame);
        client.TerminalClosed += terminal => closed.TrySetResult(terminal);
        client.TerminalClipboardReceived += terminal => clipboard.TrySetResult(terminal);
        client.HerdrEventReceived += (connection, name, data) => herdrEvent.TrySetResult((connection, name, data));

        var connecting = client.ConnectAsync(origin + "/saved/path?discard=true", "thyra_session=example", ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, "thyra_session=example", ct);
        await SendAsync(server, Hello, ct, fragmented: true);
        await connecting;
        Assert.Equal(BridgeConnectionState.Connected, client.State);
        Assert.Equal("local", client.DefaultConnectionId);
        Assert.Equal("local", client.Principal?.Kind);

        var list = client.ListConnectionsAsync(ct);
        var listRequest = await ReadAsync(server, ct);
        Assert.Equal("connections.list", listRequest.GetProperty("method").GetString());
        Assert.False(listRequest.TryGetProperty("connection_id", out _));
        Assert.False(listRequest.TryGetProperty("connection_generation", out _));
        await ReplyAsync(server, listRequest, """
            {"default_connection_id":"local","connections":[{"id":"local","label":"Local","type":"local",
            "state":"ready","generation":7,"is_default":true}]}
            """, ct);
        Assert.Equal(7, Assert.Single(await list).Generation);

        var attach = client.AttachTerminalAsync("local", 7, "terminal", "pane", 120, 36,
            TerminalThemePresets.Resolve("auto", false), cancellationToken: ct);
        var attachRequest = await ReadAsync(server, ct);
        AssertScope(attachRequest, "terminal.attach");
        var parameters = attachRequest.GetProperty("params");
        Assert.Equal("pane", parameters.GetProperty("pane_id").GetString());
        Assert.True(parameters.GetProperty("frame_delta").GetBoolean());
        Assert.False(parameters.GetProperty("follow").GetBoolean());
        var hostTheme = parameters.GetProperty("host_theme");
        Assert.Equal("light", hostTheme.GetProperty("appearance").GetString());
        Assert.Equal("#eff1f5", hostTheme.GetProperty("background").GetString());
        Assert.Equal(16, hostTheme.GetProperty("palette").GetArrayLength());
        await ReplyAsync(server, attachRequest, """{"ok":true}""", ct, scoped: true);
        await attach;

        await SendAsync(server, """
            {"connection_id":"local","connection_generation":6,"terminal":{"terminal_id":"terminal",
             "width":120,"height":36,"full":true,"frame_seq":99,"rows":["stale"],"tail":"\u001b[?7h"}}
            """, ct);
        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"terminal":{"terminal_id":"terminal",
             "width":120,"height":36,"full":true,"frame_seq":1,"rows":["ready"],"tail":"\u001b[?7h"}}
            """, ct, fragmented: true);
        var frame = await frames.Reader.ReadAsync(ct);
        Assert.Equal(1L, frame.FrameSeq);
        Assert.Equal(7, frame.ConnectionGeneration);
        Assert.Contains("ready", Encoding.UTF8.GetString(frame.AnsiBytes));
        var ack = await ReadAsync(server, ct);
        AssertScope(ack, "terminal.frame_ack");
        Assert.False(ack.TryGetProperty("id", out _));
        Assert.Equal(1, ack.GetProperty("params").GetProperty("seq").GetInt32());

        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"terminal":{"terminal_id":"terminal",
             "width":120,"height":36,"full":false,"frame_seq":3,"base_seq":2,"changed":[[0,"gap"]]}}
            """, ct);
        var resync = await ReadAsync(server, ct);
        AssertScope(resync, "terminal.frame_ack");
        Assert.True(resync.GetProperty("params").GetProperty("resync").GetBoolean());
        Assert.False(frames.Reader.TryRead(out _));
        await ReplyAsync(server, resync, """{"ok":true}""", ct, scoped: true);

        var input = client.SendTerminalInputAsync("local", 7, "terminal", [0, 255], ct);
        var inputRequest = await ReadAsync(server, ct);
        AssertScope(inputRequest, "terminal.input");
        Assert.Equal("AP8=", inputRequest.GetProperty("params").GetProperty("data").GetString());
        await ReplyAsync(server, inputRequest, """{"ok":true}""", ct, scoped: true);
        await input;

        var scroll = client.ScrollTerminalAsync("local", 7, "terminal", "up", 3, column: 4, row: 9, cancellationToken: ct);
        var scrollRequest = await ReadAsync(server, ct);
        AssertScope(scrollRequest, "terminal.scroll");
        Assert.Equal("terminal", scrollRequest.GetProperty("params").GetProperty("terminal_id").GetString());
        Assert.Equal("up", scrollRequest.GetProperty("params").GetProperty("direction").GetString());
        Assert.Equal(3, scrollRequest.GetProperty("params").GetProperty("lines").GetInt32());
        Assert.Equal("wheel", scrollRequest.GetProperty("params").GetProperty("source").GetString());
        Assert.Equal(4, scrollRequest.GetProperty("params").GetProperty("column").GetInt32());
        Assert.Equal(9, scrollRequest.GetProperty("params").GetProperty("row").GetInt32());
        await ReplyAsync(server, scrollRequest, """{"ok":true}""", ct, scoped: true);
        await scroll;

        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"terminal_clipboard":{"terminal_id":"terminal","data":"aGk="}}
            """, ct);
        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"event":"pane.agent_status_changed","data":{"pane_id":"pane"}}
            """, ct);
        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"terminal_closed":{"terminal_id":"terminal",
             "reason":"terminal_replaced","pane_id":"pane","replacement_terminal_id":"new"}}
            """, ct);
        Assert.Equal(new TerminalClipboardInfo("local", "terminal", "hi"), await clipboard.Task.WaitAsync(ct));
        var (connection, name, data) = await herdrEvent.Task.WaitAsync(ct);
        Assert.Equal(("local", "pane.agent_status_changed", "pane"), (connection, name, data.GetProperty("pane_id").GetString()));
        Assert.Equal(new TerminalClosedInfo("local", "terminal", "terminal_replaced", "pane", "new"),
            await closed.Task.WaitAsync(ct));

        await client.DisconnectAsync();
        Assert.Equal(BridgeConnectionState.Disconnected, client.State);
    }

    [Fact]
    public async Task ReconnectsAfterSocketLossAndCancelsOldCalls()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var states = Channel.CreateUnbounded<BridgeConnectionState>();
        client.StateChanged += state => states.Writer.TryWrite(state);

        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using (var firstPeer = await listener.AcceptTcpClientAsync(ct))
        using (var first = await UpgradeAsync(firstPeer, origin, null, ct))
        {
            await SendAsync(first, Hello, ct);
            await connecting;
            Assert.Equal(BridgeConnectionState.Connecting, await states.Reader.ReadAsync(ct));
            Assert.Equal(BridgeConnectionState.Connected, await states.Reader.ReadAsync(ct));

            var pending = client.GetBridgeStatusAsync(ct);
            await ReadAsync(first, ct);
            await first.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", ct);
            await Assert.ThrowsAsync<IOException>(() => pending.WaitAsync(ct));
            Assert.Equal(BridgeConnectionState.Reconnecting, await states.Reader.ReadAsync(ct));
        }

        using var secondPeer = await listener.AcceptTcpClientAsync(ct);
        using var second = await UpgradeAsync(secondPeer, origin, null, ct);
        await SendAsync(second, Hello.Replace("participant\"", "new-participant\"", StringComparison.Ordinal), ct);
        Assert.Equal(BridgeConnectionState.Connected, await states.Reader.ReadAsync(ct));
        Assert.Equal("new-participant", client.ParticipantId);
    }

    [Fact]
    public async Task PipelinedInputFlushesFiftyKeystrokesInOrderBeforeAnyReplies()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        var writes = Enumerable.Range(0, 50)
            .Select(key => client.SendTerminalInputPipelinedAsync("local", 7, "terminal", [(byte)key]))
            .ToArray();

        var requests = new List<JsonElement>();
        for (byte key = 0; key < writes.Length; key++)
        {
            var request = await ReadAsync(server, ct);
            AssertScope(request, "terminal.input");
            var parameters = request.GetProperty("params");
            Assert.Equal("terminal", parameters.GetProperty("terminal_id").GetString());
            Assert.Equal(new[] { key }, parameters.GetProperty("data").GetBytesFromBase64());
            requests.Add(request);
        }

        await Task.WhenAll(writes).WaitAsync(ct);
        Assert.Equal(50, client.PendingCount);
        Assert.Equal(50, requests.Select(request => request.GetProperty("id").GetString()).Distinct().Count());

        // Reply in a different order and include one RPC error.
        requests.Reverse();
        foreach (var request in requests.Take(49))
            await ReplyAsync(server, request, """{"ok":true}""", ct, scoped: true);
        var errorId = requests[^1].GetProperty("id").GetString();
        await SendAsync(server, $$"""
            {"id":"{{errorId}}","connection_id":"local","connection_generation":7,"error":{"message":"denied"} }
            """, ct);

        var barrier = client.GetBridgeStatusAsync(ct);
        await ReplyAsync(server, await ReadAsync(server, ct), """{"ok":true}""", ct);
        await barrier;
        Assert.Equal(0, client.PendingCount);
    }

    [Fact]
    public async Task UnansweredBurstBoundsReplyTrackingAndDoesNotBlockOrdinaryRpc()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        JsonElement last = default;
        for (int i = 0; i <= ThyraWsClient.MaxPipelinedReplies; i++)
        {
            await client.SendTerminalInputPipelinedAsync("local", 7, "terminal", [42], ct);
            last = await ReadAsync(server, ct);
            AssertScope(last, "terminal.input");
        }
        Assert.Equal(ThyraWsClient.MaxPipelinedReplies, client.PendingCount);
        await ReplyAsync(server, last, """{"ok":true}""", ct, scoped: true);
        var status = client.GetBridgeStatusAsync(ct);
        await ReplyAsync(server, await ReadAsync(server, ct), """{"ok":true}""", ct);
        Assert.True((await status).GetProperty("ok").GetBoolean());
        Assert.Equal(ThyraWsClient.MaxPipelinedReplies, client.PendingCount);

        await client.DisconnectAsync().WaitAsync(ct);
        Assert.Equal(0, client.PendingCount);
    }

    [Fact]
    public async Task UnansweredPipelinedInputExpiresAndLateReplyIsIgnored()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient(TimeSpan.FromMilliseconds(300));
        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        await client.SendTerminalInputPipelinedAsync("local", 7, "terminal", [42], ct);
        var input = await ReadAsync(server, ct);
        while (client.PendingCount != 0)
            await Task.Delay(10, ct);

        await ReplyAsync(server, input, """{"ok":true}""", ct, scoped: true);
        var status = client.GetBridgeStatusAsync(ct);
        await ReplyAsync(server, await ReadAsync(server, ct), """{"ok":true}""", ct);
        Assert.True((await status).GetProperty("ok").GetBoolean());
        Assert.Equal(0, client.PendingCount);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task DisconnectImmediatelyFailsPendingCallsAndClearsPipelinedInput(bool localDisconnect)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        await client.SendTerminalInputPipelinedAsync("local", 7, "terminal", [42]);
        AssertScope(await ReadAsync(server, ct), "terminal.input");
        var status = client.GetBridgeStatusAsync();
        await ReadAsync(server, ct);
        Assert.Equal(2, client.PendingCount);

        if (localDisconnect)
            await client.DisconnectAsync().WaitAsync(ct);
        else
            peer.Client.Shutdown(SocketShutdown.Send);

        await Assert.ThrowsAsync<IOException>(() => status.WaitAsync(ct));
        Assert.Equal(0, client.PendingCount);
    }

    [Fact]
    public async Task CancelledTerminalActionsDoNotAdvanceTheConnectionGeneration()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        var cancelled = new CancellationToken(canceled: true);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            client.ScrollTerminalAsync("local", 8, "old", "up", 3, cancellationToken: cancelled));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            client.SendTerminalInputPipelinedAsync("local", 8, "old", [42], cancelled));

        var scroll = client.ScrollTerminalAsync("local", 7, "current", "down", 3, cancellationToken: ct);
        var request = await ReadAsync(server, ct);
        AssertScope(request, "terminal.scroll");
        Assert.Equal("current", request.GetProperty("params").GetProperty("terminal_id").GetString());
        await ReplyAsync(server, request, """{"ok":true}""", ct, scoped: true);
        await scroll;
    }

    [Fact]
    public async Task ScopedRepliesAndInputFromAnOldGenerationAreRejected()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        var old = client.SendTerminalInputAsync("local", 7, "terminal", [7], ct);
        var oldRequest = await ReadAsync(server, ct);
        await client.SendTerminalInputPipelinedAsync("local", 8, "terminal", [8], ct);
        var current = await ReadAsync(server, ct);
        Assert.Equal(8, current.GetProperty("connection_generation").GetInt32());

        await Assert.ThrowsAsync<BridgeRpcException>(
            () => client.SendTerminalInputPipelinedAsync("local", 7, "terminal", [7], ct));
        await ReplyAsync(server, oldRequest, """{"ok":true}""", ct, scoped: true);
        await Assert.ThrowsAsync<BridgeRpcException>(() => old.WaitAsync(ct));
    }

    [Fact]
    public async Task LargeFragmentedMessageDoesNotPreventFollowingRepliesAndOversizeDisconnects()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        var large = client.GetBridgeStatusAsync();
        var request = await ReadAsync(server, ct);
        var id = request.GetProperty("id").GetString();
        var payload = new string('x', 160_000);
        await SendAsync(server, $$"""{"id":"{{id}}","result":{"payload":"{{payload}}"} }""", ct, fragmented: true);
        Assert.Equal(payload, (await large.WaitAsync(ct)).GetProperty("payload").GetString());

        var small = client.GetBridgeStatusAsync();
        await ReplyAsync(server, await ReadAsync(server, ct), """{"ok":true}""", ct);
        Assert.True((await small.WaitAsync(ct)).GetProperty("ok").GetBoolean());

        var pending = client.GetBridgeStatusAsync();
        await ReadAsync(server, ct);
        var fragment = Encoding.ASCII.GetBytes(new string(' ', 64 * 1024));
        for (var written = 0; written < ThyraWsClient.MaxMessageSize; written += fragment.Length)
            await server.SendAsync(fragment.AsMemory(), WebSocketMessageType.Text, false, ct);
        await server.SendAsync(fragment.AsMemory(0, 1), WebSocketMessageType.Text, false, ct);

        var error = await Assert.ThrowsAsync<IOException>(() => pending.WaitAsync(ct));
        Assert.Contains("message size limit", error.InnerException?.Message);
    }

    [Fact]
    public async Task ReplacingAnUnfinishedConnectLeavesOnlyTheNewTransportActive()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var connectCancellation = new CancellationTokenSource();
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        var client = new ThyraWsClient();
        await using var scope = client;
        var firstConnect = client.ConnectAsync(origin, cancellationToken: ct);
        using var firstPeer = await listener.AcceptTcpClientAsync(ct);
        using var first = await UpgradeAsync(firstPeer, origin, null, ct);

        var secondConnect = client.ConnectAsync(origin, cancellationToken: connectCancellation.Token);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => firstConnect.WaitAsync(ct));
        using var secondPeer = await listener.AcceptTcpClientAsync(ct);
        using var second = await UpgradeAsync(secondPeer, origin, null, ct);
        await SendAsync(second, Hello, ct);
        await secondConnect.WaitAsync(ct);
        connectCancellation.Cancel();

        var status = client.GetBridgeStatusAsync();
        await ReplyAsync(second, await ReadAsync(second, ct), """{"ok":true}""", ct);
        await status.WaitAsync(ct);
        await client.DisposeAsync();
        Assert.Equal(BridgeConnectionState.Disconnected, client.State);
        await Assert.ThrowsAsync<ObjectDisposedException>(() => client.ConnectAsync(origin));
    }

    private static async Task<WebSocket> UpgradeAsync(
        TcpClient peer, string origin, string? cookie, CancellationToken cancellationToken)
    {
        var stream = peer.GetStream();
        using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
        Assert.Equal("GET /ws HTTP/1.1", await reader.ReadLineAsync(cancellationToken));
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        while (await reader.ReadLineAsync(cancellationToken) is { Length: > 0 } line)
        {
            var colon = line.IndexOf(':');
            headers.Add(line[..colon], line[(colon + 1)..].Trim());
        }

        Assert.Equal(origin, headers["Origin"]);
        Assert.Equal(cookie, headers.GetValueOrDefault("Cookie"));
        const string magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
        var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(headers["Sec-WebSocket-Key"] + magic)));
        var response = Encoding.ASCII.GetBytes(
            $"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n");
        await stream.WriteAsync(response, cancellationToken);
        return WebSocket.CreateFromStream(stream, isServer: true, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
    }

    private static async Task<JsonElement> ReadAsync(WebSocket socket, CancellationToken cancellationToken)
    {
        using var message = new MemoryStream();
        var buffer = new byte[1024];
        ValueWebSocketReceiveResult chunk;
        do
        {
            chunk = await socket.ReceiveAsync(buffer.AsMemory(), cancellationToken);
            Assert.Equal(WebSocketMessageType.Text, chunk.MessageType);
            message.Write(buffer, 0, chunk.Count);
        } while (!chunk.EndOfMessage);

        using var document = JsonDocument.Parse(message.ToArray());
        return document.RootElement.Clone();
    }

    private static Task ReplyAsync(
        WebSocket socket, JsonElement request, string result, CancellationToken cancellationToken, bool scoped = false)
    {
        var id = request.GetProperty("id").GetString();
        Assert.True(int.TryParse(id, out _));
        var scope = scoped ? ",\"connection_id\":\"local\",\"connection_generation\":7" : "";
        return SendAsync(socket, $"{{\"id\":\"{id}\",\"result\":{result}{scope}}}", cancellationToken);
    }

    private static async Task SendAsync(WebSocket socket, string json, CancellationToken cancellationToken, bool fragmented = false)
    {
        var bytes = Encoding.UTF8.GetBytes(json);
        var sent = 0;
        if (fragmented)
        {
            sent = bytes.Length / 2;
            await socket.SendAsync(bytes.AsMemory(0, sent), WebSocketMessageType.Text, false, cancellationToken);
        }
        await socket.SendAsync(bytes.AsMemory(sent), WebSocketMessageType.Text, true, cancellationToken);
    }

    private static void AssertScope(JsonElement request, string method)
    {
        Assert.Equal(method, request.GetProperty("method").GetString());
        Assert.Equal("local", request.GetProperty("connection_id").GetString());
        Assert.Equal(7, request.GetProperty("connection_generation").GetInt32());
    }
}
