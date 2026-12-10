using System.Text;
using System.Text.Json;

namespace Thyra.Core.Protocol;

public sealed class TerminalFrameAssembler
{
    private const string FrameHead = "\x1b[0m\x1b[H\x1b[2J\x1b[?7l";
    private const string RowUpdateHead = "\x1b[0m\x1b[?7l";
    private const string ClearRow = "\x1b[0m\x1b[2K";

    private sealed record FrameState(int LastSeq, string[] Rows, string Tail);

    private readonly Dictionary<string, FrameState> _frames = new();

    public (byte[]? AnsiBytes, bool NeedsResync) Assemble(JsonElement frame) =>
        Assemble(frame.RequiredText("terminal_id"), frame);

    public (byte[]? AnsiBytes, bool NeedsResync) Assemble(string terminalId, JsonElement frame)
    {
        lock (_frames)
        {
            if (frame.Text("bytes") is string plainBytes)
            {
                _frames.Remove(terminalId);
                return (Convert.FromBase64String(plainBytes), false);
            }

            if (frame.Number("frame_seq") is not int seq)
                return (null, false);

            var rows = frame.Field("rows");
            var tail = frame.Text("tail");
            if (rows.ValueKind == JsonValueKind.Array)
            {
                if (tail is null || rows.EnumerateArray().Any(row => row.ValueKind != JsonValueKind.String))
                    return LoseBase(terminalId);

                var lines = rows.EnumerateArray().Select(row => row.GetString()!).ToArray();
                var output = new StringBuilder(FrameHead);
                for (var index = 0; index < lines.Length; index++)
                {
                    if (index > 0)
                        AppendPosition(output, index);
                    output.Append(lines[index]);
                }

                _frames[terminalId] = new(seq, lines, tail);
                return (Encoding.UTF8.GetBytes(output.Append(tail).ToString()), false);
            }

            var changed = frame.Field("changed");
            if (!_frames.TryGetValue(terminalId, out var previous)
                || frame.Number("base_seq") != previous.LastSeq || changed.ValueKind != JsonValueKind.Array)
                return LoseBase(terminalId);

            var next = (string[])previous.Rows.Clone();
            foreach (var entry in changed.EnumerateArray())
            {
                if (entry.ValueKind != JsonValueKind.Array || entry.GetArrayLength() != 2
                    || entry[0].ValueKind != JsonValueKind.Number || !entry[0].TryGetInt32(out var index)
                    || index < 0 || index >= next.Length || entry[1].ValueKind != JsonValueKind.String)
                    return LoseBase(terminalId);

                next[index] = entry[1].GetString()!;
            }

            tail ??= previous.Tail;
            _frames[terminalId] = new(seq, next, tail);
            StringBuilder? update = null;
            for (var index = 0; index < next.Length; index++)
            {
                if (next[index] == previous.Rows[index])
                    continue;

                update ??= new(RowUpdateHead);
                AppendPosition(update, index).Append(ClearRow).Append(next[index]);
            }

            if (update is null && tail == previous.Tail)
                return ([], false);

            update ??= new(RowUpdateHead);
            return (Encoding.UTF8.GetBytes(update.Append(tail).ToString()), false);
        }
    }

    public void Clear(string terminalId)
    {
        lock (_frames)
            _frames.Remove(terminalId);
    }

    public void ClearAll()
    {
        lock (_frames)
            _frames.Clear();
    }

    private (byte[]? AnsiBytes, bool NeedsResync) LoseBase(string terminalId)
    {
        _frames.Remove(terminalId);
        return (null, true);
    }

    private static StringBuilder AppendPosition(StringBuilder output, int row) =>
        output.Append(FormattableString.Invariant($"\x1b[{row + 1};1H"));
}
