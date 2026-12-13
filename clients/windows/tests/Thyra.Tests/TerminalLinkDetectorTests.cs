using Wire = Thyra.Core.Protocol.Generated;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Thyra.Core.Protocol;
using Thyra.Core.Terminal;

namespace Thyra.Tests;

public sealed class TerminalLinkDetectorTests
{
    [Theory]
    [InlineData("https://example.com/docs.", "https://example.com/docs")]
    [InlineData("https://example.com/wow!?", "https://example.com/wow")]
    [InlineData("  https://example.com/a,b;", "https://example.com/a,b")]
    [InlineData("https://en.wikipedia.org/wiki/Rust_(programming_language)",
        "https://en.wikipedia.org/wiki/Rust_(programming_language)")]
    [InlineData("https://en.wikipedia.org/wiki/Rust_(programming_language)).",
        "https://en.wikipedia.org/wiki/Rust_(programming_language)")]
    [InlineData("https://example.com/path?q=1).", "https://example.com/path?q=1")]
    [InlineData("https://example.com/a_(b", "https://example.com/a_")]
    [InlineData("https://example.com/x]", "https://example.com/x")]
    [InlineData("https://example.com/[x]", "https://example.com/[x]")]
    [InlineData("HTTP://Example.com/Case", "HTTP://Example.com/Case")]
    [InlineData("https://例子.测试/路径/文件。然后", "https://例子.测试/路径/文件")]
    [InlineData("https://example.com/naïve—dash", "https://example.com/naïve")]
    public void SanitizeHttpUrlTrimsProseAndUnbalancedDelimiters(string raw, string expected) =>
        Assert.Equal(expected, TerminalLinkDetector.SanitizeHttpUrl(raw));

    [Theory]
    [InlineData("ftp://example.com")]
    [InlineData("https://")]
    [InlineData("https://.")]
    [InlineData("example.com")]
    [InlineData("javascript:alert(1)")]
    [InlineData("httpſ://example.com")]
    public void SanitizeHttpUrlRejectsNonHttpOrHostless(string raw) =>
        Assert.Null(TerminalLinkDetector.SanitizeHttpUrl(raw));

    [Fact]
    public void FindHttpLinksReturnsExactSpansForEveryUrl()
    {
        var text = "a http://x.io/1, https://y.io/2; end";
        Assert.Equal(
            [new("http://x.io/1", 2, 15), new("https://y.io/2", 17, 31)],
            TerminalLinkDetector.FindHttpLinks(text));

        var wiki = "(https://en.wikipedia.org/wiki/Rust_(programming_language))";
        var link = Assert.Single(TerminalLinkDetector.FindHttpLinks(wiki));
        Assert.Equal("https://en.wikipedia.org/wiki/Rust_(programming_language)", link.Url);
        Assert.Equal((1, wiki.Length - 1), (link.Start, link.End));

        // Unicode prose punctuation ends one URL and the next starts right after it.
        Assert.Equal(
            [new("https://a.io/x", 0, 14), new("https://b.io/y", 15, 29)],
            TerminalLinkDetector.FindHttpLinks("https://a.io/x，https://b.io/y"));

        var unicode = Assert.Single(TerminalLinkDetector.FindHttpLinks("访问 https://例子.测试/路径/文件。"));
        Assert.Equal(new("https://例子.测试/路径/文件", 3, 22), unicode);
    }

    [Fact]
    public void FindHttpLinksSkipsSchemesGluedToWords()
    {
        Assert.Empty(TerminalLinkDetector.FindHttpLinks("xhttps://evil.com _http://evil.com 9http://evil.com"));
        Assert.Empty(TerminalLinkDetector.FindHttpLinks("no links here, just https:// and http://."));
        Assert.Equal("https://ok.io/", Assert.Single(TerminalLinkDetector.FindHttpLinks("-https://ok.io/")).Url);
    }

    [Theory]
    [InlineData("https://example.com", "https://example.com/")]
    [InlineData("HTTPS://Example.COM/Path", "https://example.com/Path")]
    [InlineData("https://example.com:443/a?b=1#c", "https://example.com/a?b=1#c")]
    [InlineData("http://localhost:8080/x).", "http://localhost:8080/x).")]
    public void NormalizeHyperlinkUrlKeepsTheWholeOsc8Target(string raw, string expected) =>
        Assert.Equal(expected, TerminalLinkDetector.NormalizeHyperlinkUrl(raw));

    [Theory]
    [InlineData("javascript:alert(1)")]
    [InlineData("file:///etc/passwd")]
    [InlineData("mailto:me@example.com")]
    [InlineData(" https://example.com")]
    [InlineData("https://example.com/a b")]
    [InlineData("https://example.com/\u0007")]
    [InlineData("https://example.com/\u0085")]
    [InlineData("https://example.com/\u00a0")]
    [InlineData("https://")]
    public void NormalizeHyperlinkUrlRejectsUnsafeTargets(string raw) =>
        Assert.Null(TerminalLinkDetector.NormalizeHyperlinkUrl(raw));

    [Theory]
    [InlineData("file:///home/yubo/a%20b.txt", "/home/yubo/a b.txt")]
    [InlineData("file://localhost/tmp/x", "/tmp/x")]
    [InlineData("FILE://LOCALHOST/tmp/x", "/tmp/x")]
    [InlineData("file:///C:/Users/me/report.html", "C:/Users/me/report.html")]
    [InlineData("file:///c:/x", "c:/x")]
    [InlineData("file:///tmp/%E4%BD%A0.md", "/tmp/你.md")]
    [InlineData("file:///a/../b", "/b")]
    [InlineData("file:///a/./b/", "/a/b/")]
    public void TryParseFileUriPathReturnsLocalPaths(string raw, string expected) =>
        Assert.Equal(expected, TerminalLinkDetector.TryParseFileUriPath(raw));

    [Theory]
    [InlineData("javascript:alert(1)")]
    [InlineData("https://example.com/x")]
    [InlineData("file://server/share/x")]
    [InlineData("file:////server/share")]
    [InlineData("file://\\\\server\\share")]
    [InlineData("file:///tmp/x?query")]
    [InlineData("file:///tmp/x#frag")]
    [InlineData("file:///tmp/%0A")]
    [InlineData("file:///tmp/a%5Cb")]
    [InlineData("file:///tmp/%ZZ")]
    [InlineData("file:///tmp/%C3")]
    [InlineData(" file:///tmp")]
    [InlineData("file:///tmp ")]
    [InlineData("file:///tmp/\u0001")]
    public void TryParseFileUriPathRejectsSharesQueriesAndControlCharacters(string raw) =>
        Assert.Null(TerminalLinkDetector.TryParseFileUriPath(raw));

    [Fact]
    public void FindFileCandidatesFindsPathsWithLocations()
    {
        Assert.Equal(
            [new("src/app.ts", 9, 19, false, 42)],
            TerminalLinkDetector.FindFileCandidates("error at src/app.ts:42:10"));
        Assert.Equal(
            [new("./report.html", 5, 18, false, null)],
            TerminalLinkDetector.FindFileCandidates("open ./report.html now"));
        Assert.Equal(
            [new("/home/yubo/index.html", 0, 21, true, null)],
            TerminalLinkDetector.FindFileCandidates("/home/yubo/index.html"));
        Assert.Equal(
            [new("foo/bar.ts", 1, 11, false, 42)],
            TerminalLinkDetector.FindFileCandidates("(foo/bar.ts:42:5)."));
        Assert.Equal(
            [new("dir/file.ext", 0, 12, false, null), new("lib/x/", 13, 19, false, null)],
            TerminalLinkDetector.FindFileCandidates("dir/file.ext lib/x/"));
        Assert.Equal(
            [new("src/a.ts", 2, 10, false, null)],
            TerminalLinkDetector.FindFileCandidates("见：src/a.ts"));
    }

    [Fact]
    public void FindFileCandidatesFindsBareNamesWithKnownExtensions()
    {
        var text = "wrote report.html and README.md, see foo.cs:12. (index.html) 'notes.markdown'";
        var candidates = TerminalLinkDetector.FindFileCandidates(text);
        Assert.Equal(
            ["report.html", "README.md", "foo.cs", "index.html", "notes.markdown"],
            candidates.Select(candidate => candidate.Path));
        Assert.All(candidates, candidate => Assert.Equal(candidate.Path,
            text[candidate.Start..candidate.End]));
        Assert.Equal(12, candidates[2].Line);
        Assert.All(candidates, candidate => Assert.False(candidate.IsAbsolute));

        Assert.Empty(TerminalLinkDetector.FindFileCandidates("e.g. version 1.2.3 of v1.2 is out."));
        Assert.Empty(TerminalLinkDetector.FindFileCandidates("report.htmlx foo.cs.bak a.mdfoo"));
    }

    [Theory]
    [InlineData("cat ../secret")]
    [InlineData("cat ../secret.md")]
    [InlineData("src/../secret")]
    [InlineData("~/notes/a.md")]
    [InlineData("abc:src/a.ts")]
    [InlineData("word/")]
    [InlineData("just prose here")]
    [InlineData("see https://example.com/a/b.html")]
    public void FindFileCandidatesRejectsEscapesHomeAndUrlParts(string text) =>
        Assert.Empty(TerminalLinkDetector.FindFileCandidates(text, TerminalLinkDetector.FindHttpLinks(text)));

    [Fact]
    public void FindFileCandidatesSkipsExcludedSpans()
    {
        var text = "https://x.io/docs/a.md src/b.ts";
        var links = TerminalLinkDetector.FindHttpLinks(text);
        Assert.Equal("src/b.ts", Assert.Single(TerminalLinkDetector.FindFileCandidates(text, links)).Path);
        Assert.Empty(TerminalLinkDetector.FindFileCandidates("src/a.ts", [new("x", 0, 3)]));
        Assert.Single(TerminalLinkDetector.FindFileCandidates("src/a.ts", [new("x", 8, 12)]));
    }

    [Fact]
    public void FindFileCandidatesCapsEachLine()
    {
        var text = string.Join(' ', Enumerable.Range(0, 40).Select(index => $"d/f{index}.ts"));
        Assert.Equal(TerminalLinkDetector.MaxCandidatesPerLine, TerminalLinkDetector.FindFileCandidates(text).Count);
    }

    [Fact]
    public void FindLinkAtColumnMapsWideCharactersToCells()
    {
        // 中文 take two cells each, so the URL starts at cell 5.
        var text = "中文 https://a.io/x 好";
        var map = Columns(text);
        var link = TerminalLinkDetector.FindLinkAtColumn(text, 3, 5, map);
        Assert.NotNull(link);
        Assert.Equal(TerminalLinkKind.HttpUrl, link.Kind);
        Assert.Equal("https://a.io/x", link.Value);
        Assert.Null(link.Line);
        Assert.Equal([new TerminalLinkRegion(3, 5, 18)], link.Regions);
        Assert.NotNull(TerminalLinkDetector.FindLinkAtColumn(text, 3, 18, map));
        Assert.Null(TerminalLinkDetector.FindLinkAtColumn(text, 3, 4, map));
        Assert.Null(TerminalLinkDetector.FindLinkAtColumn(text, 3, 19, map));
        Assert.Null(TerminalLinkDetector.FindLinkAtColumn(text, 3, 21, map));
    }

    [Fact]
    public void FindLinkAtColumnFindsPathsAfterWideText()
    {
        var text = "错误：src/app.ts:3 好";
        var map = Columns(text);
        var link = TerminalLinkDetector.FindLinkAtColumn(text, 0, 10, map);
        Assert.NotNull(link);
        Assert.Equal(TerminalLinkKind.FilePath, link.Kind);
        Assert.Equal(("src/app.ts", 3), (link.Value, link.Line));
        Assert.Equal([new TerminalLinkRegion(0, 6, 15)], link.Regions);
        Assert.Null(TerminalLinkDetector.FindLinkAtColumn(text, 0, 5, map));
        Assert.Null(TerminalLinkDetector.FindLinkAtColumn(text, 0, 16, map));
    }

    [Fact]
    public void FindLinkAtColumnCoversBothCellsOfAWideFinalCharacter()
    {
        var text = "https://a.io/中";
        var link = TerminalLinkDetector.FindLinkAtColumn(text, 1, 14, Columns(text));
        Assert.Equal([new TerminalLinkRegion(1, 0, 14)], link?.Regions);
    }

    [Fact]
    public void FindLinkAtColumnPrefersUrlsOverTheirPathParts()
    {
        var text = "go https://x.io/a/b.html";
        var link = TerminalLinkDetector.FindLinkAtColumn(text, 0, 20, Columns(text));
        Assert.Equal(TerminalLinkKind.HttpUrl, link?.Kind);
        Assert.Equal("https://x.io/a/b.html", link?.Value);
    }

    [Fact]
    public void RawFileUrlsMatchTheServerRoute()
    {
        Assert.Equal(
            "http://127.0.0.1:8787/api/connections/remote-dev/file/raw/5/w%3A1/workspace/-/docs/a%20b%23c.html",
            WorkspaceUrlBuilder.BuildRawFileUrl("http://127.0.0.1:8787", "remote-dev", 5, "w:1", "docs/a b#c.html"));
        Assert.Equal(
            "http://127.0.0.1:8787/api/connections/remote-dev/file/raw/5/w1/workspace/-/docs/x.html",
            WorkspaceUrlBuilder.BuildRawFileUrl("http://127.0.0.1:8787/", "remote-dev", 5, "w1", "./docs//x.html"));
        Assert.Equal(
            "https://thyra.example/api/connections/local/file/raw/0/w1/filesystem/-/home/me/site/index.html?v=42",
            WorkspaceUrlBuilder.BuildRawFileUrl("https://thyra.example/saved/path?x=1", "local", 0, "w1",
                "/home/me/site/index.html", 42));
        Assert.Equal(
            "http://127.0.0.1:8787/api/connections/remote%2Fdev/file/raw/2/w1/filesystem/-/C%3A/Users/it's%20(1)!.html",
            WorkspaceUrlBuilder.BuildRawFileUrl("ws://127.0.0.1:8787", "remote/dev", 2, "w1", "C:/Users/it's (1)!.html"));
        Assert.Null(WorkspaceUrlBuilder.BuildRawFileUrl("http://127.0.0.1:8787", "", 5, "w1", "a.html"));
        Assert.Null(WorkspaceUrlBuilder.BuildRawFileUrl("http://127.0.0.1:8787", "local", -1, "w1", "a.html"));
        Assert.Null(WorkspaceUrlBuilder.BuildRawFileUrl("", "local", 1, "w1", "a.html"));
        Assert.Null(WorkspaceUrlBuilder.BuildRawFileUrl("http://127.0.0.1:8787", "local", 1, "w1", "a\uD800.html"));
    }

    [Fact]
    public void DownloadFileUrlsMatchTheServerRoute()
    {
        Assert.Equal(
            "http://127.0.0.1:8787/api/connections/alpha/file/download?connection_generation=3&workspace_id=shared-workspace&path=page.html&inline=1",
            WorkspaceUrlBuilder.BuildDownloadFileUrl("http://127.0.0.1:8787", "alpha", 3, "shared-workspace", "page.html"));
        Assert.Equal(
            "https://thyra.example/api/connections/local/file/download?connection_generation=7&workspace_id=w%3A1&path=%2Fhome%2Fme%2Fa+b.pdf&scope=filesystem",
            WorkspaceUrlBuilder.BuildDownloadFileUrl("https://thyra.example", "local", 7, "w:1", "/home/me/a b.pdf",
                inline: false));
        Assert.Equal(
            "http://127.0.0.1:8787/api/connections/local/file/download?connection_generation=1&workspace_id=w1&path=C%3A%5Cx%5Cy%281%29*.png&scope=filesystem&inline=1",
            WorkspaceUrlBuilder.BuildDownloadFileUrl("http://127.0.0.1:8787", "local", 1, "w1", "C:\\x\\y(1)*.png"));
        Assert.Null(WorkspaceUrlBuilder.BuildDownloadFileUrl("http://127.0.0.1:8787", "", 1, "w1", "a.pdf"));
    }

    [Theory]
    [InlineData("a/report.HTML", true, false, false, false)]
    [InlineData("x.htm", true, false, false, false)]
    [InlineData("x.xhtml", true, false, false, false)]
    [InlineData("C:\\pics\\photo.JPEG", false, true, false, false)]
    [InlineData("icon.svg", false, true, false, false)]
    [InlineData("anim.apng", false, true, false, false)]
    [InlineData("paper.pdf", false, false, true, false)]
    [InlineData("README.md", false, false, false, true)]
    [InlineData("notes.markdown", false, false, false, true)]
    [InlineData("a.mkd", false, false, false, true)]
    [InlineData("dir.md/file", false, false, false, false)]
    [InlineData("png", false, false, false, false)]
    [InlineData("main.cs", false, false, false, false)]
    public void PreviewKindsFollowTheirExtension(string path, bool html, bool image, bool pdf, bool markdown) =>
        Assert.Equal((html, image, pdf, markdown), (WorkspaceUrlBuilder.IsHtmlPath(path),
            WorkspaceUrlBuilder.IsImagePath(path), WorkspaceUrlBuilder.IsPdfPath(path),
            WorkspaceUrlBuilder.IsMarkdownPath(path)));

    [Fact]
    public void ReadsResolvedLinksAndFilesLeniently()
    {
        using var link = JsonDocument.Parse("""
            {"uri":"https://osc8.example/","url":null,"regions":[{"row":1,"start_col":2,"end_col":5},
             {"row":-1,"start_col":0,"end_col":1},{"row":0,"start_col":4,"end_col":3},"bad"]}
            """);
        var resolved = ProtocolJson.ReadResolvedTerminalLink(link.RootElement);
        Assert.Equal("https://osc8.example/", resolved.Uri);
        Assert.Null(resolved.Url);
        Assert.Equal([new Wire.TerminalLinkResolveResultRegionsItem { Row = 1, StartCol = 2, EndCol = 5 }], resolved.Regions);

        using var files = JsonDocument.Parse("""
            {"files":[{"candidate":"a","path":"src/a"},{"candidate":"b"},{"path":"c"},7]}
            """);
        Assert.Equal([new Wire.ResolvedWorkspaceFile { Candidate = "a", Path = "src/a" }],
            ProtocolJson.ReadResolvedWorkspaceFiles(files.RootElement));
        using var empty = JsonDocument.Parse("""{"workspace_id":"w1","files":[]}""");
        Assert.Empty(ProtocolJson.ReadResolvedWorkspaceFiles(empty.RootElement));
    }

    private const string Hello = """
        {"hello":true,"principal":{"kind":"local","role":"admin","user":null},"bridge_protocol_version":2,
         "default_connection_id":"local","participant_id":"participant",
         "capabilities":{"connection_runtime_generation":true,"terminal_frame_ack_notify":true}}
        """;

    [Fact]
    public async Task ResolvesLinksAndFilesOverTheBridgeAndCarriesLinkFrames()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var origin = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}";
        await using var client = new ThyraWsClient();
        var frames = Channel.CreateUnbounded<TerminalFrameData>();
        client.TerminalFrameReceived += frame => frames.Writer.TryWrite(frame);

        var connecting = client.ConnectAsync(origin, null, ct);
        using var peer = await listener.AcceptTcpClientAsync(ct);
        using var server = await UpgradeAsync(peer, ct);
        await SendAsync(server, Hello, ct);
        await connecting;

        var link = client.ResolveTerminalLinkAsync("local", 7, "terminal", "lf:9", 1, 4, ct);
        var linkRequest = await ReadAsync(server, ct);
        AssertScope(linkRequest, "terminal.link.resolve");
        var linkParams = linkRequest.GetProperty("params");
        Assert.Equal("terminal", linkParams.GetProperty("terminal_id").GetString());
        Assert.Equal("lf:9", linkParams.GetProperty("frame").GetString());
        Assert.Equal(1, linkParams.GetProperty("row").GetInt32());
        Assert.Equal(4, linkParams.GetProperty("col").GetInt32());
        await ReplyAsync(server, linkRequest, """
            {"url":"https://example.com/","regions":[{"row":1,"start_col":2,"end_col":20}]}
            """, ct);
        var resolved = await link;
        Assert.NotNull(resolved);
        Assert.Null(resolved.Uri);
        Assert.Equal("https://example.com/", resolved.Url);
        Assert.Equal([new Wire.TerminalLinkResolveResultRegionsItem { Row = 1, StartCol = 2, EndCol = 20 }], resolved.Regions);

        var stale = client.ResolveTerminalLinkAsync("local", 7, "terminal", "lf:8", 0, 0, ct);
        var staleRequest = await ReadAsync(server, ct);
        await SendAsync(server, $$"""
            {"id":"{{staleRequest.GetProperty("id").GetString()}}","error":{"message":"Terminal link frame changed"},
             "connection_id":"local","connection_generation":7}
            """, ct);
        Assert.Null(await stale);
        Assert.Null(await client.ResolveTerminalLinkAsync("local", 7, "terminal", "", 0, 0, ct));

        var files = client.ResolveWorkspaceFilesAsync("local", 7, "w1",
            ["src/a.ts", "src/a.ts", "  ", "missing.md"], ct);
        var filesRequest = await ReadAsync(server, ct);
        AssertScope(filesRequest, "file.resolve");
        var filesParams = filesRequest.GetProperty("params");
        Assert.Equal("w1", filesParams.GetProperty("workspace_id").GetString());
        Assert.Equal(["src/a.ts", "missing.md"],
            filesParams.GetProperty("paths").EnumerateArray().Select(item => item.GetString()));
        await ReplyAsync(server, filesRequest, """
            {"workspace_id":"w1","checkout_path":"/repo","files":[{"candidate":"src/a.ts","path":"src/a.ts"},
             {"candidate":"unrequested","path":"x"},{"candidate":"missing.md"}]}
            """, ct);
        Assert.Equal(new Dictionary<string, string> { ["src/a.ts"] = "src/a.ts" }, await files);
        Assert.Empty(await client.ResolveWorkspaceFilesAsync("local", 7, "w1", [], ct));

        var bytes = Convert.ToBase64String("hi"u8.ToArray());
        await SendAsync(server, $$$"""
            {"connection_id":"local","connection_generation":7,"terminal":{"terminal_id":"terminal",
             "width":80,"height":24,"full":true,"link_frame":"lf:10","bytes":"{{{bytes}}}"}}
            """, ct);
        var frame = await frames.Reader.ReadAsync(ct);
        Assert.Equal(("terminal", "lf:10"), (frame.TerminalId, frame.LinkFrame));
        Assert.Equal("hi"u8.ToArray(), frame.AnsiBytes);

        await SendAsync(server, $$$"""
            {"connection_id":"local","connection_generation":7,"terminal":{"terminal_id":"terminal",
             "width":80,"height":24,"full":true,"bytes":"{{{bytes}}}"}}
            """, ct);
        Assert.Null((await frames.Reader.ReadAsync(ct)).LinkFrame);
    }

    /// <summary>Each UTF-16 index's first cell, plus the cell after the text; CJK takes two cells.</summary>
    private static int[] Columns(string text)
    {
        var map = new int[text.Length + 1];
        var col = 0;
        for (var index = 0; index < text.Length; index++)
        {
            map[index] = col;
            col += text[index] >= '\u2E80' ? 2 : 1;
        }
        map[^1] = col;
        return map;
    }

    private static async Task<WebSocket> UpgradeAsync(TcpClient peer, CancellationToken cancellationToken)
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

        const string magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
        var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(headers["Sec-WebSocket-Key"] + magic)));
        await stream.WriteAsync(Encoding.ASCII.GetBytes(
            $"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"),
            cancellationToken);
        return WebSocket.CreateFromStream(stream, isServer: true, subProtocol: null,
            keepAliveInterval: Timeout.InfiniteTimeSpan);
    }

    private static async Task<JsonElement> ReadAsync(WebSocket socket, CancellationToken cancellationToken)
    {
        while (true)
        {
            using var message = new MemoryStream();
            var buffer = new byte[1024];
            ValueWebSocketReceiveResult chunk;
            do
            {
                chunk = await socket.ReceiveAsync(buffer.AsMemory(), cancellationToken);
                message.Write(buffer, 0, chunk.Count);
            } while (!chunk.EndOfMessage);

            using var document = JsonDocument.Parse(message.ToArray());
            var request = document.RootElement.Clone();
            if (request.TryGetProperty("method", out var method) && method.GetString() == "bridge.ping")
            {
                await SendAsync(socket, $"{{\"id\":\"{request.GetProperty("id").GetString()}\",\"result\":{{\"ok\":true}}}}",
                    cancellationToken);
                continue;
            }
            return request;
        }
    }

    private static Task ReplyAsync(WebSocket socket, JsonElement request, string result, CancellationToken cancellationToken) =>
        SendAsync(socket,
            $"{{\"id\":\"{request.GetProperty("id").GetString()}\",\"result\":{result},\"connection_id\":\"local\",\"connection_generation\":7}}",
            cancellationToken);

    private static Task SendAsync(WebSocket socket, string json, CancellationToken cancellationToken) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(json), WebSocketMessageType.Text, true, cancellationToken);

    private static void AssertScope(JsonElement request, string method)
    {
        Assert.Equal(method, request.GetProperty("method").GetString());
        Assert.Equal("local", request.GetProperty("connection_id").GetString());
        Assert.Equal(7, request.GetProperty("connection_generation").GetInt32());
    }
}
