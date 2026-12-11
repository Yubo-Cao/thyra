using System.Buffers.Binary;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Thyra.Core.Services;
using Thyra.Core.Terminal;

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

public sealed record LayoutRect(double X, double Y, double Width, double Height);

public sealed record LayoutPaneInfo(string PaneId, bool Focused, LayoutRect Rect);

public sealed record LayoutSplitInfo(string Id, string Direction, double Ratio, LayoutRect Rect);

/// <summary>A tab's pane geometry from <c>pane.layout</c>, in Herdr terminal-cell coordinates.</summary>
public sealed record PaneLayoutInfo(
    string WorkspaceId, string TabId, bool Zoomed, LayoutRect Area, string FocusedPaneId,
    IReadOnlyList<LayoutPaneInfo> Panes, IReadOnlyList<LayoutSplitInfo> Splits);

public sealed record TerminalHistoryMeta(int Revision, int Top, int Total, int Cols, int Rows);

public sealed record TerminalHistoryData(string Text, bool Truncated);

public enum NetworkQualityTier { Excellent, Good, Weak }

public sealed record NetworkQualitySnapshot(
    NetworkQualityTier Tier, int? RttMs, int? JitterMs, bool CompressionEnabled, int RecommendedMinFrameIntervalMs);

/// <param name="LinkFrame">Token naming this frame for <c>terminal.link.resolve</c>; null when links cannot be resolved.</param>
public sealed record TerminalFrameData(
    string ConnectionId, string TerminalId, int Width, int Height, bool Full, bool? MouseReporting,
    bool Follow, byte[] AnsiBytes, long? FrameSeq, int? ConnectionGeneration = null,
    TerminalHistoryMeta? History = null, string? LinkFrame = null);

/// <summary>A <c>terminal.link.resolve</c> answer for one cell of a displayed frame.</summary>
/// <param name="Uri">The untrusted OSC 8 target of the cell, never its visible label.</param>
/// <param name="Url">A plain URL Herdr found in the text under the cell.</param>
public sealed record ResolvedTerminalLinkInfo(string? Uri, string? Url, IReadOnlyList<TerminalLinkRegion> Regions);

/// <param name="Candidate">The path as the terminal showed it.</param>
/// <param name="Path">The existing file: checkout-relative, or absolute for a host path.</param>
public sealed record ResolvedWorkspaceFileInfo(string Candidate, string Path);

/// <summary>Port of <c>web/src/workspaceFileUrl.ts</c>: HTTP URLs that read a workspace file through its connection.</summary>
public static class WorkspaceUrlBuilder
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, throwOnInvalidBytes: true);

    /// <summary>
    /// <c>/api/connections/{id}/file/raw/{generation}/{workspace}/{scope}/-/{path…}</c>, one URL segment per path
    /// part so relative links in a raw HTML preview resolve to its siblings. Null for an invalid server or scope.
    /// </summary>
    public static string? BuildRawFileUrl(
        string serverUrl, string connectionId, int generation, string workspaceId, string path, long? version = null)
    {
        if (ServerOrigin(serverUrl) is not { } origin || string.IsNullOrEmpty(connectionId) || generation < 0
            || EncodeUriComponent(connectionId) is not { } connection
            || EncodeUriComponent(workspaceId) is not { } workspace)
            return null;
        var scope = path.StartsWith('/') || (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':'
            && path[2] == '/') ? "filesystem" : "workspace";
        var parts = new List<string>();
        foreach (var part in path.Split('/'))
        {
            if (part is "" or ".")
                continue;
            if (EncodeUriComponent(part) is not { } encoded)
                return null;
            parts.Add(encoded);
        }
        var url = new StringBuilder(origin)
            .Append("/api/connections/").Append(connection)
            .Append("/file/raw/").Append(generation.ToString(CultureInfo.InvariantCulture))
            .Append('/').Append(workspace).Append('/').Append(scope).Append("/-/")
            .AppendJoin('/', parts);
        if (version is long revision)
            url.Append("?v=").Append(revision.ToString(CultureInfo.InvariantCulture));
        return url.ToString();
    }

    /// <summary><c>/api/connections/{id}/file/download?…</c>; <paramref name="inline"/> asks to display, not save.</summary>
    public static string? BuildDownloadFileUrl(
        string serverUrl, string connectionId, int generation, string workspaceId, string path, bool inline = true)
    {
        if (ServerOrigin(serverUrl) is not { } origin || string.IsNullOrEmpty(connectionId) || generation < 0
            || EncodeUriComponent(connectionId) is not { } connection)
            return null;
        var url = new StringBuilder(origin)
            .Append("/api/connections/").Append(connection)
            .Append("/file/download?connection_generation=").Append(generation.ToString(CultureInfo.InvariantCulture))
            .Append("&workspace_id=").Append(FormEncode(workspaceId))
            .Append("&path=").Append(FormEncode(path));
        if (path.StartsWith('/') || (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':'
            && path[2] is '/' or '\\'))
            url.Append("&scope=filesystem");
        if (inline)
            url.Append("&inline=1");
        return url.ToString();
    }

    public static bool IsHtmlPath(string path) => Extension(path) is "html" or "htm" or "xhtml";

    public static bool IsImagePath(string path) => Extension(path) is "png" or "jpg" or "jpeg" or "jpe" or "jfif"
        or "gif" or "webp" or "svg" or "bmp" or "ico" or "avif" or "apng";

    public static bool IsPdfPath(string path) => Extension(path) is "pdf";

    public static bool IsMarkdownPath(string path) => Extension(path) is "md" or "markdown" or "mdown" or "mkd";

    private static string? Extension(string path)
    {
        var dot = path.LastIndexOf('.');
        return dot < 0 || dot < path.LastIndexOfAny(['/', '\\']) ? null : path[(dot + 1)..].ToLowerInvariant();
    }

    private static string? ServerOrigin(string serverUrl)
    {
        if (Uri.TryCreate(serverUrl, UriKind.Absolute, out var uri) && uri.Scheme is "ws" or "wss")
            serverUrl = new UriBuilder(uri) { Scheme = uri.Scheme == "wss" ? "https" : "http" }.Uri.AbsoluteUri;
        return UrlRouting.TryNormalizeServerUrl(serverUrl, out var normalized, out _)
            ? new Uri(normalized).GetLeftPart(UriPartial.Authority)
            : null;
    }

    /// <summary><c>encodeURIComponent</c>; null for a lone surrogate, which it cannot encode.</summary>
    private static string? EncodeUriComponent(string value)
    {
        byte[] bytes;
        try
        {
            bytes = StrictUtf8.GetBytes(value);
        }
        catch (EncoderFallbackException)
        {
            return null;
        }
        var encoded = new StringBuilder(bytes.Length);
        foreach (var item in bytes)
        {
            if (char.IsAsciiLetterOrDigit((char)item) || item is (byte)'-' or (byte)'_' or (byte)'.' or (byte)'!'
                or (byte)'~' or (byte)'*' or (byte)'\'' or (byte)'(' or (byte)')')
                encoded.Append((char)item);
            else
                encoded.Append('%').Append(item.ToString("X2", CultureInfo.InvariantCulture));
        }
        return encoded.ToString();
    }

    /// <summary><c>URLSearchParams</c> serialization (<c>application/x-www-form-urlencoded</c>).</summary>
    private static string FormEncode(string value)
    {
        var encoded = new StringBuilder(value.Length);
        foreach (var item in Encoding.UTF8.GetBytes(value))
        {
            if (char.IsAsciiLetterOrDigit((char)item) || item is (byte)'*' or (byte)'-' or (byte)'.' or (byte)'_')
                encoded.Append((char)item);
            else if (item == (byte)' ')
                encoded.Append('+');
            else
                encoded.Append('%').Append(item.ToString("X2", CultureInfo.InvariantCulture));
        }
        return encoded.ToString();
    }
}

public sealed record TerminalClosedInfo(
    string ConnectionId, string TerminalId, string? Reason, string? PaneId, string? ReplacementTerminalId);

public sealed record TerminalClipboardInfo(string ConnectionId, string TerminalId, string Text);

public sealed class BridgeRpcException(string method, string message) : Exception(message)
{
    public string Method { get; } = method;
}

/// <summary>This client's person and device as the bridge recognized them (<c>bridge.identity</c>).</summary>
public sealed record BridgeIdentityInfo(
    string PersonId, string DeviceId, string? DisplayName, string? DeviceName, string Color);

public sealed record CollaborationParticipantInfo(
    string ParticipantId, string DisplayName, string Color, string Role, string Activity, string Surface,
    string? WorkspaceId, string? TabId, string? PaneId, string? PersonId, string? DeviceId, bool Typing = false);

/// <summary>A pane's single-writer control lease. Deadlines are on the server's clock.</summary>
public sealed record CollaborationPaneClaimInfo(
    string PaneId, string ParticipantId, long AcquiredAtUnixMs, long UpdatedAtUnixMs, long ExpiresAtUnixMs,
    long ProtectedUntilUnixMs);

/// <summary>The device whose viewport sizes a pane; others type and preview without resizing it.</summary>
public sealed record CollaborationDisplayOwnerInfo(string PaneId, string ParticipantId, bool Pinned, long SinceUnixMs);

public sealed record CollaborationDeviceInfo(string Name, string? Os);

/// <param name="ClockOffsetMs">The server's clock minus this machine's, measured on receipt.</param>
public sealed record CollaborationSnapshotInfo(
    IReadOnlyList<CollaborationParticipantInfo> Participants,
    IReadOnlyList<CollaborationPaneClaimInfo> PaneClaims,
    IReadOnlyList<CollaborationDisplayOwnerInfo> DisplayOwners,
    IReadOnlyDictionary<string, CollaborationDeviceInfo> Devices,
    long LeaseTtlMs,
    long ClockOffsetMs);

/// <summary>A <c>collaboration.claim</c> outcome plus the snapshot and display owners fetched after it.</summary>
public sealed record PaneClaimResult(
    bool Granted, CollaborationSnapshotInfo? Snapshot, IReadOnlyList<CollaborationDisplayOwnerInfo>? DisplayOwners);

/// <param name="ViewOnly">No input or resizing: chosen here, a viewer, or another person controls the pane.</param>
/// <param name="ReadOnly">The caller is a viewer of this workspace and cannot take control.</param>
/// <param name="ProtectedUntilLocalMs">On this machine's clock; 0 when taking control is not held off.</param>
/// <param name="HasForeignDisplay">Another device displays (sizes) the pane.</param>
/// <param name="DisplayMine">This client, or a pinned page of this device, displays the pane.</param>
/// <param name="DisplayName">"Person (device)" of the display owner, or null when it has no live page.</param>
/// <param name="InputOnly">This client holds the claim (types) while another device displays the pane.</param>
public sealed record PaneControlAccess(
    bool ViewOnly, bool ReadOnly, bool OwnsLayout, bool CanResize, string? OwnerName, long ProtectedUntilLocalMs,
    bool HasForeignDisplay, bool DisplayMine, bool DisplayPinned, bool DisplayActive, string? DisplayName,
    bool InputOnly)
{
    public bool HasDisplay => HasForeignDisplay || DisplayMine;

    /// <summary>The pane header token: "Viewing", "Typing", "In control", or null.</summary>
    public string? StatusLabel => ViewOnly ? "Viewing" : InputOnly ? "Typing" : OwnsLayout ? "In control" : null;

    public bool IsProtected(long nowUnixMs) => ProtectedUntilLocalMs > nowUnixMs;
}

/// <summary>Port of <c>web/src/paneControl.ts</c>: who types into and who sizes a pane.</summary>
public static class PaneControlEvaluator
{
    public const string AnotherCollaborator = "Another collaborator";

    /// <param name="nowUnixMs">This machine's clock; the snapshot carries the server's offset.</param>
    /// <param name="readOnly">The workspace grants this client no <c>edit</c>.</param>
    /// <param name="overridesProtection">The workspace grants <c>manage</c>: take control during protection.</param>
    public static PaneControlAccess Evaluate(
        CollaborationSnapshotInfo? snapshot, string? paneId, string participantId, bool localViewOnly,
        string? selfPersonId, long nowUnixMs, bool readOnly = false, bool overridesProtection = false)
    {
        var offset = snapshot?.ClockOffsetMs ?? 0;
        // Deadlines are on the server's clock.
        var serverNow = nowUnixMs + offset;
        var claim = snapshot?.PaneClaims.FirstOrDefault(item =>
            item.PaneId == paneId && item.ExpiresAtUnixMs > serverNow);
        var ownsLayout = claim is not null && claim.ParticipantId == participantId;
        var display = DisplayOwnerState(snapshot, paneId, participantId);
        var owner = claim is null ? null : FindParticipant(snapshot, claim.ParticipantId);
        // One writer per pane: the claim holder, or this person's other windows.
        var samePerson = !string.IsNullOrEmpty(selfPersonId) && owner?.PersonId == selfPersonId;
        var heldByOther = claim is not null && !ownsLayout && !samePerson;
        var blocked = localViewOnly || readOnly || heldByOther;
        return new PaneControlAccess(
            ViewOnly: blocked,
            ReadOnly: readOnly,
            OwnsLayout: ownsLayout,
            // A display owner alone sizes the pane; otherwise the claim holder does.
            CanResize: !blocked && (display is { } shown ? shown.Mine : claim is null || ownsLayout),
            OwnerName: claim is null ? null : ParticipantLabel(snapshot, claim.ParticipantId) ?? AnotherCollaborator,
            // Protection guards against other people, not this person's windows.
            ProtectedUntilLocalMs: claim is not null && !ownsLayout && !samePerson && !overridesProtection
                ? Math.Max(0, claim.ProtectedUntilUnixMs - offset)
                : 0,
            HasForeignDisplay: display is { Mine: false },
            DisplayMine: display is { Mine: true },
            DisplayPinned: display?.Pinned == true,
            DisplayActive: display?.Active == true,
            DisplayName: display?.Name,
            InputOnly: !blocked && ownsLayout && display is { Mine: false });
    }

    /// <summary>
    /// How input typed here takes control from this person's other window that holds the pane:
    /// "type" keeps another device's display, "resize" sizes it here. Null when this client already
    /// controls the pane, nobody does, or it may not type at all.
    /// </summary>
    public static string? InputTakeoverMode(PaneControlAccess access)
    {
        if (access.ViewOnly || access.ReadOnly || access.OwnsLayout || access.OwnerName is null)
            return null;
        return access.HasForeignDisplay ? "type" : "resize";
    }

    private readonly record struct DisplayState(bool Mine, bool Pinned, string? Name, bool Active);

    private static DisplayState? DisplayOwnerState(
        CollaborationSnapshotInfo? snapshot, string? paneId, string participantId)
    {
        var owner = snapshot?.DisplayOwners.FirstOrDefault(item => item.PaneId == paneId);
        if (owner is null)
            return null;
        var ownerParticipant = FindParticipant(snapshot, owner.ParticipantId);
        var self = FindParticipant(snapshot, participantId);
        var mine = owner.ParticipantId == participantId
            || (owner.Pinned && !string.IsNullOrEmpty(self?.DeviceId) && self.DeviceId == ownerParticipant?.DeviceId);
        return new DisplayState(mine, owner.Pinned, ParticipantLabel(snapshot, owner.ParticipantId),
            ownerParticipant?.Activity == "active");
    }

    private static CollaborationParticipantInfo? FindParticipant(CollaborationSnapshotInfo? snapshot, string id) =>
        snapshot?.Participants.FirstOrDefault(item => item.ParticipantId == id);

    private static string? ParticipantLabel(CollaborationSnapshotInfo? snapshot, string participantId)
    {
        var participant = FindParticipant(snapshot, participantId);
        if (participant is null)
            return null;
        // Name the device too: the owner may be this person on another device.
        var device = participant.DeviceId is { Length: > 0 } deviceId
            && snapshot!.Devices.TryGetValue(deviceId, out var info) ? info.Name : null;
        return string.IsNullOrEmpty(device) ? participant.DisplayName : $"{participant.DisplayName} ({device})";
    }
}

public sealed record VoiceStatusInfo(bool Available, string? Provider, bool CleanupAvailable, string? CleanupModel);

public sealed record VoiceCleanupResult(string Text, string? Model);

/// <summary>The only audio <c>/api/voice/transcribe</c> accepts: canonical 44-byte PCM16 mono WAV.</summary>
public static class VoiceWav
{
    public const int SampleRate = 16_000;
    public const int HeaderBytes = 44;
    public const int MaxSeconds = 300;
    public const int MaxBytes = HeaderBytes + MaxSeconds * SampleRate * 2;

    public static byte[] EncodePcm16Mono(ReadOnlySpan<byte> pcmBytes, int sampleRate = SampleRate)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(sampleRate);
        var pcm = pcmBytes[..(pcmBytes.Length & ~1)];
        var wav = new byte[HeaderBytes + pcm.Length];
        var header = wav.AsSpan();
        "RIFF"u8.CopyTo(header);
        BinaryPrimitives.WriteUInt32LittleEndian(header[4..], (uint)(36 + pcm.Length));
        "WAVE"u8.CopyTo(header[8..]);
        "fmt "u8.CopyTo(header[12..]);
        BinaryPrimitives.WriteUInt32LittleEndian(header[16..], 16);
        BinaryPrimitives.WriteUInt16LittleEndian(header[20..], 1);
        BinaryPrimitives.WriteUInt16LittleEndian(header[22..], 1);
        BinaryPrimitives.WriteUInt32LittleEndian(header[24..], (uint)sampleRate);
        BinaryPrimitives.WriteUInt32LittleEndian(header[28..], (uint)sampleRate * 2);
        BinaryPrimitives.WriteUInt16LittleEndian(header[32..], 2);
        BinaryPrimitives.WriteUInt16LittleEndian(header[34..], 16);
        "data"u8.CopyTo(header[36..]);
        BinaryPrimitives.WriteUInt32LittleEndian(header[40..], (uint)pcm.Length);
        pcm.CopyTo(header[HeaderBytes..]);
        return wav;
    }

    /// <summary>Mirrors the server's <c>assertVoiceWav</c>; null when valid, otherwise its error.</summary>
    public static string? Validate(ReadOnlySpan<byte> wav)
    {
        if (wav.Length < HeaderBytes + 2)
            return "audio segment is empty";
        if (wav.Length > MaxBytes)
            return $"audio segment exceeds {MaxSeconds} seconds";
        var valid = wav[..4].SequenceEqual("RIFF"u8) && wav[8..12].SequenceEqual("WAVE"u8)
            && wav[12..16].SequenceEqual("fmt "u8)
            && BinaryPrimitives.ReadUInt32LittleEndian(wav[16..]) == 16
            && BinaryPrimitives.ReadUInt16LittleEndian(wav[20..]) == 1
            && BinaryPrimitives.ReadUInt16LittleEndian(wav[22..]) == 1
            && BinaryPrimitives.ReadUInt32LittleEndian(wav[24..]) == SampleRate
            && BinaryPrimitives.ReadUInt16LittleEndian(wav[34..]) == 16
            && wav[36..40].SequenceEqual("data"u8)
            && BinaryPrimitives.ReadUInt32LittleEndian(wav[40..]) == wav.Length - HeaderBytes;
        return valid ? null : "audio must be 16 kHz mono PCM16 WAV";
    }
}

/// <param name="Path">Checkout-relative (workspace scope) or absolute (filesystem scope).</param>
/// <param name="Type">"directory", "file" or "symlink".</param>
/// <param name="SymlinkTargetType">"directory" or "file" for a symlink that resolves.</param>
public sealed record FileExplorerEntryInfo(
    string Name, string Path, string Type, long Size, long MtimeMs, bool Hidden, bool Ignored,
    string? SymlinkTargetType = null)
{
    public bool IsDirectory => Type == "directory" || (Type == "symlink" && SymlinkTargetType == "directory");
}

/// <param name="Root">The checkout's real path on its host.</param>
/// <param name="Path">The listed directory, relative to <paramref name="Root"/>; "" is the root.</param>
public sealed record FileExplorerListInfo(
    string WorkspaceId, string CheckoutPath, string Root, string Path, IReadOnlyList<FileExplorerEntryInfo> Entries,
    bool Truncated);

/// <param name="Text">Null for binary files and directories.</param>
public sealed record FilePreviewInfo(
    string WorkspaceId, string CheckoutPath, string Root, string Path, string? Type, long Size, long MtimeMs,
    string? Text, bool Binary, string? MimeType, bool Truncated);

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

    internal static long? Long(this JsonElement item, string name)
    {
        var value = item.Field(name);
        if (value.ValueKind != JsonValueKind.Number)
            return null;
        if (value.TryGetInt64(out var number))
            return number;
        var real = value.GetDouble();
        return double.IsFinite(real) && Math.Abs(real) < 9.2e18 ? (long)real : null;
    }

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
            item.OptionalFlag("mouse_reporting"), item.Flag("follow"), ansiBytes, item.FrameSequence("frame_seq"),
            History: ReadHistoryMeta(item), LinkFrame: item.Text("link_frame") is { Length: > 0 } link ? link : null);

    internal static TerminalHistoryData ReadTerminalHistory(JsonElement result) =>
        new(result.Text("text") ?? "", result.Flag("truncated"));

    private static TerminalHistoryMeta? ReadHistoryMeta(JsonElement item)
    {
        var history = item.Field("history");
        if (history.ValueKind != JsonValueKind.Object)
            return null;

        if (history.Number("revision") is int revision
            && history.Number("top") is int top and >= 0
            && history.Number("total") is int total and >= 0
            && history.Number("cols") is int cols and > 0
            && history.Number("rows") is int rows and > 0)
            return new TerminalHistoryMeta(revision, top, total, cols, rows);

        return null;
    }

    internal static PaneLayoutInfo? ReadPaneLayout(JsonElement result)
    {
        var layout = result.Field("layout");
        if (layout.ValueKind == JsonValueKind.Undefined && result.Field("panes").ValueKind == JsonValueKind.Array)
            layout = result;
        if (layout.ValueKind != JsonValueKind.Object)
            return null;

        var area = ReadLayoutRect(layout.Field("area"));
        if (area is null || area.Width <= 0 || area.Height <= 0)
            return null;

        var panes = new List<LayoutPaneInfo>();
        var paneItems = layout.Field("panes");
        if (paneItems.ValueKind == JsonValueKind.Array)
            foreach (var item in paneItems.EnumerateArray())
                if (item.Text("pane_id") is { Length: > 0 } paneId && ReadLayoutRect(item.Field("rect")) is { } rect)
                    panes.Add(new LayoutPaneInfo(paneId, item.Flag("focused"), rect));
        if (panes.Count == 0)
            return null;

        var splits = new List<LayoutSplitInfo>();
        var splitItems = layout.Field("splits");
        if (splitItems.ValueKind == JsonValueKind.Array)
            foreach (var item in splitItems.EnumerateArray())
                if (item.Text("direction") is "right" or "down"
                    && ReadLayoutRect(item.Field("rect")) is { } rect)
                    splits.Add(new LayoutSplitInfo(item.Text("id") ?? $"split-{splits.Count}",
                        item.Text("direction")!, Math.Clamp(Real(item, "ratio") ?? 0.5, 0, 1), rect));

        var focusedPaneId = layout.Text("focused_pane_id")
            ?? panes.FirstOrDefault(pane => pane.Focused)?.PaneId
            ?? panes[0].PaneId;
        return new PaneLayoutInfo(layout.Text("workspace_id") ?? "", layout.Text("tab_id") ?? "",
            layout.Flag("zoomed"), area, focusedPaneId, panes, splits);
    }

    private static LayoutRect? ReadLayoutRect(JsonElement rect) =>
        Real(rect, "x") is double x && Real(rect, "y") is double y
        && Real(rect, "width") is double width && Real(rect, "height") is double height
            ? new LayoutRect(x, y, width, height)
            : null;

    private static double? Real(JsonElement item, string name)
    {
        var value = item.Field(name);
        return value.ValueKind == JsonValueKind.Number && double.IsFinite(value.GetDouble()) ? value.GetDouble() : null;
    }

    internal static TerminalClosedInfo ReadTerminalClosed(string connectionId, JsonElement item) =>
        new(connectionId, item.RequiredText("terminal_id"), item.Text("reason"), item.Text("pane_id"),
            item.Text("replacement_terminal_id"));

    internal static BridgeIdentityInfo? ReadBridgeIdentity(JsonElement result)
    {
        var identity = result.Field("identity");
        if (identity.Text("person_id") is not { } personId || identity.Text("device_id") is not { } deviceId
            || identity.Text("color") is not { } color)
            return null;
        return new(personId, deviceId, identity.Text("display_name"), identity.Text("device_name"), color);
    }

    /// <summary>Reads <c>result.snapshot</c> like the web's <c>parseSnapshot</c>; null when malformed.</summary>
    internal static CollaborationSnapshotInfo? ReadCollaborationSnapshot(JsonElement result, long nowUnixMs) =>
        ReadCollaborationSnapshotBody(result.Field("snapshot"), nowUnixMs);

    internal static CollaborationSnapshotInfo? ReadCollaborationSnapshotBody(JsonElement snapshot, long nowUnixMs)
    {
        var participants = snapshot.Field("participants");
        var claims = snapshot.Field("pane_claims");
        if (participants.ValueKind != JsonValueKind.Array || claims.ValueKind != JsonValueKind.Array)
            return null;

        var devices = new Dictionary<string, CollaborationDeviceInfo>(StringComparer.Ordinal);
        var deviceTable = snapshot.Field("devices");
        if (deviceTable.ValueKind == JsonValueKind.Object)
            foreach (var device in deviceTable.EnumerateObject())
                if (device.Value.ValueKind == JsonValueKind.Object)
                    devices[device.Name] = new(device.Value.Text("name") ?? "", device.Value.Text("os"));

        return new(
            participants.EnumerateArray().Select(ReadParticipant).OfType<CollaborationParticipantInfo>().ToArray(),
            claims.EnumerateArray().Select(ReadPaneClaim).OfType<CollaborationPaneClaimInfo>().ToArray(),
            ReadDisplayOwners(snapshot.Field("display_owners")) ?? [],
            devices,
            snapshot.Long("lease_ttl_ms") ?? 45_000,
            snapshot.Long("server_now_unix_ms") is long serverNow ? serverNow - nowUnixMs : 0);
    }

    /// <summary>Validates a bridge <c>display_owners</c> list; null when absent or not a list.</summary>
    internal static CollaborationDisplayOwnerInfo[]? ReadDisplayOwners(JsonElement owners)
    {
        if (owners.ValueKind != JsonValueKind.Array)
            return null;
        return owners.EnumerateArray()
            .Where(owner => owner.Text("pane_id") is not null && owner.Text("participant_id") is not null)
            .Select(owner => new CollaborationDisplayOwnerInfo(owner.Text("pane_id")!, owner.Text("participant_id")!,
                owner.Flag("pinned"), owner.Long("since_unix_ms") ?? 0))
            .ToArray();
    }

    /// <summary>Applies a <c>collaboration.focus</c> event; null when the participant is not in the snapshot.</summary>
    internal static CollaborationSnapshotInfo? ApplyCollaborationFocus(CollaborationSnapshotInfo snapshot, JsonElement focus)
    {
        if (focus.Text("participant_id") is not { } participantId)
            return null;
        var participants = snapshot.Participants.ToArray();
        var index = Array.FindIndex(participants, participant => participant.ParticipantId == participantId);
        if (index < 0)
            return null;
        static string? Id(JsonElement item, string name) => item.Text(name) is { Length: > 0 } id ? id : null;
        participants[index] = participants[index] with
        {
            Activity = focus.Text("activity") is "idle" or "away" ? focus.Text("activity")! : "active",
            WorkspaceId = Id(focus, "workspace_id"),
            TabId = Id(focus, "tab_id"),
            PaneId = Id(focus, "pane_id"),
        };
        return snapshot with { Participants = participants };
    }

    private static CollaborationParticipantInfo? ReadParticipant(JsonElement item) =>
        item.Text("participant_id") is not { } id
            ? null
            : new(id, item.Text("display_name") ?? "", item.Text("color") ?? "#0969da", item.Text("role") ?? "editor",
                item.Text("activity") ?? "active", item.Text("surface") ?? "", item.Text("workspace_id"),
                item.Text("tab_id"), item.Text("pane_id"), item.Text("person_id"), item.Text("device_id"),
                item.Flag("typing"));

    private static CollaborationPaneClaimInfo? ReadPaneClaim(JsonElement item) =>
        item.Text("pane_id") is not { } paneId || item.Text("participant_id") is not { } participantId
            ? null
            : new(paneId, participantId, item.Long("acquired_at_unix_ms") ?? 0, item.Long("updated_at_unix_ms") ?? 0,
                item.Long("expires_at_unix_ms") ?? 0, item.Long("protected_until_unix_ms") ?? 0);

    internal static FileExplorerListInfo ReadFileList(JsonElement result) =>
        new(result.Text("workspace_id") ?? "", result.Text("checkout_path") ?? "", result.Text("root") ?? "",
            result.Text("path") ?? "",
            ReadList(result, "entries", item => new FileExplorerEntryInfo(
                item.RequiredText("name"), item.RequiredText("path"), item.Text("type") ?? "file",
                item.Long("size") ?? 0, item.Long("mtime_ms") ?? 0, item.Flag("hidden"), item.Flag("ignored"),
                item.Text("symlink_target_type"))),
            result.Flag("truncated"));

    internal static FilePreviewInfo ReadFilePreview(JsonElement result) =>
        new(result.Text("workspace_id") ?? "", result.Text("checkout_path") ?? "", result.Text("root") ?? "",
            result.Text("path") ?? "", result.Text("type"), result.Long("size") ?? 0, result.Long("mtime_ms") ?? 0,
            result.Text("text"), result.Flag("binary"), result.Text("mime_type"), result.Flag("truncated"));

    /// <summary>A <c>terminal.link.resolve</c> result; malformed regions are dropped.</summary>
    internal static ResolvedTerminalLinkInfo ReadResolvedTerminalLink(JsonElement result)
    {
        var regions = new List<TerminalLinkRegion>();
        var items = result.Field("regions");
        if (items.ValueKind == JsonValueKind.Array)
            foreach (var item in items.EnumerateArray())
                if (item.Number("row") is int row and >= 0 && item.Number("start_col") is int start and >= 0
                    && item.Number("end_col") is int end && end >= start)
                    regions.Add(new(row, start, end));
        return new(result.Text("uri"), result.Text("url"), regions);
    }

    /// <summary>The <c>files</c> of a <c>file.resolve</c> result; entries without a candidate and path are skipped.</summary>
    internal static ResolvedWorkspaceFileInfo[] ReadResolvedWorkspaceFiles(JsonElement result)
    {
        var files = result.Field("files");
        if (files.ValueKind != JsonValueKind.Array)
            return [];
        return files.EnumerateArray()
            .Where(item => item.Text("candidate") is not null && item.Text("path") is { Length: > 0 })
            .Select(item => new ResolvedWorkspaceFileInfo(item.Text("candidate")!, item.Text("path")!))
            .ToArray();
    }

    internal static VoiceStatusInfo ReadVoiceStatus(JsonElement status)
    {
        if (!status.Flag("available"))
            return new(false, null, false, null);
        var cleanup = status.Field("cleanup");
        return new(true, status.Text("provider"), cleanup.Flag("available"), cleanup.Text("model"));
    }

    private static T[] ReadList<T>(JsonElement result, string field, Func<JsonElement, T> parse)
    {
        var items = result.Field(field);
        if (items.ValueKind != JsonValueKind.Array)
            throw new JsonException($"Missing array field '{field}'.");

        return items.EnumerateArray().Select(parse).ToArray();
    }
}
