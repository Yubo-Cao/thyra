using Wire = Thyra.Core.Protocol.Generated;
using Thyra.Core.Protocol;

namespace Thyra.Core.Terminal;

/// <summary>
/// A full-screen TUI scrolled the rows <see cref="RegionTop"/>..<see cref="RegionBottom"/> (inclusive) while the
/// rows above and below stayed pinned. Negative <see cref="ShiftLines"/> = scrolled UP into older history
/// (content moved DOWN: <c>curr[r] == prev[r - k]</c>); positive = scrolled DOWN (<c>curr[r] == prev[r + k]</c>).
/// </summary>
public readonly record struct TuiScrollRegionShift(int RegionTop, int RegionBottom, int ShiftLines)
{
    public int RegionHeight => RegionBottom - RegionTop + 1;
}

/// <summary>
/// Determines how many rows the terminal viewport shifted vertically between consecutive frames.
/// Positive = scrolled UP into older history (screen content moved DOWN by +k rows).
/// Negative = scrolled DOWN toward live bottom (screen content moved UP by |k| rows).
/// </summary>
public static class ScrollShiftDetector
{
    public const int DefaultMaxShift = 16;

    public static int Detect(
        Wire.TerminalHistoryViewport? prevHistory,
        Wire.TerminalHistoryViewport? nextHistory,
        ReadOnlySpan<ulong> prevHashes,
        ReadOnlySpan<ulong> nextHashes,
        int maxShift = DefaultMaxShift)
    {
        if (prevHistory is not null && nextHistory is not null)
        {
            if (prevHistory.Cols != nextHistory.Cols || prevHistory.Rows != nextHistory.Rows)
                return 0;

            if (prevHistory.Revision == nextHistory.Revision)
                return (int)(prevHistory.Top - nextHistory.Top);

            // Both frames stayed pinned to the live bottom while new output arrived: never treat live
            // streaming output as a user scroll-down shift.
            long prevFromBottom = Math.Max(0, prevHistory.Total - prevHistory.Rows - prevHistory.Top);
            long nextFromBottom = Math.Max(0, nextHistory.Total - nextHistory.Rows - nextHistory.Top);
            if (prevFromBottom == 0 && nextFromBottom == 0)
                return 0;
        }

        return DetectFromHashes(prevHashes, nextHashes, maxShift);
    }

    public static int DetectFromHashes(
        ReadOnlySpan<ulong> prevHashes,
        ReadOnlySpan<ulong> nextHashes,
        int maxShift = DefaultMaxShift)
    {
        int rows = prevHashes.Length;
        if (rows < 3 || nextHashes.Length != rows || maxShift <= 0)
            return 0;

        if (prevHashes.SequenceEqual(nextHashes))
            return 0;

        int limit = Math.Min(maxShift, rows / 2);
        if (limit <= 0)
            return 0;

        bool hasDominant = TryFindDominantHash(prevHashes, nextHashes, out ulong dominantHash);

        int zeroShiftNonUniformMatches = 0;
        for (int i = 0; i < rows; i++)
        {
            ulong a = prevHashes[i];
            ulong b = nextHashes[i];
            if (a == b && (!hasDominant || a != dominantHash))
                zeroShiftNonUniformMatches++;
        }

        int bestShift = 0;
        int bestNonUniformMatches = 0;
        int bestTotalMatches = 0;
        bool tied = false;

        Span<ulong> distinctMatched = stackalloc ulong[64];

        for (int k = 1; k <= limit; k++)
        {
            EvaluateShift(prevHashes, nextHashes, k, hasDominant, dominantHash, distinctMatched,
                ref bestShift, ref bestNonUniformMatches, ref bestTotalMatches, ref tied);
            EvaluateShift(prevHashes, nextHashes, -k, hasDominant, dominantHash, distinctMatched,
                ref bestShift, ref bestNonUniformMatches, ref bestTotalMatches, ref tied);
        }

        if (tied || bestShift == 0 || bestNonUniformMatches <= zeroShiftNonUniformMatches)
            return 0;

        return bestShift;
    }

    public const int TuiMinRegionHeight = 6;
    public const int TuiMaxShift = 18;

    /// <summary>
    /// Detects a scroll inside a full-screen TUI's interior region (e.g. Claude Code's transcript) while its
    /// static top chrome and bottom chrome (prompt box, footer) stay unchanged. <paramref name="preferredSign"/>
    /// restricts the search to one direction: -1 = scrolled up (<c>curr[r] == prev[r - k]</c>), +1 = scrolled
    /// down (<c>curr[r] == prev[r + k]</c>), 0 = either. Returns null for spinners, typing, and boundary hits.
    /// </summary>
    public static TuiScrollRegionShift? DetectTuiScrollRegionShift(
        ReadOnlySpan<ulong> prevHashes,
        ReadOnlySpan<ulong> currHashes,
        ReadOnlySpan<byte> prevNonBlank,
        ReadOnlySpan<byte> currNonBlank,
        int preferredSign = 0)
    {
        int rows = prevHashes.Length;
        if (rows < TuiMinRegionHeight || currHashes.Length != rows ||
            prevNonBlank.Length != rows || currNonBlank.Length != rows)
        {
            return null;
        }

        int regionTop = 0;
        while (regionTop < rows && currHashes[regionTop] == prevHashes[regionTop])
            regionTop++;
        if (regionTop == rows)
            return null;

        int regionBottom = rows - 1;
        while (regionBottom > regionTop && currHashes[regionBottom] == prevHashes[regionBottom])
            regionBottom--;

        // A blank paragraph line at the transcript edge matches in place whenever the scroll lands another blank
        // line there; counting it as pinned chrome would make the region bounds jitter from frame to frame.
        while (regionTop > 0 && prevNonBlank[regionTop - 1] == 0 && currNonBlank[regionTop - 1] == 0)
            regionTop--;
        while (regionBottom < rows - 1 && prevNonBlank[regionBottom + 1] == 0 && currNonBlank[regionBottom + 1] == 0)
            regionBottom++;

        int regionHeight = regionBottom - regionTop + 1;
        if (regionHeight < TuiMinRegionHeight)
            return null;

        int limit = Math.Min(TuiMaxShift, regionHeight / 2);
        int sign = Math.Sign(preferredSign);

        // Rows that already match in place (a spinner plus a prompt edit) must not lose to a shifted alignment.
        int zeroNonBlankMatches = 0;
        for (int r = regionTop; r <= regionBottom; r++)
        {
            if (currHashes[r] == prevHashes[r] && currNonBlank[r] != 0)
                zeroNonBlankMatches++;
        }

        int bestShift = 0;
        int bestNonBlank = 0;
        int bestTotal = 0;
        bool tied = false;
        Span<ulong> distinct = stackalloc ulong[4];

        for (int k = 1; k <= limit; k++)
        {
            for (int direction = -1; direction <= 1; direction += 2)
            {
                if (sign != 0 && direction != sign)
                    continue;

                int overlap = regionHeight - k;
                int first = direction < 0 ? regionTop + k : regionTop;
                int last = direction < 0 ? regionBottom : regionBottom - k;
                int offset = direction < 0 ? -k : k;
                int totalMatches = 0;
                int nonBlankOverlap = 0;
                int nonBlankMatches = 0;
                int distinctCount = 0;

                for (int r = first; r <= last; r++)
                {
                    int p = r + offset;
                    bool nonBlank = currNonBlank[r] != 0 || prevNonBlank[p] != 0;
                    if (nonBlank)
                        nonBlankOverlap++;
                    if (currHashes[r] != prevHashes[p])
                        continue;

                    totalMatches++;
                    if (!nonBlank)
                        continue;

                    nonBlankMatches++;
                    if (distinctCount < distinct.Length && distinct[..distinctCount].IndexOf(currHashes[r]) < 0)
                        distinct[distinctCount++] = currHashes[r];
                }

                if (nonBlankMatches < 3 ||
                    distinctCount < 2 ||
                    nonBlankMatches < 0.55 * nonBlankOverlap ||
                    totalMatches < 0.50 * overlap ||
                    nonBlankMatches <= zeroNonBlankMatches)
                {
                    continue;
                }

                if (nonBlankMatches > bestNonBlank || (nonBlankMatches == bestNonBlank && totalMatches > bestTotal))
                {
                    bestShift = direction * k;
                    bestNonBlank = nonBlankMatches;
                    bestTotal = totalMatches;
                    tied = false;
                }
                else if (nonBlankMatches == bestNonBlank && totalMatches == bestTotal)
                {
                    tied = true;
                }
            }
        }

        if (bestShift == 0 || tied)
            return null;
        return new TuiScrollRegionShift(regionTop, regionBottom, bestShift);
    }

    private static void EvaluateShift(
        ReadOnlySpan<ulong> prevHashes,
        ReadOnlySpan<ulong> nextHashes,
        int shift,
        bool hasDominant,
        ulong dominantHash,
        Span<ulong> distinctMatched,
        ref int bestShift,
        ref int bestNonUniformMatches,
        ref int bestTotalMatches,
        ref bool tied)
    {
        int rows = prevHashes.Length;
        int k = Math.Abs(shift);
        int overlap = rows - k;
        int totalMatches = 0;
        int nonUniformOverlap = 0;
        int nonUniformMatches = 0;
        int distinctCount = 0;

        for (int i = 0; i < overlap; i++)
        {
            ulong a = shift > 0 ? prevHashes[i] : prevHashes[i + k];
            ulong b = shift > 0 ? nextHashes[i + k] : nextHashes[i];
            bool equal = a == b;
            if (equal)
                totalMatches++;

            bool nonUniform = !hasDominant || a != dominantHash || b != dominantHash;
            if (!nonUniform)
                continue;

            nonUniformOverlap++;
            if (!equal)
                continue;

            nonUniformMatches++;
            if (distinctCount < distinctMatched.Length &&
                distinctMatched[..distinctCount].IndexOf(a) < 0)
            {
                distinctMatched[distinctCount++] = a;
            }
        }

        // Require >= 80% match across overlapping rows AND across non-uniform rows,
        // plus at least 2 distinct non-uniform rows to avoid blank/uniform false positives.
        if (totalMatches * 5 < overlap * 4 ||
            nonUniformMatches < 2 ||
            distinctCount < 2 ||
            nonUniformMatches * 5 < nonUniformOverlap * 4)
        {
            return;
        }

        if (nonUniformMatches > bestNonUniformMatches ||
            (nonUniformMatches == bestNonUniformMatches && totalMatches > bestTotalMatches))
        {
            bestShift = shift;
            bestNonUniformMatches = nonUniformMatches;
            bestTotalMatches = totalMatches;
            tied = false;
        }
        else if (nonUniformMatches == bestNonUniformMatches && totalMatches == bestTotalMatches)
        {
            tied = true;
        }
    }

    /// <summary>
    /// Boyer-Moore majority vote across both frames to detect a uniform/blank background row hash
    /// appearing in strictly more than 50% of combined rows.
    /// </summary>
    private static bool TryFindDominantHash(
        ReadOnlySpan<ulong> prevHashes,
        ReadOnlySpan<ulong> nextHashes,
        out ulong dominant)
    {
        ulong candidate = 0;
        int balance = 0;

        foreach (ulong h in prevHashes)
        {
            if (balance == 0)
            {
                candidate = h;
                balance = 1;
            }
            else
            {
                balance += h == candidate ? 1 : -1;
            }
        }

        foreach (ulong h in nextHashes)
        {
            if (balance == 0)
            {
                candidate = h;
                balance = 1;
            }
            else
            {
                balance += h == candidate ? 1 : -1;
            }
        }

        int count = 0;
        foreach (ulong h in prevHashes)
            if (h == candidate) count++;
        foreach (ulong h in nextHashes)
            if (h == candidate) count++;

        if (count > prevHashes.Length)
        {
            dominant = candidate;
            return true;
        }

        dominant = 0;
        return false;
    }
}
