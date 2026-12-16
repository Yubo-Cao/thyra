using Wire = Thyra.Core.Protocol.Generated;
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

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task NegotiatesSequencedAnsiFromHello(bool advanced)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var connecting = client.ConnectAsync(origin, "thyra_session=example", ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, "thyra_session=example", ct);
        var optional = advanced ? "\"terminal_stream_delta_v2\":true,\"terminal_stream_adaptive\":true," : "";
        await SendAsync(server, Hello.Replace("\"capabilities\":{", "\"capabilities\":{\"terminal_stream_ansi\":true," + optional), ct);
        await connecting;
        await ReplyInitialPingAsync(server, client, ct);
        var attach = client.AttachTerminalAsync("local", 7, "t", "p", 80, 24, cancellationToken: ct);
        var request = await ReadAsync(server, ct);
        var parameters = request.GetProperty("params");
        Assert.Equal("ansi", parameters.GetProperty("encoding").GetString());
        Assert.Equal(advanced, parameters.TryGetProperty("delta_v2", out var delta) && delta.GetBoolean());
        Assert.Equal(advanced, parameters.TryGetProperty("adaptive", out var adaptive) && adaptive.GetBoolean());
        Assert.False(parameters.TryGetProperty("binary", out _));
        await ReplyAsync(server, request, """{"ok":true}""", ct, scoped: true);
        await attach;
    }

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
        await ReplyInitialPingAsync(server, client, ct);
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
        Assert.False(parameters.TryGetProperty("encoding", out _));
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
        Assert.Null(frame.History);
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
    public async Task FocusTerminalHistoryAndStreamRpcsUseBridgeProtocolAndParseFrameHistory()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var frames = Channel.CreateUnbounded<TerminalFrameData>();
        client.TerminalFrameReceived += frame => frames.Writer.TryWrite(frame);

        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;
        await ReplyInitialPingAsync(server, client, ct);

        // terminal.focus
        var focus = client.FocusTerminalAsync("local", 7, "term-1", ct);
        var focusRequest = await ReadAsync(server, ct);
        AssertScope(focusRequest, "terminal.focus");
        Assert.Equal("term-1", focusRequest.GetProperty("params").GetProperty("terminal_id").GetString());
        await ReplyAsync(server, focusRequest, """{"ok":true}""", ct, scoped: true);
        await focus;

        // terminal.history (clamped high)
        var historyHigh = client.GetTerminalHistoryAsync("local", 7, "pane-1", 5000, ct);
        var historyHighRequest = await ReadAsync(server, ct);
        AssertScope(historyHighRequest, "terminal.history");
        Assert.Equal("pane-1", historyHighRequest.GetProperty("params").GetProperty("pane_id").GetString());
        Assert.Equal(1000, historyHighRequest.GetProperty("params").GetProperty("lines").GetInt32());
        await ReplyAsync(server, historyHighRequest, """{"text":"line1\nline2","truncated":true}""", ct, scoped: true);
        Assert.Equal(new Wire.TerminalHistoryData { Text = "line1\nline2", Truncated = true }, await historyHigh);

        // terminal.history (clamped low)
        var historyLow = client.GetTerminalHistoryAsync("local", 7, "pane-1", 0, ct);
        var historyLowRequest = await ReadAsync(server, ct);
        AssertScope(historyLowRequest, "terminal.history");
        Assert.Equal(1, historyLowRequest.GetProperty("params").GetProperty("lines").GetInt32());
        await ReplyAsync(server, historyLowRequest, """{"text":"short","truncated":false}""", ct, scoped: true);
        Assert.Equal(new Wire.TerminalHistoryData { Text = "short", Truncated = false }, await historyLow);

        // terminal.stream (both options)
        var streamBoth = client.ConfigureTerminalStreamAsync("local", 7, "term-1", minFrameIntervalMs: 50, paused: true, ct);
        var streamBothRequest = await ReadAsync(server, ct);
        AssertScope(streamBothRequest, "terminal.stream");
        var bothParams = streamBothRequest.GetProperty("params");
        Assert.Equal("term-1", bothParams.GetProperty("terminal_id").GetString());
        Assert.Equal(50, bothParams.GetProperty("min_frame_interval_ms").GetInt32());
        Assert.True(bothParams.GetProperty("paused").GetBoolean());
        await ReplyAsync(server, streamBothRequest, """{"ok":true}""", ct, scoped: true);
        await streamBoth;

        // terminal.stream (only interval, clamped to 10000; paused omitted)
        var streamInterval = client.ConfigureTerminalStreamAsync("local", 7, "term-1", minFrameIntervalMs: 25_000, cancellationToken: ct);
        var streamIntervalRequest = await ReadAsync(server, ct);
        AssertScope(streamIntervalRequest, "terminal.stream");
        var intervalParams = streamIntervalRequest.GetProperty("params");
        Assert.Equal(10000, intervalParams.GetProperty("min_frame_interval_ms").GetInt32());
        Assert.False(intervalParams.TryGetProperty("paused", out _));
        await ReplyAsync(server, streamIntervalRequest, """{"ok":true}""", ct, scoped: true);
        await streamInterval;

        // terminal.stream (only paused; interval omitted)
        var streamPaused = client.ConfigureTerminalStreamAsync("local", 7, "term-1", paused: false, cancellationToken: ct);
        var streamPausedRequest = await ReadAsync(server, ct);
        AssertScope(streamPausedRequest, "terminal.stream");
        var pausedParams = streamPausedRequest.GetProperty("params");
        Assert.False(pausedParams.GetProperty("paused").GetBoolean());
        Assert.False(pausedParams.TryGetProperty("min_frame_interval_ms", out _));
        Assert.False(pausedParams.TryGetProperty("resync", out _));
        await ReplyAsync(server, streamPausedRequest, """{"ok":true}""", ct, scoped: true);
        await streamPaused;

        // terminal.stream (resume with a full-frame resync)
        var streamResync = client.ConfigureTerminalStreamAsync("local", 7, "term-1", 0, paused: false, resync: true, ct);
        var streamResyncRequest = await ReadAsync(server, ct);
        AssertScope(streamResyncRequest, "terminal.stream");
        var resyncParams = streamResyncRequest.GetProperty("params");
        Assert.Equal(0, resyncParams.GetProperty("min_frame_interval_ms").GetInt32());
        Assert.False(resyncParams.GetProperty("paused").GetBoolean());
        Assert.True(resyncParams.GetProperty("resync").GetBoolean());
        await ReplyAsync(server, streamResyncRequest, """{"ok":false}""", ct, scoped: true);
        Assert.False((await streamResync).GetProperty("ok").GetBoolean());

        // TerminalFrameData.History parsing (valid and invalid)
        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"terminal":{"terminal_id":"term-1",
             "width":120,"height":36,"full":true,"frame_seq":1,"rows":["ok"],"tail":"\u001b[?7h",
             "history":{"revision":4,"top":120,"total":156,"cols":120,"rows":36}}}
            """, ct);
        var frameWithHistory = await frames.Reader.ReadAsync(ct);
        Assert.Equal(new Wire.TerminalHistoryViewport { Revision = 4, Top = 120, Total = 156, Cols = 120, Rows = 36 }, frameWithHistory.History);
        AssertScope(await ReadAsync(server, ct), "terminal.frame_ack");

        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"terminal":{"terminal_id":"term-1",
             "width":120,"height":36,"full":true,"frame_seq":2,"rows":["bad"],"tail":"\u001b[?7h",
             "history":{"revision":5,"top":-1,"total":156,"cols":120,"rows":36}}}
            """, ct);
        var frameWithInvalidHistory = await frames.Reader.ReadAsync(ct);
        Assert.Null(frameWithInvalidHistory.History);
    }

    private const string SplitLayout = """
        {"layout":{"workspace_id":"ws-1","tab_id":"tab-1","zoomed":false,"focused_pane_id":"pane-2",
         "area":{"x":0,"y":1,"width":120,"height":40},
         "panes":[{"pane_id":"pane-1","focused":false,"rect":{"x":0,"y":1,"width":60,"height":40}},
                  {"pane_id":"pane-2","focused":true,"rect":{"x":61,"y":1,"width":59,"height":20}},
                  {"pane_id":"pane-3","focused":false,"rect":{"x":61,"y":22,"width":59,"height":19}}],
         "splits":[{"id":"s-0","direction":"right","ratio":0.5,"rect":{"x":0,"y":1,"width":120,"height":40}},
                   {"id":"s-1","direction":"down","ratio":0.5,"rect":{"x":61,"y":1,"width":59,"height":40}}]}}
        """;

    [Fact]
    public async Task PaneLayoutAndSplitRpcsUseBridgeProtocol()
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
        await ReplyInitialPingAsync(server, client, ct);

        var layout = client.GetPaneLayoutAsync("local", 7, "pane-2", ct);
        var layoutRequest = await ReadAsync(server, ct);
        AssertScope(layoutRequest, "pane.layout");
        Assert.Equal("pane-2", layoutRequest.GetProperty("params").GetProperty("pane_id").GetString());
        await ReplyAsync(server, layoutRequest, SplitLayout, ct, scoped: true);
        var split = Assert.IsType<Wire.PaneLayout>(await layout);
        Assert.Equal(("ws-1", "tab-1", false, "pane-2"), (split.WorkspaceId, split.TabId, split.Zoomed, split.FocusedPaneId));
        Assert.Equal(new Wire.Rect { X = 0, Y = 1, Width = 120, Height = 40 }, split.Area);
        Assert.Equal(["pane-1", "pane-2", "pane-3"], split.Panes.Select(pane => pane.PaneId));
        Assert.Equal(new Wire.LayoutPane { PaneId = "pane-2", Focused = true, Rect = new Wire.Rect { X = 61, Y = 1, Width = 59, Height = 20 } }, split.Panes[1]);
        Assert.Equal(new Wire.LayoutSplit { Id = "s-1", Direction = "down", Ratio = 0.5, Rect = new Wire.Rect { X = 61, Y = 1, Width = 59, Height = 40 } }, split.Splits[1]);

        var nullLayout = client.GetPaneLayoutAsync("local", 7, "pane-9", ct);
        var nullLayoutRequest = await ReadAsync(server, ct);
        AssertScope(nullLayoutRequest, "pane.layout");
        await ReplyAsync(server, nullLayoutRequest, """{"layout":null}""", ct, scoped: true);
        Assert.Null(await nullLayout);

        var resize = client.ResizePaneAsync("local", 7, "pane-1", "right", 0.9, ct);
        var resizeRequest = await ReadAsync(server, ct);
        AssertScope(resizeRequest, "pane.resize");
        var resizeParams = resizeRequest.GetProperty("params");
        Assert.Equal("pane-1", resizeParams.GetProperty("pane_id").GetString());
        Assert.Equal("right", resizeParams.GetProperty("direction").GetString());
        Assert.Equal(0.5, resizeParams.GetProperty("amount").GetDouble());
        await ReplyAsync(server, resizeRequest, """{"ok":true}""", ct, scoped: true);
        await resize;

        var resizeLow = client.ResizePaneAsync("local", 7, "pane-2", "up", 0, ct);
        var resizeLowRequest = await ReadAsync(server, ct);
        AssertScope(resizeLowRequest, "pane.resize");
        Assert.Equal(0.01, resizeLowRequest.GetProperty("params").GetProperty("amount").GetDouble());
        await ReplyAsync(server, resizeLowRequest, """{"ok":true}""", ct, scoped: true);
        await resizeLow;

        var zoom = client.ZoomPaneAsync("local", 7, "pane-2", ct);
        var zoomRequest = await ReadAsync(server, ct);
        AssertScope(zoomRequest, "pane.zoom");
        Assert.Equal("pane-2", zoomRequest.GetProperty("params").GetProperty("pane_id").GetString());
        await ReplyAsync(server, zoomRequest, """{"ok":true}""", ct, scoped: true);
        await zoom;

        var splitCall = client.SplitPaneAsync("local", 7, "pane-1", "right", ct);
        var splitRequest = await ReadAsync(server, ct);
        AssertScope(splitRequest, "pane.split");
        Assert.Equal("pane-1", splitRequest.GetProperty("params").GetProperty("target_pane_id").GetString());
        await ReplyAsync(server, splitRequest, """{"ok":true}""", ct, scoped: true);
        await splitCall;

        var swap = client.SwapPanesAsync("local", 7, "pane-1", "pane-3", ct);
        var swapRequest = await ReadAsync(server, ct);
        AssertScope(swapRequest, "pane.swap");
        var swapParams = swapRequest.GetProperty("params");
        Assert.Equal("pane-1", swapParams.GetProperty("source_pane_id").GetString());
        Assert.Equal("pane-3", swapParams.GetProperty("target_pane_id").GetString());
        Assert.False(swapParams.TryGetProperty("direction", out _));
        await ReplyAsync(server, swapRequest, """{"ok":true}""", ct, scoped: true);
        await swap;

        var focus = client.FocusPaneDirectionAsync("local", 7, "pane-1", "right", ct);
        var focusRequest = await ReadAsync(server, ct);
        AssertScope(focusRequest, "pane.focus_direction");
        var focusParams = focusRequest.GetProperty("params");
        Assert.Equal("pane-1", focusParams.GetProperty("pane_id").GetString());
        Assert.Equal("right", focusParams.GetProperty("direction").GetString());
        await ReplyAsync(server, focusRequest, """{"ok":true}""", ct, scoped: true);
        await focus;
    }

    [Fact]
    public void ReadsZoomedBareAndInvalidPaneLayouts()
    {
        using var zoomed = JsonDocument.Parse("""
            {"layout":{"workspace_id":"ws-1","tab_id":"tab-1","zoomed":true,"focused_pane_id":"pane-2",
             "area":{"x":0,"y":0,"width":80.5,"height":24},
             "panes":[{"pane_id":"pane-2","focused":true,"rect":{"x":0,"y":0,"width":80.5,"height":24}}],
             "splits":[]}}
            """);
        var layout = Assert.IsType<Wire.PaneLayout>(ProtocolJson.ReadPaneLayout(zoomed.RootElement));
        Assert.True(layout.Zoomed);
        Assert.Equal(80.5, layout.Area.Width);
        Assert.Equal("pane-2", Assert.Single(layout.Panes).PaneId);
        Assert.Empty(layout.Splits);

        using var bare = JsonDocument.Parse(SplitLayout);
        var bareLayout = ProtocolJson.ReadPaneLayout(bare.RootElement.GetProperty("layout"));
        Assert.Equal(3, bareLayout?.Panes.Count);
        Assert.Equal(2, bareLayout?.Splits.Count);

        foreach (var invalid in new[]
                 {
                     """{}""",
                     """{"layout":null}""",
                     """{"layout":{"area":{"x":0,"y":0,"width":80,"height":24},"panes":[]}}""",
                     """{"layout":{"area":{"x":0,"y":0,"width":0,"height":24},"panes":[{"pane_id":"p","rect":{"x":0,"y":0,"width":1,"height":1}}]}}""",
                 })
        {
            using var document = JsonDocument.Parse(invalid);
            Assert.Null(ProtocolJson.ReadPaneLayout(document.RootElement));
        }
    }

    [Fact]
    public async Task ImmediateRttProbeAndRpcSamplingUpdateNetworkQualityAndResetOnDisconnect()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var qualityEvents = Channel.CreateUnbounded<NetworkQualitySnapshot>();
        var latencyEvents = Channel.CreateUnbounded<int?>();
        client.NetworkQualityChanged += snapshot => qualityEvents.Writer.TryWrite(snapshot);
        client.LatencyUpdated += latency => latencyEvents.Writer.TryWrite(latency);

        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        // First bridge.ping arrives immediately upon connect (without waiting 15s).
        var ping = await ReadRawAsync(server, ct);
        Assert.Equal("bridge.ping", ping.GetProperty("method").GetString());
        await ReplyAsync(server, ping, """{"ok":true}""", ct);

        var firstLatency = await latencyEvents.Reader.ReadAsync(ct);
        Assert.NotNull(firstLatency);
        Assert.Equal(firstLatency, client.LatencyMs);
        var firstQuality = await qualityEvents.Reader.ReadAsync(ct);
        Assert.Equal(firstLatency, firstQuality.RttMs);
        Assert.Equal(0, firstQuality.JitterMs);
        Assert.False(firstQuality.CompressionEnabled);
        Assert.Equal(firstQuality, client.NetworkQuality);

        // Ordinary RPC RTT also feeds continuous network quality sampling.
        var statusCall = client.GetBridgeStatusAsync(ct);
        var statusRequest = await ReadRawAsync(server, ct);
        Assert.Equal("bridge.status", statusRequest.GetProperty("method").GetString());
        await Task.Delay(Math.Max(220, (firstQuality.RttMs ?? 0) + 120), ct);
        await ReplyAsync(server, statusRequest, """{"ok":true}""", ct);
        await statusCall;

        var updatedQuality = await qualityEvents.Reader.ReadAsync(ct);
        Assert.True(updatedQuality.RttMs > firstQuality.RttMs);
        Assert.True(updatedQuality.JitterMs > 0);

        // Disconnect resets network quality and latency.
        await client.DisconnectAsync();
        NetworkQualitySnapshot resetSnapshot;
        do
        {
            resetSnapshot = await qualityEvents.Reader.ReadAsync(ct);
        } while (resetSnapshot.RttMs is not null);

        Assert.Equal(new NetworkQualitySnapshot(NetworkQualityTier.Good, null, null, false, 0), resetSnapshot);
        Assert.Equal(resetSnapshot, client.NetworkQuality);
        Assert.Null(client.LatencyMs);
    }

    [Fact]
    public async Task NegotiatesPerMessageDeflateWhenServerAcceptsExtension()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();

        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct, negotiateDeflate: true);
        await SendAsync(server, Hello, ct);
        await connecting;
        await ReplyInitialPingAsync(server, client, ct);

        Assert.True(client.NetworkQuality.CompressionEnabled);

        var status = client.GetBridgeStatusAsync(ct);
        var request = await ReadAsync(server, ct);
        Assert.Equal("bridge.status", request.GetProperty("method").GetString());
        await ReplyAsync(server, request, """{"ok":true}""", ct);
        Assert.True((await status).GetProperty("ok").GetBoolean());
    }

    [Fact]
    public async Task FrameAckIsNonBlockingAndCoalescesBurstToLatestSequence()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var frames = Channel.CreateUnbounded<TerminalFrameData>();
        client.TerminalFrameReceived += frame => frames.Writer.TryWrite(frame);

        var connecting = client.ConnectAsync(origin, cancellationToken: ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;
        await ReplyInitialPingAsync(server, client, ct);

        // Hold SendGate to simulate congestion: receive loop must NOT stall on frame_ack writes.
        using (await client.HoldSendGateForTestingAsync(ct))
        {
            for (int seq = 1; seq <= 5; seq++)
            {
                await SendAsync(server, $$$"""
                    {"connection_id":"local","connection_generation":7,"terminal":{"terminal_id":"terminal",
                     "width":80,"height":24,"full":true,"frame_seq":{{{seq}}},"rows":["frame-{{{seq}}}"],"tail":"\u001b[?7h"}}
                    """, ct);
            }

            for (int seq = 1; seq <= 5; seq++)
            {
                var frame = await frames.Reader.ReadAsync(ct);
                Assert.Equal(seq, frame.FrameSeq);
            }
        }

        // Once SendGate is free, only ONE coalesced frame_ack with the latest seq (5) is written.
        var ack = await ReadAsync(server, ct);
        AssertScope(ack, "terminal.frame_ack");
        Assert.False(ack.TryGetProperty("id", out _));
        Assert.Equal(5, ack.GetProperty("params").GetProperty("seq").GetInt32());

        // Confirm no earlier seq acks remain queued.
        var barrier = client.GetBridgeStatusAsync(ct);
        var next = await ReadAsync(server, ct);
        Assert.Equal("bridge.status", next.GetProperty("method").GetString());
        await ReplyAsync(server, next, """{"ok":true}""", ct);
        await barrier;
    }

    [Fact]
    public async Task PipelinedInputCoalescesUnderCongestionInStrictFifoOrderAndRespectsBoundaries()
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
        await ReplyInitialPingAsync(server, client, ct);

        // Hold SendGate so queued pipelined inputs coalesce while maintaining FIFO and terminal boundaries.
        Task[] t1FirstBurst;
        Task canceledWrite;
        Task t2Write;
        Task t1TrailingWrite;
        using var cancelSource = new CancellationTokenSource();
        using (await client.HoldSendGateForTestingAsync(ct))
        {
            t1FirstBurst = Enumerable.Range(0, 10)
                .Select(i => client.SendTerminalInputPipelinedAsync("local", 7, "t1", [(byte)i], ct))
                .ToArray();
            canceledWrite = client.SendTerminalInputPipelinedAsync("local", 7, "t1", [77], cancelSource.Token);
            t2Write = client.SendTerminalInputPipelinedAsync("local", 7, "t2", [99], ct);
            t1TrailingWrite = client.SendTerminalInputPipelinedAsync("local", 7, "t1", [100], ct);

            cancelSource.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => canceledWrite.WaitAsync(ct));
        }

        var firstFrame = await ReadAsync(server, ct);
        AssertScope(firstFrame, "terminal.input");
        Assert.Equal("t1", firstFrame.GetProperty("params").GetProperty("terminal_id").GetString());
        Assert.Equal(Enumerable.Range(0, 10).Select(i => (byte)i).ToArray(),
            firstFrame.GetProperty("params").GetProperty("data").GetBytesFromBase64());

        var secondFrame = await ReadAsync(server, ct);
        AssertScope(secondFrame, "terminal.input");
        Assert.Equal("t2", secondFrame.GetProperty("params").GetProperty("terminal_id").GetString());
        Assert.Equal(new byte[] { 99 }, secondFrame.GetProperty("params").GetProperty("data").GetBytesFromBase64());

        var thirdFrame = await ReadAsync(server, ct);
        AssertScope(thirdFrame, "terminal.input");
        Assert.Equal("t1", thirdFrame.GetProperty("params").GetProperty("terminal_id").GetString());
        Assert.Equal(new byte[] { 100 }, thirdFrame.GetProperty("params").GetProperty("data").GetBytesFromBase64());

        await Task.WhenAll(t1FirstBurst).WaitAsync(ct);
        await t2Write.WaitAsync(ct);
        await t1TrailingWrite.WaitAsync(ct);

        // Verify 4096-byte coalescing cap splits oversized consecutive inputs.
        var chunkA = Enumerable.Repeat((byte)'A', 3000).ToArray();
        var chunkB = Enumerable.Repeat((byte)'B', 3000).ToArray();
        Task writeA;
        Task writeB;
        using (await client.HoldSendGateForTestingAsync(ct))
        {
            writeA = client.SendTerminalInputPipelinedAsync("local", 7, "t1", chunkA, ct);
            writeB = client.SendTerminalInputPipelinedAsync("local", 7, "t1", chunkB, ct);
        }

        var capFrameA = await ReadAsync(server, ct);
        var capFrameB = await ReadAsync(server, ct);
        Assert.Equal(chunkA, capFrameA.GetProperty("params").GetProperty("data").GetBytesFromBase64());
        Assert.Equal(chunkB, capFrameB.GetProperty("params").GetProperty("data").GetBytesFromBase64());
        await Task.WhenAll(writeA, writeB).WaitAsync(ct);
    }

    [Fact]
    public void ReconnectBackoffUsesFastJitteredProgression()
    {
        var delay = TimeSpan.FromMilliseconds(250);
        Assert.Equal(TimeSpan.FromMilliseconds(500), delay = ThyraWsClient.NextReconnectDelay(delay));
        Assert.Equal(TimeSpan.FromSeconds(1), delay = ThyraWsClient.NextReconnectDelay(delay));
        Assert.Equal(TimeSpan.FromSeconds(2), delay = ThyraWsClient.NextReconnectDelay(delay));
        Assert.Equal(TimeSpan.FromSeconds(4), delay = ThyraWsClient.NextReconnectDelay(delay));
        Assert.Equal(TimeSpan.FromSeconds(4), ThyraWsClient.NextReconnectDelay(delay));

        for (int i = 0; i < 50; i++)
        {
            var jittered = ThyraWsClient.ApplyReconnectJitter(TimeSpan.FromSeconds(1));
            Assert.InRange(jittered.TotalMilliseconds, 800, 1200);
        }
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
            await ReplyInitialPingAsync(first, client, ct);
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
        await ReplyInitialPingAsync(server, client, ct);

        var writes = Enumerable.Range(0, 50)
            .Select(key => client.SendTerminalInputPipelinedAsync("local", 7, "terminal", [(byte)key]))
            .ToArray();

        var requests = new List<JsonElement>();
        var receivedBytes = new List<byte>(50);
        while (receivedBytes.Count < writes.Length)
        {
            var request = await ReadAsync(server, ct);
            AssertScope(request, "terminal.input");
            var parameters = request.GetProperty("params");
            Assert.Equal("terminal", parameters.GetProperty("terminal_id").GetString());
            receivedBytes.AddRange(parameters.GetProperty("data").GetBytesFromBase64());
            requests.Add(request);
        }

        await Task.WhenAll(writes).WaitAsync(ct);
        Assert.Equal(Enumerable.Range(0, 50).Select(key => (byte)key).ToArray(), receivedBytes.ToArray());
        Assert.Equal(requests.Count, client.PendingCount);
        Assert.Equal(requests.Count, requests.Select(request => request.GetProperty("id").GetString()).Distinct().Count());

        // Reply in a different order and include one RPC error.
        requests.Reverse();
        foreach (var request in requests.Take(requests.Count - 1))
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
        await ReplyInitialPingAsync(server, client, ct);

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
        await ReplyInitialPingAsync(server, client, ct);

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
        await ReplyInitialPingAsync(server, client, ct);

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
        await ReplyInitialPingAsync(server, client, ct);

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
        await ReplyInitialPingAsync(server, client, ct);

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
        await ReplyInitialPingAsync(server, client, ct);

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
        await ReplyInitialPingAsync(second, client, ct);
        connectCancellation.Cancel();

        var status = client.GetBridgeStatusAsync();
        await ReplyAsync(second, await ReadAsync(second, ct), """{"ok":true}""", ct);
        await status.WaitAsync(ct);
        await client.DisposeAsync();
        Assert.Equal(BridgeConnectionState.Disconnected, client.State);
        await Assert.ThrowsAsync<ObjectDisposedException>(() => client.ConnectAsync(origin));
    }

    [Fact]
    public async Task UploadImagePostsRawBytesToScopedEndpointAndReturnsHostPath()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var image = Enumerable.Range(0, 4096).Select(i => (byte)(i * 31 % 256)).ToArray();

        var upload = client.UploadImageAsync(origin + "/saved/path?discard=true", " thyra_session=example ",
            "alpha:remote-1", 7, image, "../JPG", "image/jpeg", ct);
        var request = await ServeHttpOnceAsync(listener, 200, "OK",
            """{"path":"/tmp/herdr-img-1700000000000-0123456789abcdef0123456789abcdef.jpg","remote":false}""", ct);

        Assert.Equal("/tmp/herdr-img-1700000000000-0123456789abcdef0123456789abcdef.jpg", await upload.WaitAsync(ct));
        Assert.Equal("POST /api/connections/alpha%3Aremote-1/upload-image?connection_generation=7 HTTP/1.1",
            request.RequestLine);
        Assert.Equal("jpg", request.Headers["x-image-ext"]);
        Assert.Equal("image/jpeg", request.Headers["Content-Type"]);
        Assert.Equal(origin, request.Headers["Origin"]);
        Assert.Equal("thyra_session=example", request.Headers["Cookie"]);
        Assert.Equal(image.Length.ToString(System.Globalization.CultureInfo.InvariantCulture),
            request.Headers["Content-Length"]);
        Assert.Equal(image, request.Body);
    }

    [Theory]
    [InlineData(413, "Payload Too Large", """{"error":"image too large (>25MB)"}""", "image too large (>25MB)")]
    [InlineData(409, "Conflict", """{"error":"connection generation changed: 8"}""", "connection generation changed: 8")]
    [InlineData(502, "Bad Gateway", "proxy unavailable", "proxy unavailable")]
    [InlineData(500, "Internal Server Error", "", "Image upload failed (500 Internal Server Error).")]
    [InlineData(200, "OK", """{"remote":true}""", "did not include a path")]
    [InlineData(200, "OK", """{"path":""}""", "did not include a path")]
    [InlineData(200, "OK", """{"path":"/tmp/x.png\nrm -rf ~"}""", "invalid path")]
    [InlineData(200, "OK", "<html>ok</html>", "not valid JSON")]
    public async Task UploadImageReportsServerErrorsAndInvalidReplies(
        int status, string reason, string body, string expected)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();

        var upload = client.UploadImageAsync(origin, null, "local", 7, new byte[] { 0x89, 0x50, 0x4e, 0x47 },
            cancellationToken: ct);
        var request = await ServeHttpOnceAsync(listener, status, reason, body, ct);

        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => upload.WaitAsync(ct));
        Assert.Contains(expected, error.Message, StringComparison.Ordinal);
        Assert.Equal("png", request.Headers["x-image-ext"]);
        Assert.Equal("image/png", request.Headers["Content-Type"]);
        Assert.False(request.Headers.ContainsKey("Cookie"));
    }

    [Fact]
    public async Task UploadImageRejectsInvalidArgumentsBeforeSending()
    {
        await using var client = new ThyraWsClient();
        byte[] image = [1, 2, 3];
        await Assert.ThrowsAsync<ArgumentException>(() =>
            client.UploadImageAsync("http://127.0.0.1:1", null, "local", 7, ReadOnlyMemory<byte>.Empty));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            client.UploadImageAsync("http://127.0.0.1:1", null, "local", 7,
                new byte[ThyraWsClient.MaxImageUploadBytes + 1]));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            client.UploadImageAsync("http://127.0.0.1:1", null, " ", 7, image));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            client.UploadImageAsync("http://127.0.0.1:1", null, "local", -1, image));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            client.UploadImageAsync("http://thyra.example.com", "thyra_session=example", "local", 7, image));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            client.UploadImageAsync("http://127.0.0.1:1", "a=b\r\nX-Evil: 1", "local", 7, image));
    }

    [Theory]
    [InlineData("PNG", "png")]
    [InlineData("../JPG", "jpg")]
    [InlineData(".webp", "webp")]
    [InlineData("", "png")]
    [InlineData("../..", "png")]
    [InlineData(null, "png")]
    [InlineData("abcdefghijklmnopqrstuvwxyz", "abcdefghijklmnop")]
    public void SanitizesImageExtensionLikeTheServer(string? extension, string expected) =>
        Assert.Equal(expected, ThyraWsClient.SanitizeImageExtension(extension));

    [Theory]
    [InlineData("one\r\ntwo\nthree\rfour", false, "one\rtwo\rthree\rfour")]
    [InlineData("one\r\ntwo\nthree", true, "\x1b[200~one\rtwo\rthree\x1b[201~")]
    [InlineData("\n\r\n\n", true, "\x1b[200~\r\r\r\x1b[201~")]
    [InlineData("no newline", false, "no newline")]
    public void PasteNormalizesLineEndingsLikeXterm(string text, bool bracketed, string expected)
    {
        Assert.Equal(expected, Encoding.UTF8.GetString(VtInputEncoder.EncodePaste(text, bracketed)));
        Assert.Equal(text.Replace("\r\n", "\r").Replace("\n", "\r"), ThyraWsClient.NormalizePasteLineEndings(text));
    }

    [Fact]
    public async Task PasteCollaborationAndFileRpcsUseTheWebWireProtocol()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var snapshots = Channel.CreateUnbounded<(string Connection, CollaborationSnapshotInfo Snapshot)>();
        var owners = Channel.CreateUnbounded<(string Connection, IReadOnlyList<Wire.CollaborationDisplayOwner> Owners)>();
        var identities = Channel.CreateUnbounded<BridgeIdentityInfo>();
        client.CollaborationSnapshotReceived += (connection, snapshot) => snapshots.Writer.TryWrite((connection, snapshot));
        client.DisplayOwnersReceived += (connection, list) => owners.Writer.TryWrite((connection, list));
        client.BridgeIdentityReceived += identity => identities.Writer.TryWrite(identity);

        var connecting = client.ConnectAsync(origin, null, ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, origin, null, ct);
        await SendAsync(server, Hello, ct);
        await connecting;
        await ReplyInitialPingAsync(server, client, ct);

        var paste = client.SendPaneInputTextAsync("local", 7, "pane", "echo one\r\necho two\n", ct);
        var pasteRequest = await ReadAsync(server, ct);
        AssertScope(pasteRequest, "pane.send_input");
        var pasteParams = pasteRequest.GetProperty("params");
        Assert.Equal("pane", pasteParams.GetProperty("pane_id").GetString());
        Assert.Equal("echo one\recho two\r", pasteParams.GetProperty("text").GetString());
        Assert.Equal(JsonValueKind.Array, pasteParams.GetProperty("keys").ValueKind);
        Assert.Equal(0, pasteParams.GetProperty("keys").GetArrayLength());
        await ReplyAsync(server, pasteRequest, """{"ok":true}""", ct, scoped: true);
        await paste;

        var identity = client.GetBridgeIdentityAsync(ct);
        var identityRequest = await ReadAsync(server, ct);
        Assert.Equal("bridge.identity", identityRequest.GetProperty("method").GetString());
        Assert.False(identityRequest.TryGetProperty("connection_id", out _));
        Assert.True(identityRequest.GetProperty("params").GetProperty("hints").GetProperty("standalone").GetBoolean());
        await ReplyAsync(server, identityRequest, """
            {"identity":{"person_id":"p-self","device_id":"d-desk","display_name":null,"custom_name":false,
             "color":"#8250df","device_name":"Desk","match":"cookie"},"migrated":false}
            """, ct);
        var expectedIdentity = new BridgeIdentityInfo("p-self", "d-desk", null, "Desk", "#8250df");
        Assert.Equal(expectedIdentity, await identity);
        Assert.Equal(expectedIdentity, await identities.Reader.ReadAsync(ct));
        Assert.Equal(expectedIdentity, client.Identity);

        var presence = client.UpdateCollaborationPresenceAsync("local", 7, "participant", "Yubo", "#8250df",
            "active", "w1", null, "pane", typing: true, ct);
        var presenceRequest = await ReadAsync(server, ct);
        AssertScope(presenceRequest, "collaboration.update");
        var presenceParams = presenceRequest.GetProperty("params");
        Assert.Equal("participant", presenceParams.GetProperty("participant_id").GetString());
        Assert.Equal("Yubo", presenceParams.GetProperty("display_name").GetString());
        Assert.Equal("editor", presenceParams.GetProperty("role").GetString());
        Assert.Equal("active", presenceParams.GetProperty("activity").GetString());
        Assert.Equal("windows", presenceParams.GetProperty("surface").GetString());
        Assert.True(presenceParams.GetProperty("typing").GetBoolean());
        Assert.Equal("w1", presenceParams.GetProperty("workspace_id").GetString());
        Assert.False(presenceParams.TryGetProperty("tab_id", out _));
        Assert.Equal("pane", presenceParams.GetProperty("pane_id").GetString());
        await ReplyAsync(server, presenceRequest, SnapshotJson(claimedBy: null, displayOwner: null), ct, scoped: true);
        Assert.Equal(2, (await presence).Participants.Count);
        var (snapshotConnection, published) = await snapshots.Reader.ReadAsync(ct);
        Assert.Equal("local", snapshotConnection);
        Assert.Empty(published.PaneClaims);

        var claim = client.ClaimPaneControlAsync("local", 7, "pane", "participant", takeDisplay: true,
            cancellationToken: ct);
        var claimRequest = await ReadAsync(server, ct);
        AssertScope(claimRequest, "collaboration.claim");
        var claimParams = claimRequest.GetProperty("params");
        Assert.Equal("pane", claimParams.GetProperty("pane_id").GetString());
        Assert.Equal("participant", claimParams.GetProperty("participant_id").GetString());
        Assert.True(claimParams.GetProperty("takeover").GetBoolean());
        Assert.Equal(15000, claimParams.GetProperty("protect_ms").GetInt32());
        await ReplyAsync(server, claimRequest, """{"type":"collaboration_claim","granted":true}""", ct, scoped: true);
        var displayRequest = await ReadAsync(server, ct);
        AssertScope(displayRequest, "terminal.display");
        Assert.Equal("pane", displayRequest.GetProperty("params").GetProperty("pane_id").GetString());
        Assert.Equal("take", displayRequest.GetProperty("params").GetProperty("action").GetString());
        await ReplyAsync(server, displayRequest,
            """{"display_owners":[{"pane_id":"pane","participant_id":"participant","pinned":false,"since_unix_ms":5}]}""",
            ct, scoped: true);
        var listRequest = await ReadAsync(server, ct);
        AssertScope(listRequest, "collaboration.list");
        await ReplyAsync(server, listRequest, SnapshotJson(claimedBy: "participant", displayOwner: "participant"), ct,
            scoped: true);
        var claimed = await claim;
        Assert.True(claimed.Granted);
        Assert.Equal(Owner("participant", false, 5), Assert.Single(claimed.DisplayOwners!));
        var access = PaneControlEvaluator.Evaluate(claimed.Snapshot, "pane", "participant", false, "p-self", 10_000);
        Assert.Equal("In control", access.StatusLabel);
        Assert.True(access.CanResize);

        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"event":"collaboration.display",
             "data":{"type":"collaboration_display","display_owners":[
               {"pane_id":"pane","participant_id":"web-alice","pinned":true,"since_unix_ms":9}]}}
            """, ct);
        await SendAsync(server, """
            {"connection_id":"local","connection_generation":7,"event":"collaboration.focus",
             "data":{"type":"collaboration_focus","focus":{"participant_id":"web-alice","workspace_id":"w2",
               "pane_id":"other","activity":"away"}}}
            """, ct);
        IReadOnlyList<Wire.CollaborationDisplayOwner> pushed;
        do
            pushed = (await owners.Reader.ReadAsync(ct)).Owners;
        while (pushed.Single().ParticipantId != "web-alice");
        CollaborationSnapshotInfo latest;
        do
            latest = (await snapshots.Reader.ReadAsync(ct)).Snapshot;
        while (latest.Participants.Single(item => item.ParticipantId == "web-alice").Activity != "away");
        var alice = latest.Participants.Single(item => item.ParticipantId == "web-alice");
        Assert.Equal("w2", alice.WorkspaceId);
        Assert.Null(alice.TabId);
        Assert.Equal("other", alice.PaneId);
        Assert.Equal("web-alice", Assert.Single(latest.DisplayOwners).ParticipantId);
        var typing = PaneControlEvaluator.Evaluate(latest, "pane", "participant", false, "p-self", 10_000);
        Assert.True(typing.InputOnly);
        Assert.False(typing.DisplayActive);
        Assert.Equal("Typing", typing.StatusLabel);
        Assert.Same(latest, client.GetCachedCollaborationSnapshot("local"));

        await SendAsync(server, $$$"""
            {"connection_id":"local","connection_generation":7,"event":"collaboration.updated",
             "data":{"type":"collaboration_updated",{{{SnapshotJson(claimedBy: null, displayOwner: null)[1..^1]}}}}}
            """, ct);
        do
            latest = (await snapshots.Reader.ReadAsync(ct)).Snapshot;
        while (latest.PaneClaims.Count != 0);

        var release = client.ReleasePaneControlAsync("local", 7, "pane", "participant", ct);
        var releaseRequest = await ReadAsync(server, ct);
        AssertScope(releaseRequest, "collaboration.release");
        Assert.Equal("pane", releaseRequest.GetProperty("params").GetProperty("pane_id").GetString());
        Assert.Equal("participant", releaseRequest.GetProperty("params").GetProperty("participant_id").GetString());
        Assert.False(releaseRequest.GetProperty("params").TryGetProperty("takeover", out _));
        await ReplyAsync(server, releaseRequest, """{"type":"collaboration_released","released":true}""", ct,
            scoped: true);
        var refresh = await ReadAsync(server, ct);
        AssertScope(refresh, "collaboration.list");
        await ReplyAsync(server, refresh, SnapshotJson(claimedBy: null, displayOwner: null), ct, scoped: true);
        Assert.True(await release);

        foreach (var action in new[] { "take", "join", "release" })
        {
            var activity = client.UpdatePaneDisplayActivityAsync("local", 7, "pane", action != "release", action == "join", ct);
            var request = await ReadAsync(server, ct);
            AssertScope(request, "terminal.display");
            Assert.Equal(action, request.GetProperty("params").GetProperty("action").GetString());
            Assert.True(request.GetProperty("params").GetProperty("automatic").GetBoolean());
            await ReplyAsync(server, request, """{"display_owners":[]}""", ct, scoped: true);
            await activity;
        }

        var pin = client.SetPaneDisplayOwnerAsync("local", 7, "pane", pinned: true, ct);
        var pinRequest = await ReadAsync(server, ct);
        AssertScope(pinRequest, "terminal.display");
        Assert.Equal("pin", pinRequest.GetProperty("params").GetProperty("action").GetString());
        await ReplyAsync(server, pinRequest, """{"display_owners":[]}""", ct, scoped: true);
        Assert.Empty(await pin);
        var clear = client.ClearPaneDisplayOwnerAsync("local", 7, "pane", ct);
        var clearRequest = await ReadAsync(server, ct);
        Assert.Equal("release", clearRequest.GetProperty("params").GetProperty("action").GetString());
        await ReplyAsync(server, clearRequest, """{"display_owners":[]}""", ct, scoped: true);
        await clear;

        var attach = client.AttachTerminalAsync("local", 7, "terminal", "pane", 80, 24, preserveSize: true,
            cancellationToken: ct);
        var attachRequest = await ReadAsync(server, ct);
        AssertScope(attachRequest, "terminal.attach");
        Assert.True(attachRequest.GetProperty("params").GetProperty("preserve_size").GetBoolean());
        await ReplyAsync(server, attachRequest, """{"ok":true}""", ct, scoped: true);
        await attach;

        var files = client.ListWorkspaceFilesAsync("local", 7, "w1", "src", showHidden: true, ct);
        var filesRequest = await ReadAsync(server, ct);
        AssertScope(filesRequest, "file.list");
        var filesParams = filesRequest.GetProperty("params");
        Assert.Equal("w1", filesParams.GetProperty("workspace_id").GetString());
        Assert.Equal("src", filesParams.GetProperty("path").GetString());
        Assert.True(filesParams.GetProperty("show_hidden").GetBoolean());
        Assert.False(filesParams.TryGetProperty("scope", out _));
        await ReplyAsync(server, filesRequest, """
            {"root":"/home/me/repo","path":"src","truncated":false,"workspace_id":"w1","repo_name":"repo",
             "checkout_path":"/home/me/repo","entries":[
               {"name":"lib","path":"src/lib","type":"directory","size":4096,"mtime_ms":1.5,"hidden":false},
               {"name":"link","path":"src/link","type":"symlink","symlink_target_type":"directory","size":3,
                "mtime_ms":2,"hidden":false},
               {"name":"out.log","path":"src/out.log","type":"file","size":12,"mtime_ms":3,"hidden":false,
                "ignored":true}]}
            """, ct, scoped: true);
        var listing = await files;
        Assert.Equal(("w1", "/home/me/repo", "src", false), (listing.WorkspaceId, listing.Root, listing.Path, listing.Truncated));
        Assert.Equal(new Wire.FileExplorerEntry { Name = "lib", Path = "src/lib", Type = "directory", Size = 4096, MtimeMs = 1, Hidden = false, Ignored = false }, listing.Entries[0]);
        Assert.True(listing.Entries[1].IsDirectory());
        Assert.True(listing.Entries[2].Ignored);
        Assert.False(listing.Entries[2].IsDirectory());

        var read = client.ReadWorkspaceFileTextAsync("local", 7, "w1", "~/notes.md", ct);
        var readRequest = await ReadAsync(server, ct);
        AssertScope(readRequest, "file.read");
        Assert.Equal("~/notes.md", readRequest.GetProperty("params").GetProperty("path").GetString());
        Assert.Equal("filesystem", readRequest.GetProperty("params").GetProperty("scope").GetString());
        await ReplyAsync(server, readRequest, """
            {"root":"/home/me","path":"/home/me/notes.md","size":7,"mtime_ms":1,"truncated":false,"text":"# Notes",
             "binary":false,"workspace_id":"w1","checkout_path":"/home/me/repo"}
            """, ct, scoped: true);
        Assert.Equal("# Notes", await read);

        await client.DisconnectAsync();
        Assert.Null(client.Identity);
        Assert.Null(client.GetCachedCollaborationSnapshot("local"));
    }

    [Theory]
    [InlineData("/etc/hosts", true)]
    [InlineData("C:\\Users", true)]
    [InlineData("d:/repo", true)]
    [InlineData("~", true)]
    [InlineData("~/x", true)]
    [InlineData("~x", false)]
    [InlineData("src/main.rs", false)]
    [InlineData("", false)]
    [InlineData(null, false)]
    public void FilesystemPathsMatchTheWebInspector(string? path, bool expected) =>
        Assert.Equal(expected, ThyraWsClient.IsFilesystemPath(path));

    [Fact]
    public void ParsesCollaborationSnapshotWithServerClockOffset()
    {
        using var document = JsonDocument.Parse(SnapshotJson(claimedBy: "web-alice", displayOwner: "web-alice"));
        var snapshot = ProtocolJson.ReadCollaborationSnapshot(document.RootElement, nowUnixMs: 10_000)!;

        Assert.Equal(500, snapshot.ClockOffsetMs);
        Assert.Equal(45_000, snapshot.LeaseTtlMs);
        Assert.Equal(new Wire.CollaborationParticipant
        {
            ParticipantId = "participant", DisplayName = "Yubo", Color = "#8250df", Role = "editor", Activity = "active",
            Surface = "windows", WorkspaceId = "w1", PaneId = "pane", PersonId = "p-self", DeviceId = "d-desk",
            Typing = true, UpdatedAtUnixMs = 1, ExpiresAtUnixMs = 2,
        }, snapshot.Participants[0]);
        Assert.Equal(Claim("web-alice", 16_000) with { UpdatedAtUnixMs = 2000 }, Assert.Single(snapshot.PaneClaims));
        Assert.Equal(Owner("web-alice", true, 900), Assert.Single(snapshot.DisplayOwners));
        Assert.Equal(new Wire.CollaborationDevice { Name = "Laptop", Os = "macOS", Match = "cookie" }, snapshot.Devices["d-laptop"]);

        using var legacy = JsonDocument.Parse("""
            {"snapshot":{"participants":[{"participant_id":"a"},{"display_name":"no id"}],
             "pane_claims":[{"pane_id":"p","participant_id":"a","expires_at_unix_ms":5}]}}
            """);
        var old = ProtocolJson.ReadCollaborationSnapshot(legacy.RootElement, 10_000)!;
        Assert.Equal(0, old.ClockOffsetMs);
        Assert.Equal(45_000, old.LeaseTtlMs);
        Assert.Equal("a", Assert.Single(old.Participants).ParticipantId);
        Assert.Equal(0, Assert.Single(old.PaneClaims).ProtectedUntilUnixMs);
        Assert.Empty(old.DisplayOwners);
        Assert.Empty(old.Devices);

        using var invalid = JsonDocument.Parse("""{"snapshot":{"participants":[]}}""");
        Assert.Null(ProtocolJson.ReadCollaborationSnapshot(invalid.RootElement, 0));
    }

    [Fact]
    public void PaneControlViewingInControlAndReadOnly()
    {
        var empty = Snapshot([]);
        var viewing = PaneControlEvaluator.Evaluate(empty, "pane", "self", localViewOnly: true, "p-self", 10_000);
        Assert.False(viewing.ViewOnly);
        Assert.True(viewing.Viewing);
        Assert.False(viewing.CanResize);
        Assert.Equal("Viewing", viewing.StatusLabel);
        Assert.Null(PaneControlEvaluator.InputTakeoverMode(viewing));

        var free = PaneControlEvaluator.Evaluate(empty, "pane", "self", false, "p-self", 10_000);
        Assert.False(free.ViewOnly);
        Assert.False(free.CanResize);
        Assert.Null(free.StatusLabel);
        Assert.Null(free.OwnerName);

        var mine = Snapshot([Claim("self")]);
        var control = PaneControlEvaluator.Evaluate(mine, "pane", "self", false, "p-self", 10_000);
        Assert.True(control.OwnsLayout);
        Assert.False(control.CanResize);
        Assert.False(control.InputOnly);
        Assert.Null(control.StatusLabel);

        var displayOnly = PaneControlEvaluator.Evaluate(
            Snapshot([], [Owner("self", false, 900)]), "pane", "self", false, "p-self", 10_000);
        Assert.False(displayOnly.OwnsLayout);
        Assert.True(displayOnly.CanResize);
        Assert.Equal("In control", displayOnly.StatusLabel);
        Assert.Equal("Yubo (Desk)", control.OwnerName);
        Assert.Equal(0, control.ProtectedUntilLocalMs);

        var readOnly = PaneControlEvaluator.Evaluate(empty, "pane", "self", false, "p-self", 10_000, readOnly: true);
        Assert.True(readOnly.ViewOnly);
        Assert.True(readOnly.ReadOnly);
        Assert.False(readOnly.CanResize);
        Assert.Equal("Viewing", readOnly.StatusLabel);
        Assert.Null(PaneControlEvaluator.InputTakeoverMode(readOnly));
    }

    [Fact]
    public void PaneControlTypingWhileAnotherDeviceDisplaysThePane()
    {
        var snapshot = Snapshot([Claim("self")], [Owner("alice", true, 900)]);
        var access = PaneControlEvaluator.Evaluate(snapshot, "pane", "self", false, "p-self", 10_000);

        Assert.True(access.InputOnly);
        Assert.True(access.OwnsLayout);
        Assert.False(access.CanResize);
        Assert.True(access.HasForeignDisplay);
        Assert.False(access.DisplayMine);
        Assert.True(access.DisplayPinned);
        Assert.True(access.DisplayActive);
        Assert.Equal("Alice (Laptop)", access.DisplayName);
        Assert.Equal("Typing", access.StatusLabel);

        var pinnedHere = Snapshot([], [Owner("old-page", true, 900)]);
        var here = PaneControlEvaluator.Evaluate(pinnedHere, "pane", "self", false, "p-self", 10_000);
        Assert.False(here.DisplayMine);
        Assert.False(here.CanResize);
        Assert.False(here.DisplayActive);
        Assert.Equal("Yubo (Desk)", here.DisplayName);
    }

    [Fact]
    public void PaneControlProtectedByAnotherPersonUsesTheServerClock()
    {
        var snapshot = Snapshot([Claim("alice", protectedUntil: 16_000)]) with { ClockOffsetMs = 500 };
        var access = PaneControlEvaluator.Evaluate(snapshot, "pane", "self", false, "p-self", 10_000);

        Assert.True(access.ViewOnly);
        Assert.False(access.ReadOnly);
        Assert.False(access.CanResize);
        Assert.Equal("Alice (Laptop)", access.OwnerName);
        Assert.Equal(15_500, access.ProtectedUntilLocalMs);
        Assert.True(access.IsProtected(10_000));
        Assert.Equal("Viewing", access.StatusLabel);
        Assert.Null(PaneControlEvaluator.InputTakeoverMode(access));

        var manager = PaneControlEvaluator.Evaluate(snapshot, "pane", "self", false, "p-self", 10_000,
            overridesProtection: true);
        Assert.Equal(0, manager.ProtectedUntilLocalMs);
        Assert.True(manager.ViewOnly);

        var expired = Snapshot([Claim("alice", expires: 10_400)]) with { ClockOffsetMs = 500 };
        var free = PaneControlEvaluator.Evaluate(expired, "pane", "self", false, "p-self", 10_000);
        Assert.False(free.ViewOnly);
        Assert.Null(free.OwnerName);

        var unknown = PaneControlEvaluator.Evaluate(Snapshot([Claim("ghost")]), "pane", "self", false, "p-self", 10_000);
        Assert.Equal(PaneControlEvaluator.AnotherCollaborator, unknown.OwnerName);
    }

    [Fact]
    public void PaneControlSamePersonOtherWindowCanTakeOverOnInput()
    {
        var resize = PaneControlEvaluator.Evaluate(Snapshot([Claim("self-laptop", protectedUntil: 20_000)]), "pane",
            "self", false, "p-self", 10_000);
        Assert.False(resize.ViewOnly);
        Assert.False(resize.OwnsLayout);
        Assert.False(resize.CanResize);
        Assert.Equal(0, resize.ProtectedUntilLocalMs);
        Assert.Equal("resize", PaneControlEvaluator.InputTakeoverMode(resize));

        var type = PaneControlEvaluator.Evaluate(
            Snapshot([Claim("self-laptop")], [Owner("alice", false, 1)]), "pane", "self", false, "p-self", 10_000);
        Assert.Equal("resize", PaneControlEvaluator.InputTakeoverMode(type));

        var otherPerson = PaneControlEvaluator.Evaluate(Snapshot([Claim("self-laptop")]), "pane", "self", false,
            "p-someone-else", 10_000);
        Assert.True(otherPerson.ViewOnly);
    }

    [Fact]
    public void VoiceWavUsesTheCanonicalHeaderTheServerAccepts()
    {
        byte[] pcm = [1, 0, 0xff, 0x7f, 0x00, 0x80, 9];
        var wav = VoiceWav.EncodePcm16Mono(pcm);

        Assert.Equal(44 + 6, wav.Length);
        Assert.Equal("RIFF", Encoding.ASCII.GetString(wav, 0, 4));
        Assert.Equal(36 + 6, BitConverter.ToInt32(wav, 4));
        Assert.Equal("WAVEfmt ", Encoding.ASCII.GetString(wav, 8, 8));
        Assert.Equal(16, BitConverter.ToInt32(wav, 16));
        Assert.Equal(1, BitConverter.ToInt16(wav, 20));
        Assert.Equal(1, BitConverter.ToInt16(wav, 22));
        Assert.Equal(16_000, BitConverter.ToInt32(wav, 24));
        Assert.Equal(32_000, BitConverter.ToInt32(wav, 28));
        Assert.Equal(2, BitConverter.ToInt16(wav, 32));
        Assert.Equal(16, BitConverter.ToInt16(wav, 34));
        Assert.Equal("data", Encoding.ASCII.GetString(wav, 36, 4));
        Assert.Equal(6, BitConverter.ToInt32(wav, 40));
        Assert.Equal(pcm[..6], wav[44..]);
        Assert.Null(VoiceWav.Validate(wav));

        Assert.Equal("audio segment is empty", VoiceWav.Validate(VoiceWav.EncodePcm16Mono([])));
        Assert.Equal("audio must be 16 kHz mono PCM16 WAV",
            VoiceWav.Validate(VoiceWav.EncodePcm16Mono(pcm, sampleRate: 48_000)));
        Assert.Equal(9_600_044, VoiceWav.MaxBytes);
    }

    [Fact]
    public async Task VoiceEndpointsSendWavAndJsonAndReadServerReplies()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();

        var status = client.GetVoiceStatusAsync(origin, "thyra_session=example", ct);
        var statusRequest = await ServeHttpOnceAsync(listener, 200, "OK",
            """{"available":true,"provider":"Whisper","fallbacks":[],"cleanup":{"available":true,"model":"haiku"}}""", ct);
        Assert.Equal(new VoiceStatusInfo(true, "Whisper", true, "haiku"), await status.WaitAsync(ct));
        Assert.Equal("GET /api/voice/status HTTP/1.1", statusRequest.RequestLine);
        Assert.Equal("thyra_session=example", statusRequest.Headers["Cookie"]);
        Assert.Equal(origin, statusRequest.Headers["Origin"]);

        var unavailable = client.GetVoiceStatusAsync(origin, null, ct);
        await ServeHttpOnceAsync(listener, 200, "OK", """{"available":false}""", ct);
        Assert.Equal(new VoiceStatusInfo(false, null, false, null), await unavailable.WaitAsync(ct));

        var wav = VoiceWav.EncodePcm16Mono(new byte[3200]);
        var transcribe = client.TranscribeVoiceWavAsync(origin, null, wav, ct);
        var transcribeRequest = await ServeHttpOnceAsync(listener, 200, "OK",
            """{"text":"  hello world \n","provider":"Whisper"}""", ct);
        Assert.Equal("hello world", await transcribe.WaitAsync(ct));
        Assert.Equal("POST /api/voice/transcribe HTTP/1.1", transcribeRequest.RequestLine);
        Assert.Equal("audio/wav", transcribeRequest.Headers["Content-Type"]);
        Assert.Equal(wav, transcribeRequest.Body);

        var failed = client.TranscribeVoiceWavAsync(origin, null, wav, ct);
        await ServeHttpOnceAsync(listener, 503, "Service Unavailable",
            """{"error":"voice input is not configured on this server"}""", ct);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => failed.WaitAsync(ct));
        Assert.Equal("Transcription failed (503 Service Unavailable): voice input is not configured on this server",
            error.Message);
        await Assert.ThrowsAsync<ArgumentException>(() =>
            client.TranscribeVoiceWavAsync(origin, null, VoiceWav.EncodePcm16Mono([]), ct));

        var cleanup = client.CleanupVoiceTextAsync(origin, null, "um so like fix the bug", cancellationToken: ct);
        var cleanupRequest = await ServeHttpOnceAsync(listener, 200, "OK", """{"text":"Fix the bug.","model":"haiku"}""", ct);
        Assert.Equal(new VoiceCleanupResult("Fix the bug.", "haiku"), await cleanup.WaitAsync(ct));
        Assert.Equal("POST /api/voice/cleanup HTTP/1.1", cleanupRequest.RequestLine);
        Assert.StartsWith("application/json", cleanupRequest.Headers["Content-Type"], StringComparison.Ordinal);
        using var body = JsonDocument.Parse(cleanupRequest.Body);
        Assert.Equal("um so like fix the bug", body.RootElement.GetProperty("text").GetString());
        Assert.Equal("typeset", body.RootElement.GetProperty("mode").GetString());
        await Assert.ThrowsAsync<ArgumentException>(() =>
            client.CleanupVoiceTextAsync(origin, null, "text", "shout", ct));
    }

    private static Wire.CollaborationParticipant Participant(
        string id, string name, string person, string device, string activity = "active") =>
        new()
        {
            ParticipantId = id, DisplayName = name, Color = "#0969da", Role = "editor", Activity = activity, Surface = "web",
            PersonId = person, DeviceId = device, UpdatedAtUnixMs = 1000, ExpiresAtUnixMs = 50_000,
        };

    private static Wire.CollaborationDisplayOwner Owner(string participant, bool pinned, long since) =>
        new() { PaneId = "pane", ParticipantId = participant, Pinned = pinned, SinceUnixMs = since };

    private static Wire.CollaborationPaneClaim Claim(string participant, long protectedUntil = 0, long expires = 50_000) =>
        new()
        {
            PaneId = "pane", ParticipantId = participant, AcquiredAtUnixMs = 1000, UpdatedAtUnixMs = 1000,
            ExpiresAtUnixMs = expires, ProtectedUntilUnixMs = protectedUntil,
        };

    private static CollaborationSnapshotInfo Snapshot(
        Wire.CollaborationPaneClaim[] claims, Wire.CollaborationDisplayOwner[]? displayOwners = null) =>
        new([
                Participant("self", "Yubo", "p-self", "d-desk"),
                Participant("old-page", "Yubo", "p-self", "d-desk", "away"),
                Participant("self-laptop", "Yubo", "p-self", "d-yubo-laptop"),
                Participant("alice", "Alice", "p-alice", "d-laptop"),
            ],
            claims, displayOwners ?? [],
            new Dictionary<string, Wire.CollaborationDevice>
            {
                ["d-desk"] = new() { Name = "Desk", Os = "Windows" },
                ["d-laptop"] = new() { Name = "Laptop", Os = "macOS" },
            },
            45_000, 0);

    private static string SnapshotJson(string? claimedBy, string? displayOwner) =>
        "{\"snapshot\":{\"participants\":[" +
        """
        {"participant_id":"participant","display_name":"Yubo","color":"#8250df","role":"editor","activity":"active",
         "surface":"windows","workspace_id":"w1","pane_id":"pane","typing":true,"updated_at_unix_ms":1,
         "expires_at_unix_ms":2,"person_id":"p-self","device_id":"d-desk"},
        {"participant_id":"web-alice","display_name":"Alice","color":"#1a7f37","role":"editor","activity":"active",
         "surface":"web","person_id":"p-alice","device_id":"d-laptop"}],
        """ +
        "\"pane_claims\":[" + (claimedBy is null ? "" :
            $$"""{"pane_id":"pane","participant_id":"{{claimedBy}}","acquired_at_unix_ms":1000,"updated_at_unix_ms":2000,"expires_at_unix_ms":50000,"protected_until_unix_ms":16000}""") +
        "],\"display_owners\":[" + (displayOwner is null ? "" :
            $$"""{"pane_id":"pane","participant_id":"{{displayOwner}}","pinned":true,"since_unix_ms":900}""") +
        "]," +
        """
        "lease_ttl_ms":45000,"people":{"p-self":{"display_name":"Yubo","color":"#8250df"}},
        "devices":{"d-desk":{"name":"Desk","os":"Windows"},"d-laptop":{"name":"Laptop","os":"macOS","match":"cookie"}},
        "server_now_unix_ms":10500}}
        """;

    private sealed record HttpRequestCapture(string RequestLine, Dictionary<string, string> Headers, byte[] Body);

    private static async Task<HttpRequestCapture> ServeHttpOnceAsync(
        TcpListener listener, int status, string reason, string body, CancellationToken cancellationToken)
    {
        using var peer = await listener.AcceptTcpClientAsync(cancellationToken);
        var stream = peer.GetStream();
        var head = new List<byte>(1024);
        var one = new byte[1];
        while (head.Count < 4 || head[^4] != '\r' || head[^3] != '\n' || head[^2] != '\r' || head[^1] != '\n')
        {
            await stream.ReadExactlyAsync(one, cancellationToken);
            head.Add(one[0]);
        }

        var lines = Encoding.ASCII.GetString(head.ToArray()).Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var line in lines.Skip(1))
        {
            var colon = line.IndexOf(':');
            headers[line[..colon]] = line[(colon + 1)..].Trim();
        }

        var requestBody = new byte[headers.TryGetValue("Content-Length", out var length)
            ? int.Parse(length, System.Globalization.CultureInfo.InvariantCulture)
            : 0];
        await stream.ReadExactlyAsync(requestBody, cancellationToken);

        var payload = Encoding.UTF8.GetBytes(body);
        var contentType = body.StartsWith('{') ? "application/json" : "text/plain";
        var responseHead = Encoding.ASCII.GetBytes(
            $"HTTP/1.1 {status} {reason}\r\nContent-Type: {contentType}\r\nContent-Length: {payload.Length}\r\nConnection: close\r\n\r\n");
        await stream.WriteAsync(responseHead, cancellationToken);
        await stream.WriteAsync(payload, cancellationToken);
        await stream.FlushAsync(cancellationToken);
        return new(lines[0], headers, requestBody);
    }

    private static async Task<WebSocket> UpgradeAsync(
        TcpClient peer, string origin, string? cookie, CancellationToken cancellationToken, bool negotiateDeflate = false)
    {
        var stream = peer.GetStream();
        using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
        Assert.Equal("GET /ws HTTP/1.1", await reader.ReadLineAsync(cancellationToken));
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        while (await reader.ReadLineAsync(cancellationToken) is { Length: > 0 } line)
        {
            var colon = line.IndexOf(':');
            headers[line[..colon]] = line[(colon + 1)..].Trim();
        }

        Assert.Equal(origin, headers["Origin"]);
        Assert.Equal(cookie, headers.GetValueOrDefault("Cookie"));
        Assert.Contains("permessage-deflate", headers.GetValueOrDefault("Sec-WebSocket-Extensions") ?? "",
            StringComparison.OrdinalIgnoreCase);
        const string magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
        var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(headers["Sec-WebSocket-Key"] + magic)));
        var extensionHeader = negotiateDeflate ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : "";
        var response = Encoding.ASCII.GetBytes(
            $"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n{extensionHeader}\r\n");
        await stream.WriteAsync(response, cancellationToken);
        if (negotiateDeflate)
        {
            return WebSocket.CreateFromStream(stream, new WebSocketCreationOptions
            {
                IsServer = true,
                KeepAliveInterval = Timeout.InfiniteTimeSpan,
                DangerousDeflateOptions = new WebSocketDeflateOptions
                {
                    ClientContextTakeover = true,
                    ServerContextTakeover = true,
                    ClientMaxWindowBits = 15,
                    ServerMaxWindowBits = 15,
                },
            });
        }
        return WebSocket.CreateFromStream(stream, isServer: true, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
    }

    private static async Task ReplyInitialPingAsync(WebSocket server, ThyraWsClient client, CancellationToken cancellationToken)
    {
        var latencyReady = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        void OnLatency(int? latency)
        {
            if (latency is int ms)
                latencyReady.TrySetResult(ms);
        }

        client.LatencyUpdated += OnLatency;
        try
        {
            var ping = await ReadRawAsync(server, cancellationToken);
            Assert.Equal("bridge.ping", ping.GetProperty("method").GetString());
            await ReplyAsync(server, ping, """{"ok":true}""", cancellationToken);
            if (client.LatencyMs is null)
                await latencyReady.Task.WaitAsync(cancellationToken);
        }
        finally
        {
            client.LatencyUpdated -= OnLatency;
        }
    }

    private static async Task<JsonElement> ReadAsync(WebSocket socket, CancellationToken cancellationToken)
    {
        while (true)
        {
            var message = await ReadRawAsync(socket, cancellationToken);
            if (message.TryGetProperty("method", out var method) && method.GetString() == "bridge.ping")
            {
                await ReplyAsync(socket, message, """{"ok":true}""", cancellationToken);
                continue;
            }
            return message;
        }
    }

    private static async Task<JsonElement> ReadRawAsync(WebSocket socket, CancellationToken cancellationToken)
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
