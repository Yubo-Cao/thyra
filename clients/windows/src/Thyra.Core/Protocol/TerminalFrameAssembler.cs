using System.Globalization;
using System.Text;
using System.Text.Json;

namespace Thyra.Core.Protocol;

public sealed class TerminalFrameAssembler
{
    private const string FrameHead = "\x1b[0m\x1b[H\x1b[2J\x1b[?7l";
    private const string RowUpdateHead = "\x1b[0m\x1b[?7l";
    private const string ClearRow = "\x1b[0m\x1b[2K";
    private const int InitialCapacity = 1024;
    private const int MaxRetainedBytes = 256 * 1024;

    private sealed class FrameState(long seq, string[]? rows, string tail)
    {
        public long LastSeq = seq;
        public string[]? Rows = rows;
        public string Tail = tail;
    }

    private readonly Dictionary<string, FrameState> _frames = new(StringComparer.Ordinal);
    private StringBuilder _output = new(InitialCapacity);
    private byte[] _utf8 = new byte[InitialCapacity];
    private readonly Encoder _encoder = Encoding.UTF8.GetEncoder();

    internal int RetainedScratchBytes
    {
        get { lock (_frames) return _utf8.Length + _output.Capacity * sizeof(char); }
    }

    public (byte[]? AnsiBytes, bool NeedsResync) Assemble(JsonElement frame) =>
        Assemble(frame.RequiredText("terminal_id"), frame);

    public (byte[]? AnsiBytes, bool NeedsResync) Assemble(string terminalId, JsonElement frame)
    {
        lock (_frames)
        {
            _frames.TryGetValue(terminalId, out var previous);
            var sequence = frame.FrameSequence("frame_seq");
            var plain = frame.Field("bytes");
            if (plain.ValueKind == JsonValueKind.String)
            {
                if (sequence is long nextSequence)
                {
                    if (previous is not null && nextSequence <= previous.LastSeq)
                        return (null, false);
                    if (frame.Field("base_seq").ValueKind != JsonValueKind.Undefined
                        && (previous is null || previous.Rows is not null || frame.FrameSequence("base_seq") != previous.LastSeq))
                        return LoseBase(terminalId);
                }
                else if (frame.Field("frame_seq").ValueKind != JsonValueKind.Undefined
                    || frame.Field("base_seq").ValueKind != JsonValueKind.Undefined)
                    return LoseBase(terminalId);

                if (!plain.TryGetBytesFromBase64(out var bytes))
                    return LoseBase(terminalId);
                if (sequence is not long current)
                    _frames.Remove(terminalId); // An unsequenced legacy repaint.
                else if (previous is { Rows: null })
                    previous.LastSeq = current;
                else
                    _frames[terminalId] = new(current, null, "");
                return (bytes, false);
            }

            if (sequence is not long seq)
                return (null, false);

            var rows = frame.Field("rows");
            var tail = frame.Field("tail");
            if (rows.ValueKind == JsonValueKind.Array)
            {
                if (previous is not null && seq <= previous.LastSeq)
                    return (null, false);
                if (tail.ValueKind != JsonValueKind.String)
                    return LoseBase(terminalId);

                var lines = new string[rows.GetArrayLength()];
                var index = 0;
                foreach (var row in rows.EnumerateArray())
                {
                    if (row.ValueKind != JsonValueKind.String)
                        return LoseBase(terminalId);
                    lines[index++] = row.GetString()!;
                }

                var tailText = tail.GetString()!;
                _output.Append(FrameHead);
                for (index = 0; index < lines.Length; index++)
                {
                    if (index > 0)
                        AppendPosition(index);
                    _output.Append(lines[index]);
                }

                _frames[terminalId] = new(seq, lines, tailText);
                return (EncodeOutput(tailText), false);
            }

            var changed = frame.Field("changed");
            if (previous?.Rows is null
                || frame.FrameSequence("base_seq") != previous.LastSeq || seq <= previous.LastSeq
                || changed.ValueKind != JsonValueKind.Array
                || tail.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.String))
                return LoseBase(terminalId);

            string[]? next = null;
            foreach (var entry in changed.EnumerateArray())
            {
                if (entry.ValueKind != JsonValueKind.Array || entry.GetArrayLength() != 2
                    || entry[0].ValueKind != JsonValueKind.Number || !entry[0].TryGetInt32(out var index)
                    || (uint)index >= (uint)previous.Rows.Length || entry[1].ValueKind != JsonValueKind.String)
                    return LoseBase(terminalId);

                var row = entry[1];
                if (row.ValueEquals((next ?? previous.Rows)[index]))
                    continue;

                next ??= (string[])previous.Rows.Clone();
                next[index] = row.GetString()!;
            }

            var tailChanged = tail.ValueKind == JsonValueKind.String && !tail.ValueEquals(previous.Tail);
            if (next is not null)
            {
                for (var index = 0; index < next.Length; index++)
                {
                    if (string.Equals(next[index], previous.Rows[index], StringComparison.Ordinal))
                        continue;

                    if (_output.Length == 0)
                        _output.Append(RowUpdateHead);
                    AppendPosition(index);
                    _output.Append(ClearRow).Append(next[index]);
                }

                if (_output.Length != 0)
                    previous.Rows = next;
            }

            previous.LastSeq = seq;
            if (_output.Length == 0 && !tailChanged)
                return (Array.Empty<byte>(), false);

            if (_output.Length == 0)
                _output.Append(RowUpdateHead);
            if (tailChanged)
                previous.Tail = tail.GetString()!;
            return (EncodeOutput(previous.Tail), false);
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

    private void AppendPosition(int row)
    {
        Span<char> digits = stackalloc char[10];
        (row + 1).TryFormat(digits, out var written, provider: CultureInfo.InvariantCulture);
        _output.Append("\x1b[").Append(digits[..written]).Append(";1H");
    }

    private byte[] EncodeOutput(string tail)
    {
        _output.Append(tail);
        var capacity = Encoding.UTF8.GetMaxByteCount(_output.Length);
        if (_utf8.Length < capacity)
            _utf8 = new byte[capacity];

        var written = 0;
        foreach (var chunk in _output.GetChunks())
            written += _encoder.GetBytes(chunk.Span, _utf8.AsSpan(written), flush: false);
        written += _encoder.GetBytes(ReadOnlySpan<char>.Empty, _utf8.AsSpan(written), flush: true);
        var result = _utf8.AsSpan(0, written).ToArray();

        if (_utf8.Length > MaxRetainedBytes)
            _utf8 = new byte[InitialCapacity];
        if (_output.Capacity > MaxRetainedBytes / sizeof(char))
            _output = new(InitialCapacity);
        else
            _output.Clear();

        return result;
    }
}
