using Wire = Thyra.Core.Protocol.Generated;
using System.Text.Json;
using Thyra.Core.Protocol;

namespace Thyra.Tests;

public sealed class ProtocolModelsTests
{
    [Fact]
    public void ReadsPrincipalFromHello()
    {
        using var hello = JsonDocument.Parse("""
            {"hello":true,"principal":{"kind":"user","role":"admin","user":{"id":"uid","name":"yubo-cao",
              "display_name":"Yubo Cao","role":"admin"}},"bridge_protocol_version":2,"default_connection_id":"local",
              "participant_id":"p","capabilities":{"connection_id":true,"terminal_input_pipeline":true,
              "terminal_frame_ack_notify":true,"agent_sessions":true}}
            """);

        Assert.Equal(new BridgePrincipalInfo("user", "admin", "Yubo Cao", "yubo-cao"),
            ProtocolJson.ReadPrincipal(hello.RootElement));
    }

    [Fact]
    public void ReadsLocalPrincipalWithoutUser()
    {
        using var hello = JsonDocument.Parse("""{"hello":true,"principal":{"kind":"local","role":"admin","user":null}}""");

        Assert.Equal(new BridgePrincipalInfo("local", "admin", "", ""), ProtocolJson.ReadPrincipal(hello.RootElement));
    }

    [Fact]
    public void ReadsConnectionStateAndNestedError()
    {
        var result = Result("""
            {"id":"1","result":{"default_connection_id":"local","connections":[
              {"id":"local","label":"Local","type":"local","state":"ready","generation":1,"is_default":true},
              {"id":"remote","label":"Remote","type":"ssh","state":"error","generation":3,"is_default":false,
               "ssh_destination":"user@remote","error":{"message":"Offline"}}
            ]}}
            """);

        Assert.Equal(new HerdrConnectionInfo("local", "Local", "local", "ready", 1, true, null, null),
            ProtocolJson.ReadConnections(result)[0]);
        Assert.Equal(new HerdrConnectionInfo("remote", "Remote", "ssh", "error", 3, false, "user@remote", "Offline"),
            ProtocolJson.ReadConnections(result)[1]);
    }

    [Fact]
    public void ReadsWorkspaceBranchAndTab()
    {
        var workspace = Result("""
            {"id":"2","connection_id":"local","connection_generation":1,"result":{"workspaces":[
              {"workspace_id":"w1","number":1,"label":"Thyra","focused":true,"pane_count":2,"tab_count":1,
               "active_tab_id":"tab1","agent_status":"idle","cwd":"/repo","worktree":{"git_status":{"branch":"main"}}}
            ]}}
            """);
        var tab = Result("""
            {"id":"3","connection_id":"local","connection_generation":1,"result":{"tabs":[
              {"tab_id":"tab1","workspace_id":"w1","number":1,"label":"Shell","focused":true,
               "pane_count":2,"agent_status":"idle"}
            ]}}
            """);

        Assert.Equal(new WorkspaceInfo("w1", 1, "Thyra", true, 2, 1, "tab1", "idle", "/repo", "main"),
            Assert.Single(ProtocolJson.ReadWorkspaces(workspace)));
        Assert.Equal(new Wire.Tab
        {
            TabId = "tab1", WorkspaceId = "w1", Number = 1, Label = "Shell",
            Focused = true, PaneCount = 2, AgentStatus = "idle"
        },
            Assert.Single(ProtocolJson.ReadTabs(tab)));
    }

    [Fact]
    public void ReadsPaneIdentityAndTerminalTitle()
    {
        var result = Result("""
            {"id":"4","connection_id":"local","connection_generation":1,"result":{"panes":[
              {"pane_id":"p1","terminal_id":"t1","workspace_id":"w1","tab_id":"tab1","focused":true,
               "cwd":"/repo","foreground_cwd":"/repo/server","agent":"codex","display_agent":"Codex",
               "agent_status":"working","label":"Bridge","terminal_title_stripped":"shell"}
            ]}}
            """);

        Assert.Equal(new PaneInfo("p1", "t1", "w1", "tab1", true, "/repo", "/repo/server", "codex", "Codex",
            "working", "Bridge", "shell"), Assert.Single(ProtocolJson.ReadPanes(result)));
    }

    [Fact]
    public void ReadsTerminalFrameAndReplacement()
    {
        using var frame = JsonDocument.Parse("""
            {"connection_id":"local","connection_generation":1,"terminal":{"terminal_id":"t1",
              "width":100,"height":30,"full":true,"follow":true,"mouse_reporting":true,"bytes":"YWJj"}}
            """);
        using var closed = JsonDocument.Parse("""
            {"connection_id":"local","terminal_closed":{"terminal_id":"t1","reason":"terminal_replaced",
              "pane_id":"p1","replacement_terminal_id":"t2"}}
            """);
        var terminal = frame.RootElement.GetProperty("terminal");
        var (bytes, _) = new TerminalFrameAssembler().Assemble(terminal);
        var actual = ProtocolJson.ReadFrame("local", "t1", terminal, bytes!);

        Assert.Equal(new TerminalFrameData("local", "t1", 100, 30, true, true, true, actual.AnsiBytes, null), actual);
        Assert.Equal(new byte[] { 97, 98, 99 }, actual.AnsiBytes);
        Assert.Equal(new TerminalClosedInfo("local", "t1", "terminal_replaced", "p1", "t2"),
            ProtocolJson.ReadTerminalClosed("local", closed.RootElement.GetProperty("terminal_closed")));
    }

    private static JsonElement Result(string json)
    {
        using var envelope = JsonDocument.Parse(json);
        return envelope.RootElement.GetProperty("result").Clone();
    }
}
