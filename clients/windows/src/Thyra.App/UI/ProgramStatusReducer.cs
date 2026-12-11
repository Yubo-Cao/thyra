using System.Buffers;
using System.Globalization;
using System.Text;

namespace Thyra.App.UI;

/// <summary>Program status categories. Higher values take priority when reducing.</summary>
public enum ProgramCategory
{
    None,
    Idle,
    Done,
    Working,
    Attention,
    Error,
    Blocked,
}

public readonly record struct WorkspaceStatusSummary(
    ProgramCategory Category,
    int WorkingCount,
    int BlockedCount,
    int ErrorCount,
    int DoneCount,
    int IdleCount,
    int ActiveAgentCount,
    string? ShortSummary);

public static class ProgramStatusReducer
{
    private static readonly SearchValues<char> StrippedDisplayChars = SearchValues.Create(BuildStrippedDisplayChars());

    private static readonly string[] BlockedPhrases =
    [
        "blocked", "needs input", "need input", "input required", "awaiting input", "waiting for input",
        "needs approval", "awaiting approval", "waiting for approval", "needs permission",
        "permission required", "permission request", "action required", "needs confirmation",
    ];

    private static readonly string[] ErrorPhrases =
    [
        "error", "errors", "errored", "fail", "failed", "failure", "fatal", "crash", "crashed",
        "panic", "panicked", "exception",
    ];

    private static readonly string[] AttentionPhrases =
    [
        "attention", "needs attention", "warning", "warnings", "warn", "review", "needs review",
        "stalled", "stuck",
    ];

    private static readonly string[] WorkingPhrases =
    [
        "working", "running", "busy", "thinking", "processing", "executing", "in progress",
        "generating", "streaming", "compiling", "building", "loading", "active",
    ];

    private static readonly string[] DonePhrases =
    [
        "done", "complete", "completed", "finished", "succeeded", "success", "successful",
    ];

    private static readonly string[] IdlePhrases =
    [
        "idle", "ready", "waiting", "paused", "stopped", "inactive",
    ];

    /// <summary>
    /// Removes C0/C1 controls, line/paragraph separators, and bidi override/isolate controls.
    /// Emoji, CJK, surrogate pairs, and ZWJ/ZWNJ joiners are preserved.
    /// </summary>
    public static string SanitizeDisplayText(string? text)
    {
        if (string.IsNullOrEmpty(text))
        {
            return string.Empty;
        }

        int first = text.AsSpan().IndexOfAny(StrippedDisplayChars);
        if (first < 0)
        {
            return text;
        }

        var builder = new StringBuilder(text.Length - 1);
        builder.Append(text, 0, first);
        for (int i = first + 1; i < text.Length; i++)
        {
            char c = text[i];
            if (!IsStrippedDisplayChar(c))
            {
                builder.Append(c);
            }
        }

        return builder.ToString();
    }

    public static bool IsStrippedDisplayChar(char c) => c is
        < '\u0020'
        or (>= '\u007F' and <= '\u009F')
        or '\u2028' or '\u2029'
        or '\u061C' or '\u200E' or '\u200F'
        or (>= '\u202A' and <= '\u202E')
        or (>= '\u2066' and <= '\u2069');

    /// <summary>Priority: Blocked &gt; Error &gt; Attention &gt; Working &gt; Done &gt; Idle &gt; None.</summary>
    public static ProgramCategory ClassifyStatus(string? rawStatus)
    {
        string text = SanitizeDisplayText(rawStatus).Trim();
        if (text.Length == 0)
        {
            return ProgramCategory.None;
        }

        string normalized = NormalizeForMatching(text);
        if (ContainsAny(normalized, BlockedPhrases)) return ProgramCategory.Blocked;
        if (ContainsAny(normalized, ErrorPhrases)) return ProgramCategory.Error;
        if (ContainsAny(normalized, AttentionPhrases)) return ProgramCategory.Attention;
        if (ContainsAny(normalized, WorkingPhrases)) return ProgramCategory.Working;
        if (ContainsAny(normalized, DonePhrases)) return ProgramCategory.Done;
        if (ContainsAny(normalized, IdlePhrases)) return ProgramCategory.Idle;
        return ProgramCategory.None;
    }

    public static WorkspaceStatusSummary Summarize(IEnumerable<string?> statuses)
    {
        ArgumentNullException.ThrowIfNull(statuses);

        var accumulator = new SummaryAccumulator();
        foreach (string? status in statuses)
        {
            accumulator.Add(ClassifyStatus(status));
        }

        return accumulator.Build();
    }

    public static WorkspaceStatusSummary SummarizeCategories(IEnumerable<ProgramCategory> categories)
    {
        ArgumentNullException.ThrowIfNull(categories);

        var accumulator = new SummaryAccumulator();
        foreach (ProgramCategory category in categories)
        {
            accumulator.Add(category);
        }

        return accumulator.Build();
    }

    /// <summary>
    /// True when a background pane moving from <paramref name="previous"/> to
    /// <paramref name="current"/> should raise an unread indicator.
    /// </summary>
    public static bool IsUnreadTransition(ProgramCategory previous, ProgramCategory current)
    {
        if (previous == ProgramCategory.Working && current is ProgramCategory.Done or ProgramCategory.Idle)
        {
            return true;
        }

        return current is ProgramCategory.Blocked or ProgramCategory.Error && previous != current;
    }

    private static string NormalizeForMatching(string text) =>
        string.Create(text.Length, text, static (span, source) =>
        {
            for (int i = 0; i < source.Length; i++)
            {
                char c = source[i];
                span[i] = c is '_' or '-' ? ' ' : char.ToLowerInvariant(c);
            }
        });

    private static bool ContainsAny(string haystack, string[] phrases)
    {
        foreach (string phrase in phrases)
        {
            if (ContainsPhrase(haystack, phrase))
            {
                return true;
            }
        }

        return false;
    }

    private static bool ContainsPhrase(string haystack, string phrase)
    {
        int index = haystack.IndexOf(phrase, StringComparison.Ordinal);
        while (index >= 0)
        {
            int end = index + phrase.Length;
            bool startsAtBoundary = index == 0 || !char.IsLetterOrDigit(haystack[index - 1]);
            bool endsAtBoundary = end == haystack.Length || !char.IsLetterOrDigit(haystack[end]);
            if (startsAtBoundary && endsAtBoundary)
            {
                return true;
            }

            index = haystack.IndexOf(phrase, index + 1, StringComparison.Ordinal);
        }

        return false;
    }

    private static string BuildStrippedDisplayChars()
    {
        var builder = new StringBuilder();
        for (char c = '\u0000'; c < '\u0020'; c++) builder.Append(c);
        for (char c = '\u007F'; c <= '\u009F'; c++) builder.Append(c);
        builder.Append('\u2028').Append('\u2029');
        builder.Append('\u061C').Append('\u200E').Append('\u200F');
        for (char c = '\u202A'; c <= '\u202E'; c++) builder.Append(c);
        for (char c = '\u2066'; c <= '\u2069'; c++) builder.Append(c);
        return builder.ToString();
    }

    private struct SummaryAccumulator
    {
        private ProgramCategory _dominant;
        private int _working;
        private int _blocked;
        private int _error;
        private int _attention;
        private int _done;
        private int _idle;
        private int _active;

        public void Add(ProgramCategory category)
        {
            switch (category)
            {
                case ProgramCategory.Idle: _idle++; break;
                case ProgramCategory.Done: _done++; break;
                case ProgramCategory.Working: _working++; break;
                case ProgramCategory.Attention: _attention++; break;
                case ProgramCategory.Error: _error++; break;
                case ProgramCategory.Blocked: _blocked++; break;
                default: return;
            }

            _active++;
            if (category > _dominant)
            {
                _dominant = category;
            }
        }

        public readonly WorkspaceStatusSummary Build() => new(
            _dominant,
            _working,
            _blocked,
            _error,
            _done,
            _idle,
            _active,
            BuildShortSummary());

        private readonly string? BuildShortSummary() => _dominant switch
        {
            ProgramCategory.Blocked => Count(_blocked, "needs input", "need input"),
            ProgramCategory.Error => Count(_error, "error", "errors"),
            ProgramCategory.Attention => Count(_attention, "needs attention", "need attention"),
            ProgramCategory.Working => Count(_working, "working", "working"),
            ProgramCategory.Done => "Done",
            ProgramCategory.Idle => "Idle",
            _ => null,
        };

        private static string Count(int count, string singular, string plural) =>
            string.Create(CultureInfo.InvariantCulture, $"{count} {(count == 1 ? singular : plural)}");
    }
}

/// <summary>
/// Tracks per-pane status transitions and marks background panes that finished, blocked, or
/// errored as unread until the user selects them. A pane's first observation only records a
/// baseline, so startup does not light up every pane. Not thread-safe; use from the UI thread.
/// </summary>
public sealed class UnreadCompletionTracker
{
    private readonly Dictionary<string, ProgramCategory> _lastCategory = new(StringComparer.Ordinal);
    private readonly Dictionary<string, ProgramCategory> _unread = new(StringComparer.Ordinal);

    public int UnreadCount => _unread.Count;

    public IReadOnlyCollection<string> UnreadPaneIds => _unread.Keys;

    /// <summary>Records the pane's current category. Returns true when its unread state changed.</summary>
    public bool Observe(string paneId, ProgramCategory category, bool isSelected)
    {
        ArgumentNullException.ThrowIfNull(paneId);

        bool hasPrevious = _lastCategory.TryGetValue(paneId, out ProgramCategory previous);
        _lastCategory[paneId] = category;

        if (isSelected)
        {
            return _unread.Remove(paneId);
        }

        if (!hasPrevious || !ProgramStatusReducer.IsUnreadTransition(previous, category))
        {
            return false;
        }

        bool wasUnread = _unread.TryGetValue(paneId, out ProgramCategory existingReason);
        _unread[paneId] = category;
        return !wasUnread || existingReason != category;
    }

    public bool Observe(string paneId, string? rawStatus, bool isSelected) =>
        Observe(paneId, ProgramStatusReducer.ClassifyStatus(rawStatus), isSelected);

    public bool HasUnread(string paneId) => _unread.ContainsKey(paneId);

    /// <summary>Gets the category that raised the unread indicator, for coloring the dot.</summary>
    public bool TryGetUnreadReason(string paneId, out ProgramCategory reason) =>
        _unread.TryGetValue(paneId, out reason);

    public ProgramCategory GetLastCategory(string paneId) =>
        _lastCategory.TryGetValue(paneId, out ProgramCategory category) ? category : ProgramCategory.None;

    public bool MarkRead(string paneId) => _unread.Remove(paneId);

    /// <summary>Forgets panes that no longer exist. Returns true when any unread pane was removed.</summary>
    public bool Prune(IEnumerable<string> validPaneIds)
    {
        ArgumentNullException.ThrowIfNull(validPaneIds);

        var valid = new HashSet<string>(validPaneIds, StringComparer.Ordinal);
        List<string>? stale = null;
        foreach (string paneId in _lastCategory.Keys)
        {
            if (!valid.Contains(paneId))
            {
                (stale ??= new List<string>()).Add(paneId);
            }
        }

        if (stale is null)
        {
            return false;
        }

        bool unreadChanged = false;
        foreach (string paneId in stale)
        {
            _lastCategory.Remove(paneId);
            unreadChanged |= _unread.Remove(paneId);
        }

        return unreadChanged;
    }

    public bool Remove(string paneId)
    {
        _lastCategory.Remove(paneId);
        return _unread.Remove(paneId);
    }

    public void Clear()
    {
        _lastCategory.Clear();
        _unread.Clear();
    }
}
