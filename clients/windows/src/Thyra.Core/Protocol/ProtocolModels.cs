using System.Text.Json;

namespace Thyra.Core.Protocol;

public enum BridgeConnectionState { Disconnected, Connecting, Connected, Reconnecting, Error }

public sealed record BridgePrincipalInfo(string Kind, string Role, string DisplayName, string UserName);

public sealed record HerdrConnectionInfo(
    string Id, string Label, string Type, string State, int Generation, bool IsDefault,
    string? SshDestination, string? ErrorMessage);

public sealed record WorkspaceInfo(
    string WorkspaceId, int Number, string Label, bool Focused, int PaneCount, int TabCount,
    string? ActiveTabId, string AgentStatus, string? Cwd, string? GitBranch);

public sealed record TabInfo(
    string TabId, string WorkspaceId, int Number, string Label, bool Focused, int PaneCount, string AgentStatus);

public sealed record PaneInfo(
    string PaneId, string TerminalId, string WorkspaceId, string TabId, bool Focused, string? Cwd,
    string? ForegroundCwd, string? Agent, string? DisplayAgent, string AgentStatus, string? Label,
    string? TerminalTitleStripped);

public sealed record TerminalFrameData(
    string ConnectionId, string TerminalId, int Width, int Height, bool Full, bool? MouseReporting,
    bool Follow, byte[] AnsiBytes, long? FrameSeq, int? ConnectionGeneration = null);

public sealed record TerminalClosedInfo(
    string ConnectionId, string TerminalId, string? Reason, string? PaneId, string? ReplacementTerminalId);

public sealed record TerminalClipboardInfo(string ConnectionId, string TerminalId, string Text);

public sealed class BridgeRpcException(string method, string message) : Exception(message)
{
    public string Method { get; } = method;
}

internal static class ProtocolJson
{
    internal static JsonElement Field(this JsonElement item, string name) =>
        item.ValueKind == JsonValueKind.Object && item.TryGetProperty(name, out var value) ? value : default;

    internal static string? Text(this JsonElement item, string name)
    {
        var value = item.Field(name);
        return value.ValueKind == JsonValueKind.String ? value.GetString() : null;
    }

    internal static int? Number(this JsonElement item, string name)
    {
        var value = item.Field(name);
        return value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) ? number : null;
    }

    internal static long? FrameSequence(this JsonElement item, string name)
    {
        var value = item.Field(name);
        return value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var number)
            && number is > 0 and <= 9_007_199_254_740_991 ? number : null;
    }

    internal static bool? OptionalFlag(this JsonElement item, string name) => item.Field(name).ValueKind switch
    {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null,
    };

    internal static bool Flag(this JsonElement item, string name) => item.Field(name).ValueKind == JsonValueKind.True;

    internal static string RequiredText(this JsonElement item, string name) =>
        item.Text(name) ?? throw new JsonException($"Missing string field '{name}'.");

    internal static int RequiredNumber(this JsonElement item, string name) =>
        item.Number(name) ?? throw new JsonException($"Missing integer field '{name}'.");

    internal static BridgePrincipalInfo ReadPrincipal(JsonElement hello)
    {
        var principal = hello.Field("principal");
        var kind = principal.RequiredText("kind");
        var user = principal.Field("user");
        var userName = user.Text("name") ?? "";
        return new(kind, principal.RequiredText("role"), user.Text("display_name") ?? userName, userName);
    }

    internal static HerdrConnectionInfo[] ReadConnections(JsonElement result) =>
        ReadList(result, "connections", item => new HerdrConnectionInfo(
            item.RequiredText("id"), item.RequiredText("label"), item.RequiredText("type"), item.RequiredText("state"),
            item.RequiredNumber("generation"), item.Flag("is_default"), item.Text("ssh_destination"),
            item.Field("error").Text("message")));

    internal static WorkspaceInfo[] ReadWorkspaces(JsonElement result) =>
        ReadList(result, "workspaces", item => new WorkspaceInfo(
            item.RequiredText("workspace_id"), item.RequiredNumber("number"), item.RequiredText("label"),
            item.Flag("focused"), item.RequiredNumber("pane_count"), item.RequiredNumber("tab_count"),
            item.Text("active_tab_id"), item.RequiredText("agent_status"), item.Text("cwd"),
            item.Field("worktree").Field("git_status").Text("branch")));

    internal static TabInfo[] ReadTabs(JsonElement result) =>
        ReadList(result, "tabs", item => new TabInfo(
            item.RequiredText("tab_id"), item.RequiredText("workspace_id"), item.RequiredNumber("number"),
            item.RequiredText("label"), item.Flag("focused"), item.RequiredNumber("pane_count"),
            item.RequiredText("agent_status")));

    internal static PaneInfo[] ReadPanes(JsonElement result) =>
        ReadList(result, "panes", item => new PaneInfo(
            item.RequiredText("pane_id"), item.RequiredText("terminal_id"), item.RequiredText("workspace_id"),
            item.RequiredText("tab_id"), item.Flag("focused"), item.Text("cwd"), item.Text("foreground_cwd"),
            item.Text("agent"), item.Text("display_agent"), item.RequiredText("agent_status"),
            item.Text("label"), item.Text("terminal_title_stripped")));

    internal static TerminalFrameData ReadFrame(
        string connectionId, string terminalId, JsonElement item, byte[] ansiBytes) =>
        new(connectionId, terminalId, item.RequiredNumber("width"), item.RequiredNumber("height"), item.Flag("full"),
            item.OptionalFlag("mouse_reporting"), item.Flag("follow"), ansiBytes, item.FrameSequence("frame_seq"));

    internal static TerminalClosedInfo ReadTerminalClosed(string connectionId, JsonElement item) =>
        new(connectionId, item.RequiredText("terminal_id"), item.Text("reason"), item.Text("pane_id"),
            item.Text("replacement_terminal_id"));

    private static T[] ReadList<T>(JsonElement result, string field, Func<JsonElement, T> parse)
    {
        var items = result.Field(field);
        if (items.ValueKind != JsonValueKind.Array)
            throw new JsonException($"Missing array field '{field}'.");

        return items.EnumerateArray().Select(parse).ToArray();
    }
}
