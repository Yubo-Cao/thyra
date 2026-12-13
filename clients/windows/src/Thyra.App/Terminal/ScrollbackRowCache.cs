using Wire = Thyra.Core.Protocol.Generated;
using System.Buffers;
using System.Buffers.Text;
using Thyra.Core.Protocol;
using Thyra.Core.Themes;

namespace Thyra.App.Terminal;

internal readonly record struct CachedRow(ThyraTermCell[] Cells, byte[] Utf8, int Cols, ulong RowHash);

/// <summary>
/// Thread-safe bounded row-snapshot cache enabling instant overscan rendering during sub-pixel /
/// half-line smooth scrolling and high-RTT scroll-ahead.
/// </summary>
internal sealed class ScrollbackRowCache
{
    public const int MaxCachedRows = 1500;
    private const int EvictTargetRows = 1350;
    private const int MaxOverscanRows = 64;
    private const int MaxParseRows = 1000;

    private readonly record struct Entry(CachedRow Row, bool FromLive);

    private readonly Lock _gate = new();
    private readonly Dictionary<int, Entry> _absoluteRows = new();
    private readonly List<CachedRow> _topOverscan = new();
    private readonly List<CachedRow> _bottomOverscan = new();

    private bool _hasAbsolute;
    private int _revision;
    private int _cols;
    private int _total;
    private int _anchorLine;
    private int _overscanCols;
    private int _overscanRows;
    private long _version;

    public long Version => Volatile.Read(ref _version);

    public int CachedAbsoluteCount
    {
        get { lock (_gate) return _absoluteRows.Count; }
    }

    public void CaptureViewport(
        Wire.TerminalHistoryViewport history,
        ReadOnlySpan<ThyraTermCell> cells,
        ReadOnlySpan<byte> utf8,
        ReadOnlySpan<ulong> rowHashes = default)
    {
        int cols = (int)history.Cols;
        int rows = (int)history.Rows;
        if (cols <= 0 || rows <= 0 || cells.Length < cols * rows)
            return;

        bool hasHashes = rowHashes.Length == rows;
        bool changed = false;

        lock (_gate)
        {
            if (_hasAbsolute && _cols != cols)
            {
                _absoluteRows.Clear();
                changed = true;
            }
            else if (_hasAbsolute && _revision != history.Revision)
            {
                if (history.Total < _total)
                {
                    _absoluteRows.Clear();
                    changed = true;
                }
                else if (_absoluteRows.Count > 0 && hasHashes)
                {
                    // Preserve cached scrollback across live-page revision bumps (e.g. spinners)
                    // only when at least one non-blank viewport row still matches its cached hash.
                    if (!VerifyAlignmentLocked(history, cells, rowHashes))
                    {
                        _absoluteRows.Clear();
                        changed = true;
                    }
                }
                else if (_absoluteRows.Count > 0)
                {
                    _absoluteRows.Clear();
                    changed = true;
                }
            }

            _hasAbsolute = true;
            _revision = (int)history.Revision;
            _cols = cols;
            _total = (int)history.Total;
            _anchorLine = (int)history.Top + rows / 2;

            for (int r = 0; r < rows; r++)
            {
                int absLine = (int)history.Top + r;
                if (absLine < 0)
                    continue;

                ulong hash = hasHashes ? rowHashes[r] : 0;
                if (_absoluteRows.TryGetValue(absLine, out var existing) &&
                    existing.FromLive &&
                    hash != 0 &&
                    existing.Row.RowHash == hash)
                {
                    continue;
                }

                var snapshot = ExtractRow(cells, utf8, r, cols, hash);
                _absoluteRows[absLine] = new Entry(snapshot, FromLive: true);
                changed = true;
            }

            if (_absoluteRows.Count > MaxCachedRows)
                EvictFarthestLocked();

            if (changed)
                Interlocked.Increment(ref _version);
        }
    }

    public void RecordShiftOverscan(
        int deltaRows,
        ReadOnlySpan<ThyraTermCell> prevCells,
        ReadOnlySpan<byte> prevUtf8,
        ReadOnlySpan<ulong> prevHashes,
        int rows,
        int cols)
    {
        if (deltaRows == 0 || rows <= 0 || cols <= 0 || prevCells.Length < rows * cols)
            return;

        bool hasHashes = prevHashes.Length == rows;

        lock (_gate)
        {
            if (_overscanCols != cols || _overscanRows != rows)
            {
                _topOverscan.Clear();
                _bottomOverscan.Clear();
                _overscanCols = cols;
                _overscanRows = rows;
            }

            if (deltaRows > 0)
            {
                // Scrolled UP into older history (content moved DOWN by k rows).
                int k = deltaRows;
                int consume = Math.Min(k, _topOverscan.Count);
                if (consume > 0)
                    _topOverscan.RemoveRange(0, consume);

                if (k >= rows)
                    _bottomOverscan.Clear();

                int count = Math.Min(k, rows);
                int startRow = rows - count;
                for (int i = count - 1; i >= 0; i--)
                {
                    int srcRow = startRow + i;
                    ulong hash = hasHashes ? prevHashes[srcRow] : 0;
                    _bottomOverscan.Insert(0, ExtractRow(prevCells, prevUtf8, srcRow, cols, hash));
                }

                if (_bottomOverscan.Count > MaxOverscanRows)
                    _bottomOverscan.RemoveRange(MaxOverscanRows, _bottomOverscan.Count - MaxOverscanRows);
            }
            else
            {
                // Scrolled DOWN toward newer lines (content moved UP by k rows).
                int k = -deltaRows;
                int consume = Math.Min(k, _bottomOverscan.Count);
                if (consume > 0)
                    _bottomOverscan.RemoveRange(0, consume);

                if (k >= rows)
                    _topOverscan.Clear();

                int count = Math.Min(k, rows);
                for (int srcRow = 0; srcRow < count; srcRow++)
                {
                    ulong hash = hasHashes ? prevHashes[srcRow] : 0;
                    _topOverscan.Insert(0, ExtractRow(prevCells, prevUtf8, srcRow, cols, hash));
                }

                if (_topOverscan.Count > MaxOverscanRows)
                    _topOverscan.RemoveRange(MaxOverscanRows, _topOverscan.Count - MaxOverscanRows);
            }

            Interlocked.Increment(ref _version);
        }
    }

    public bool TryGetRow(int relativeRow, Wire.TerminalHistoryViewport? history, int viewportRows, int cols, out CachedRow row)
    {
        lock (_gate)
        {
            if (history is not null &&
                _hasAbsolute &&
                _cols == cols &&
                history.Cols == cols &&
                _revision == history.Revision)
            {
                int absLine = (int)history.Top + relativeRow;
                if (absLine >= 0 && absLine < history.Total && _absoluteRows.TryGetValue(absLine, out var entry))
                {
                    row = entry.Row;
                    return true;
                }
            }

            return TryGetRelativeOverscanRowLocked(relativeRow, viewportRows, cols, out row);
        }
    }

    public bool TryGetRelativeOverscanRow(int relativeRow, int viewportRows, int cols, out CachedRow row)
    {
        lock (_gate)
            return TryGetRelativeOverscanRowLocked(relativeRow, viewportRows, cols, out row);
    }

    /// <summary>
    /// Parses prefetched ANSI history off the UI thread using a scratch AlacrittyTerminalEngine
    /// and populates the cache at the aligned absolute history line indices.
    /// </summary>
    public int IngestHistoryAnsi(
        byte[] ansiUtf8,
        int cols,
        int currentTop,
        int currentTotal,
        int revision,
        TerminalThemePalette? palette = null,
        ulong[]? liveViewportHashes = null,
        int liveViewportRows = 0,
        Func<bool>? isStillValid = null)
    {
        if (ansiUtf8 is null || ansiUtf8.Length == 0 || cols < 2)
            return 0;

        if (isStillValid is not null && !isStillValid())
            return 0;

        var lines = SplitLines(ansiUtf8);
        if (lines.Count == 0)
            return 0;

        int startIndex = lines.Count > MaxParseRows ? lines.Count - MaxParseRows : 0;
        int parseRows = lines.Count - startIndex;
        int clampedCols = Math.Clamp(cols, 2, 1000);

        byte[] feedBytes = BuildPositionFeed(ansiUtf8, lines, startIndex, parseRows);
        if (isStillValid is not null && !isStillValid())
            return 0;

        CachedRow[] extracted;
        ulong[] parsedHashesCopy;
        bool[] nonBlank;
        int actualCols;
        int actualRows;

        using (var scratch = new AlacrittyTerminalEngine(clampedCols, parseRows))
        {
            if (scratch.Error is not null)
                return 0;

            if (palette is not null)
                scratch.SetPalette(palette);

            scratch.FeedFrame(feedBytes, mouseReporting: null, resetBeforeFeed: false, static () => { });
            if (!scratch.CaptureFrame(out var meta, out var cells, out var utf8, out var parsedHashes, out _))
                return 0;

            actualCols = (int)meta.Cols;
            actualRows = (int)meta.Rows;
            if (actualCols <= 0 || actualRows <= 0 || cells.Length < actualCols * actualRows)
                return 0;

            parsedHashesCopy = parsedHashes.Length == actualRows ? parsedHashes.ToArray() : [];
            extracted = new CachedRow[actualRows];
            nonBlank = new bool[actualRows];
            for (int r = 0; r < actualRows; r++)
            {
                ulong hash = parsedHashesCopy.Length == actualRows ? parsedHashesCopy[r] : 0;
                extracted[r] = ExtractRow(cells, utf8, r, actualCols, hash);
                nonBlank[r] = IsRowNonBlank(cells.Slice(r * actualCols, actualCols));
            }
        }

        if (isStillValid is not null && !isStillValid())
            return 0;

        int baseAbsoluteLine = ResolveBaseAbsoluteLine(
            actualRows, currentTop, currentTotal, parsedHashesCopy, nonBlank, liveViewportHashes, liveViewportRows);

        int added = 0;
        lock (_gate)
        {
            if (isStillValid is not null && !isStillValid())
                return 0;

            if (currentTotal > 0)
            {
                if (!_hasAbsolute)
                {
                    _hasAbsolute = true;
                    _revision = revision;
                    _cols = actualCols;
                    _total = currentTotal;
                    _anchorLine = Math.Max(0, currentTop);
                }
                else
                {
                    if (_cols != actualCols || _total < currentTotal)
                        return 0;
                }

                for (int i = 0; i < actualRows; i++)
                {
                    int absLine = baseAbsoluteLine + i;
                    if (absLine < 0 || absLine >= Math.Max(_total, currentTotal))
                        continue;

                    if (_absoluteRows.TryGetValue(absLine, out var existing) && existing.FromLive)
                        continue;

                    _absoluteRows[absLine] = new Entry(extracted[i], FromLive: false);
                    added++;
                }

                if (_absoluteRows.Count > MaxCachedRows)
                    EvictFarthestLocked();
            }
            else if (_topOverscan.Count == 0 && liveViewportRows > 0 && actualRows > liveViewportRows)
            {
                // Fallback when no Wire.TerminalHistoryViewport is present: populate top overscan with lines above viewport.
                _overscanCols = actualCols;
                _overscanRows = liveViewportRows;
                int aboveCount = Math.Min(MaxOverscanRows, actualRows - liveViewportRows);
                int lastAbove = actualRows - liveViewportRows - 1;
                for (int i = 0; i < aboveCount; i++)
                {
                    _topOverscan.Add(extracted[lastAbove - i]);
                    added++;
                }
            }

            if (added > 0)
                Interlocked.Increment(ref _version);
        }

        return added;
    }

    public void Clear()
    {
        lock (_gate)
        {
            _absoluteRows.Clear();
            _topOverscan.Clear();
            _bottomOverscan.Clear();
            _hasAbsolute = false;
            _revision = 0;
            _cols = 0;
            _total = 0;
            _anchorLine = 0;
            _overscanCols = 0;
            _overscanRows = 0;
            Interlocked.Increment(ref _version);
        }
    }

    private bool TryGetRelativeOverscanRowLocked(int relativeRow, int viewportRows, int cols, out CachedRow row)
    {
        if (_overscanCols == cols)
        {
            if (relativeRow < 0)
            {
                int idx = -relativeRow - 1;
                if ((uint)idx < (uint)_topOverscan.Count)
                {
                    row = _topOverscan[idx];
                    return true;
                }
            }
            else if (relativeRow >= viewportRows)
            {
                int idx = relativeRow - viewportRows;
                if ((uint)idx < (uint)_bottomOverscan.Count)
                {
                    row = _bottomOverscan[idx];
                    return true;
                }
            }
        }

        row = default;
        return false;
    }

    private bool VerifyAlignmentLocked(
        Wire.TerminalHistoryViewport history,
        ReadOnlySpan<ThyraTermCell> cells,
        ReadOnlySpan<ulong> rowHashes)
    {
        int cols = (int)history.Cols;
        int rows = (int)history.Rows;
        int checkedCached = 0;
        for (int r = 0; r < rows; r++)
        {
            int absLine = (int)history.Top + r;
            if (!_absoluteRows.TryGetValue(absLine, out var existing) || existing.Row.RowHash == 0)
                continue;
            if (!IsRowNonBlank(cells.Slice(r * cols, cols)))
                continue;

            checkedCached++;
            if (existing.Row.RowHash == rowHashes[r])
                return true;
        }

        // If the viewport is currently scrolled into completely unseen lines or all blank, avoid false purge.
        return checkedCached == 0 && history.Total == _total;
    }

    private void EvictFarthestLocked()
    {
        int excess = _absoluteRows.Count - EvictTargetRows;
        if (excess <= 0)
            return;

        int anchor = _anchorLine;
        var keys = new int[_absoluteRows.Count];
        var distances = new int[_absoluteRows.Count];
        int i = 0;
        foreach (int line in _absoluteRows.Keys)
        {
            keys[i] = line;
            distances[i] = Math.Abs(line - anchor);
            i++;
        }

        Array.Sort(distances, keys);
        for (int j = keys.Length - 1; j >= EvictTargetRows; j--)
            _absoluteRows.Remove(keys[j]);
    }

    private static CachedRow ExtractRow(
        ReadOnlySpan<ThyraTermCell> allCells,
        ReadOnlySpan<byte> allUtf8,
        int row,
        int cols,
        ulong rowHash)
    {
        var sourceCells = allCells.Slice(row * cols, cols);
        int utf8Length = 0;
        for (int c = 0; c < cols; c++)
        {
            var cell = sourceCells[c];
            if (cell.Utf8Len > 0 && cell.Utf8Offset + cell.Utf8Len <= (uint)allUtf8.Length)
                utf8Length += cell.Utf8Len;
        }

        var rowCells = new ThyraTermCell[cols];
        byte[] rowUtf8 = utf8Length == 0 ? [] : new byte[utf8Length];
        int writeOffset = 0;
        for (int c = 0; c < cols; c++)
        {
            var cell = sourceCells[c];
            if (cell.Utf8Len > 0 && cell.Utf8Offset + cell.Utf8Len <= (uint)allUtf8.Length)
            {
                allUtf8.Slice((int)cell.Utf8Offset, cell.Utf8Len).CopyTo(rowUtf8.AsSpan(writeOffset));
                cell.Utf8Offset = (uint)writeOffset;
                writeOffset += cell.Utf8Len;
            }
            else
            {
                cell.Utf8Offset = 0;
                cell.Utf8Len = 0;
            }

            rowCells[c] = cell;
        }

        return new CachedRow(rowCells, rowUtf8, cols, rowHash);
    }

    private static bool IsRowNonBlank(ReadOnlySpan<ThyraTermCell> rowCells)
    {
        for (int c = 0; c < rowCells.Length; c++)
        {
            var cell = rowCells[c];
            if (cell.Utf8Len > 0 || (cell.Flags & ThyraCellFlags.HasBg) != 0)
                return true;
        }
        return false;
    }

    private static List<(int Offset, int Length)> SplitLines(byte[] utf8)
    {
        var lines = new List<(int Offset, int Length)>(128);
        int start = 0;
        for (int i = 0; i < utf8.Length; i++)
        {
            if (utf8[i] == (byte)'\n')
            {
                int len = i - start;
                if (len > 0 && utf8[start + len - 1] == (byte)'\r')
                    len--;
                lines.Add((start, len));
                start = i + 1;
            }
        }

        if (start < utf8.Length)
        {
            int len = utf8.Length - start;
            if (len > 0 && utf8[start + len - 1] == (byte)'\r')
                len--;
            lines.Add((start, len));
        }

        return lines;
    }

    private static byte[] BuildPositionFeed(
        byte[] source,
        List<(int Offset, int Length)> lines,
        int startIndex,
        int count)
    {
        var writer = new ArrayBufferWriter<byte>(Math.Max(1024, source.Length + count * 10));
        // Reset SGR, clear grid, disable autowrap so each pre-wrapped row maps 1:1 to its grid row.
        writer.Write("\x1b[0m\x1b[H\x1b[2J\x1b[?7l"u8);

        Span<byte> rowDigits = stackalloc byte[10];
        for (int i = 0; i < count; i++)
        {
            if (i > 0)
            {
                writer.Write("\x1b["u8);
                Utf8Formatter.TryFormat(i + 1, rowDigits, out int written);
                writer.Write(rowDigits[..written]);
                writer.Write(";1H"u8);
            }

            var (offset, length) = lines[startIndex + i];
            if (length > 0)
                writer.Write(source.AsSpan(offset, length));
        }

        return writer.WrittenSpan.ToArray();
    }

    private static int ResolveBaseAbsoluteLine(
        int parsedRows,
        int currentTop,
        int currentTotal,
        ulong[] parsedHashes,
        bool[] nonBlank,
        ulong[]? liveViewportHashes,
        int liveViewportRows)
    {
        int defaultBase = currentTotal >= parsedRows
            ? currentTotal - parsedRows
            : Math.Max(0, currentTop - parsedRows);

        if (liveViewportHashes is null ||
            liveViewportHashes.Length == 0 ||
            liveViewportRows <= 0 ||
            parsedHashes.Length != parsedRows ||
            currentTotal <= 0)
        {
            return defaultBase;
        }

        int minCandidate = Math.Max(0, currentTotal - liveViewportRows - parsedRows - 4);
        int maxCandidate = Math.Max(minCandidate, currentTotal - parsedRows + 4);

        int bestBase = defaultBase;
        int bestMatches = 0;
        int bestDistance = int.MaxValue;

        void TestCandidate(int candidateBase)
        {
            if (candidateBase < 0)
                return;

            int matches = 0;
            for (int r = 0; r < liveViewportRows && r < liveViewportHashes.Length; r++)
            {
                int p = currentTop + r - candidateBase;
                if ((uint)p >= (uint)parsedRows || !nonBlank[p])
                    continue;

                if (parsedHashes[p] == liveViewportHashes[r])
                    matches++;
            }

            if (matches == 0)
                return;

            int distance = Math.Abs(candidateBase - defaultBase);
            if (matches > bestMatches || (matches == bestMatches && distance < bestDistance))
            {
                bestMatches = matches;
                bestBase = candidateBase;
                bestDistance = distance;
            }
        }

        for (int candidate = minCandidate; candidate <= maxCandidate; candidate++)
            TestCandidate(candidate);

        if (currentTop >= parsedRows && (currentTop - parsedRows < minCandidate || currentTop - parsedRows > maxCandidate))
            TestCandidate(currentTop - parsedRows);

        return bestMatches > 0 ? bestBase : defaultBase;
    }
}
