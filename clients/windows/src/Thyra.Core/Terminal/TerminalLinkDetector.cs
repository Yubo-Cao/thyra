using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Thyra.Core.Terminal;

/// <summary>Cells a link covers on one terminal row; all zero-based, columns inclusive.</summary>
public readonly record struct TerminalLinkRegion(int Row, int StartCol, int EndCol);

public enum TerminalLinkKind { HttpUrl, FilePath }

/// <param name="Value">The URL for <see cref="TerminalLinkKind.HttpUrl"/>, otherwise the unresolved path.</param>
/// <param name="Line">The one-based <c>:line</c> after a path, if any.</param>
public sealed record TerminalLinkTarget(
    TerminalLinkKind Kind, string Value, int? Line, IReadOnlyList<TerminalLinkRegion> Regions);

/// <summary>A URL found in text; <c>Start</c>..<c>End</c> is a half-open UTF-16 range.</summary>
public readonly record struct TerminalHttpLinkSpan(string Url, int Start, int End);

/// <summary>A path found in text; <c>Start</c>..<c>End</c> covers the path without its <c>:line:col</c>.</summary>
public readonly record struct TerminalFileLinkCandidate(string Path, int Start, int End, bool IsAbsolute, int? Line);

/// <summary>Port of <c>web/src/terminalLinks.ts</c> and the plain-path half of <c>web/src/terminalFileLinks.ts</c>.</summary>
public static partial class TerminalLinkDetector
{
    public const int MaxCandidatesPerLine = 32;

    private const string AsciiUrlCharacters =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&()*+,;=%";
    private const string TrailingProse = ".,;:!?";

    private static readonly SearchValues<char> AsciiUrlCharacterSet = SearchValues.Create(AsciiUrlCharacters);
    private static readonly UTF8Encoding StrictUtf8 = new(false, throwOnInvalidBytes: true);

    [GeneratedRegex("[Hh][Tt][Tt][Pp][Ss]?://", RegexOptions.CultureInvariant)]
    private static partial Regex HttpUrlStart();

    [GeneratedRegex(
        @"(?:/[A-Za-z0-9._~:@%+=,/-]+|\./[A-Za-z0-9._~:@%+=,-]+(?:/[A-Za-z0-9._~:@%+=,-]+)*|[A-Za-z0-9._~@%+=,-]+(?:/[A-Za-z0-9._~:@%+=,-]+)+)/?",
        RegexOptions.CultureInvariant)]
    private static partial Regex FilePathCandidate();

    [GeneratedRegex(@":([0-9]+)(?::[0-9]+)?\z", RegexOptions.CultureInvariant)]
    private static partial Regex TrailingLocation();

    // A bare name links only with a well-known extension and a delimiter after it, so prose
    // like "e.g." or "v1.2" never becomes a file.
    [GeneratedRegex(
        @"[A-Za-z0-9_][A-Za-z0-9._~@%+=,-]*\.(?i:html?|xhtml|md|markdown|mdown|mkd|mdx|txt|rst|adoc|log|csv|tsv|pdf|png|jpe?g|jpe|jfif|gif|webp|svg|bmp|ico|avif|apng|json|jsonc|ya?ml|toml|ini|xml|cs|csproj|sln|fs|vb|ts|tsx|js|jsx|mjs|cjs|vue|svelte|css|scss|sass|less|py|ipynb|rb|rs|go|java|kt|kts|scala|swift|c|h|cc|cpp|cxx|hh|hpp|hxx|m|mm|php|lua|pl|r|jl|dart|ex|exs|erl|hs|ml|zig|nim|sh|bash|zsh|fish|ps1|psm1|bat|cmd|sql|graphql|proto|tex|bib|diff|patch|lock|env|conf|cfg)(?::(\d+)(?::\d+)?)?(?=[.,;:!?]*(?:\z|[\s""'`)\]}>]|[\p{P}-[\x00-\x7F]]))",
        RegexOptions.CultureInvariant)]
    private static partial Regex BareFileCandidate();

    /// <summary>
    /// The http(s) URL at the start of <paramref name="raw"/> as prose shows it: trailing sentence punctuation,
    /// unbalanced closing delimiters and unclosed opening delimiters are not part of it. Null without a host.
    /// </summary>
    public static string? SanitizeHttpUrl(string raw)
    {
        var input = raw.TrimStart();
        var prefix = HttpPrefixLength(input);
        if (prefix == 0)
            return null;
        var end = prefix;
        while (end < input.Length
               && Rune.DecodeFromUtf16(input.AsSpan(end), out var rune, out var consumed) == OperationStatus.Done
               && IsUrlCharacter(rune))
            end += consumed;
        var url = TrimTrailingProse(input[..end]);
        return url.Length > 0 && TryParseHttpUri(url) is not null ? url : null;
    }

    /// <summary>
    /// The web destination of an OSC 8 hyperlink, or null when it must not open. The terminal delimits the URI,
    /// so it is taken whole and only checked: http(s), a host, no whitespace or control characters.
    /// </summary>
    public static string? NormalizeHyperlinkUrl(string raw)
    {
        if (HttpPrefixLength(raw) == 0 || raw.Any(character => IsJsWhiteSpace(character) || char.IsControl(character)))
            return null;
        if (TryParseHttpUri(raw) is not { } uri)
            return null;
        // Browsers open the ASCII (punycode) host.
        return string.Equals(uri.Host, uri.IdnHost, StringComparison.Ordinal)
            ? uri.AbsoluteUri
            : new UriBuilder(uri) { Host = uri.IdnHost }.Uri.AbsoluteUri;
    }

    /// <summary>The local path of an OSC 8 <c>file://</c> URI; never a network share, query or fragment.</summary>
    public static string? TryParseFileUriPath(string raw)
    {
        if (raw.Length < 7 || !Ascii.EqualsIgnoreCase(raw.AsSpan(0, 7), "file://") || IsJsWhiteSpace(raw[^1])
            || raw.Any(character => character is '?' or '#' || char.IsControl(character)))
            return null;

        // URL parsing treats backslashes in file URLs as slashes.
        var rest = raw[7..].Replace('\\', '/');
        var slash = rest.IndexOf('/');
        var authority = slash < 0 ? rest : rest[..slash];
        var encodedPath = slash < 0 ? "/" : rest[slash..];
        if (authority.Length == 2 && char.IsAsciiLetter(authority[0]) && authority[1] is ':' or '|')
        {
            // `file://C:/x` names a drive, not a host.
            encodedPath = "/" + rest;
            authority = "";
        }
        if (authority.Length > 0
            && (TryDecodeUriComponent(authority) is not { } host
                || !string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)))
            return null;

        if (TryDecodeUriComponent(NormalizeDotSegments(encodedPath)) is not { } path
            || !path.StartsWith('/') || path.StartsWith("//", StringComparison.Ordinal)
            || path.Any(character => character == '\\' || char.IsControl(character)))
            return null;
        return path.Length >= 4 && char.IsAsciiLetter(path[1]) && path[2] == ':' && path[3] == '/' ? path[1..] : path;
    }

    /// <summary>Every http(s) URL in <paramref name="text"/>, as exact non-overlapping spans.</summary>
    public static IReadOnlyList<TerminalHttpLinkSpan> FindHttpLinks(string text)
    {
        var links = new List<TerminalHttpLinkSpan>();
        var position = 0;
        while (position < text.Length && HttpUrlStart().Match(text, position) is { Success: true } match)
        {
            var start = match.Index;
            position = start + match.Length;
            if (start > 0 && (char.IsAsciiLetterOrDigit(text[start - 1]) || text[start - 1] == '_'))
                continue;
            if (SanitizeHttpUrl(text[start..]) is not { } url)
                continue;
            links.Add(new(url, start, start + url.Length));
            position = start + url.Length;
        }
        return links;
    }

    /// <summary>
    /// Paths that may name a workspace file: <c>/abs/path</c>, <c>./rel</c>, <c>dir/file</c>, and bare names with
    /// a well-known extension, each with an optional <c>:line[:col]</c>. Never <c>~/</c> or <c>..</c> escapes, and
    /// never a span overlapping <paramref name="excluded"/> (pass the line's URLs).
    /// </summary>
    public static IReadOnlyList<TerminalFileLinkCandidate> FindFileCandidates(
        string text, IReadOnlyList<TerminalHttpLinkSpan>? excluded = null)
    {
        excluded ??= [];
        var candidates = new List<TerminalFileLinkCandidate>();
        var matched = new List<(int Start, int End)>();
        foreach (Match match in FilePathCandidate().Matches(text))
        {
            if (candidates.Count >= MaxCandidatesPerLine)
                break;
            matched.Add((match.Index, match.Index + match.Length));
            if (!IsPathBoundary(text, match.Index))
                continue;
            var (path, line) = FileLocation(match.Value);
            if (!IsSafePath(path))
                continue;
            var end = match.Index + path.Length;
            if (Overlaps(match.Index, end, excluded))
                continue;
            candidates.Add(new(path, match.Index, end, path.StartsWith('/'), line));
        }

        foreach (Match match in BareFileCandidate().Matches(text))
        {
            if (candidates.Count >= MaxCandidatesPerLine)
                break;
            var start = match.Index;
            if (!IsPathBoundary(text, start)
                || matched.Any(range => start < range.End && start + match.Length > range.Start))
                continue;
            var (path, line) = FileLocation(match.Value);
            var end = start + path.Length;
            if (path is "." or ".." || Overlaps(start, end, excluded))
                continue;
            candidates.Add(new(path, start, end, false, line));
        }
        candidates.Sort((left, right) => left.Start.CompareTo(right.Start));
        return candidates;
    }

    /// <summary>
    /// The URL, else the path, under <paramref name="col"/> on one row of text.
    /// <paramref name="charToCol"/> maps each UTF-16 index of <paramref name="lineText"/> to its first cell; one
    /// extra trailing entry (the column after the text) lets a wide final character cover both its cells.
    /// </summary>
    public static TerminalLinkTarget? FindLinkAtColumn(string lineText, int row, int col, int[] charToCol)
    {
        var links = FindHttpLinks(lineText);
        foreach (var link in links)
            if (Covering(row, col, link.Start, link.End, charToCol) is { } region)
                return new(TerminalLinkKind.HttpUrl, link.Url, null, [region]);
        foreach (var candidate in FindFileCandidates(lineText, links))
            if (Covering(row, col, candidate.Start, candidate.End, charToCol) is { } region)
                return new(TerminalLinkKind.FilePath, candidate.Path, candidate.Line, [region]);
        return null;
    }

    private static TerminalLinkRegion? Covering(int row, int col, int start, int end, int[] charToCol)
    {
        var startCol = ColumnOf(charToCol, start);
        var endCol = ColumnOf(charToCol, end - 1);
        if (end < charToCol.Length)
            endCol = Math.Max(endCol, charToCol[end] - 1);
        return col >= startCol && col <= endCol ? new TerminalLinkRegion(row, startCol, endCol) : null;
    }

    private static int ColumnOf(int[] charToCol, int index) =>
        index < charToCol.Length ? charToCol[index]
        : charToCol.Length == 0 ? index
        : charToCol[^1] + index - charToCol.Length + 1;

    private static int HttpPrefixLength(ReadOnlySpan<char> text)
    {
        if (text.Length < 7 || !Ascii.EqualsIgnoreCase(text[..4], "http"))
            return 0;
        var index = text[4] is 's' or 'S' ? 5 : 4;
        return text[index..].StartsWith("://", StringComparison.Ordinal) ? index + 3 : 0;
    }

    private static bool IsUrlCharacter(Rune rune) =>
        rune.IsAscii
            ? AsciiUrlCharacterSet.Contains((char)rune.Value)
            : Rune.GetUnicodeCategory(rune) is UnicodeCategory.UppercaseLetter or UnicodeCategory.LowercaseLetter
                or UnicodeCategory.TitlecaseLetter or UnicodeCategory.ModifierLetter or UnicodeCategory.OtherLetter
                or UnicodeCategory.DecimalDigitNumber or UnicodeCategory.LetterNumber or UnicodeCategory.OtherNumber
                or UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark
                or UnicodeCategory.EnclosingMark or UnicodeCategory.MathSymbol or UnicodeCategory.CurrencySymbol
                or UnicodeCategory.ModifierSymbol or UnicodeCategory.OtherSymbol;

    private static char? OpeningFor(char closing) => closing switch
    {
        ')' => '(',
        ']' => '[',
        '}' => '{',
        _ => null,
    };

    private static int? FirstUnclosedOpeningDelimiter(string candidate)
    {
        var openings = new List<(char Character, int Index)>();
        for (var index = 0; index < candidate.Length; index++)
        {
            var character = candidate[index];
            if (character is '(' or '[' or '{')
            {
                openings.Add((character, index));
                continue;
            }
            if (OpeningFor(character) is { } expected && openings.Count > 0 && openings[^1].Character == expected)
                openings.RemoveAt(openings.Count - 1);
        }
        return openings.Count > 0 ? openings[0].Index : null;
    }

    private static string TrimTrailingProse(string candidate)
    {
        var url = candidate;
        while (url.Length > 0)
        {
            var before = url;
            url = url.TrimEnd(TrailingProse.ToCharArray());
            if (url.Length > 0 && OpeningFor(url[^1]) is { } opening)
            {
                var closing = url[^1];
                if (url.Count(character => character == closing) > url.Count(character => character == opening))
                    url = url[..^1];
            }
            if (FirstUnclosedOpeningDelimiter(url) is int unclosed)
                url = url[..unclosed];
            if (url == before)
                break;
        }
        return url;
    }

    private static Uri? TryParseHttpUri(string url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https" && uri.Host.Length > 0
            ? uri
            : null;

    // JavaScript's \s also covers the byte order mark.
    private static bool IsJsWhiteSpace(char character) => char.IsWhiteSpace(character) || character == '\uFEFF';

    private static bool IsPathBoundary(string text, int start)
    {
        if (start == 0)
            return true;
        var previous = text[start - 1];
        return IsJsWhiteSpace(previous) || previous is '"' or '\'' or '`' or '(' or '[' or '{' or '<'
            || (previous > 127 && char.IsPunctuation(previous));
    }

    private static (string Path, int? Line) FileLocation(string raw)
    {
        var token = raw.TrimEnd(TrailingProse.ToCharArray());
        var match = TrailingLocation().Match(token);
        if (!match.Success)
            return (token, null);
        var line = int.TryParse(match.Groups[1].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture,
            out var number) && number > 0 ? number : (int?)null;
        return (token[..match.Index], line);
    }

    private static bool IsSafePath(string path)
    {
        if (path.StartsWith("~/", StringComparison.Ordinal))
            return false;
        var absolute = path.StartsWith('/');
        var explicitlyRelative = path.StartsWith("./", StringComparison.Ordinal);
        var relative = absolute ? path[1..] : explicitlyRelative ? path[2..] : path;
        if (relative.EndsWith('/'))
            relative = relative[..^1];
        var parts = relative.Split('/');
        return parts.Length >= (absolute || explicitlyRelative ? 1 : 2)
               && parts.All(part => part is { Length: > 0 } and not "." and not "..");
    }

    private static bool Overlaps(int start, int end, IReadOnlyList<TerminalHttpLinkSpan> ranges) =>
        ranges.Any(range => start < range.End && end > range.Start);

    /// <summary>URL path dot segments, resolved the way a URL parser does for <c>file:</c> URLs.</summary>
    private static string NormalizeDotSegments(string encodedPath)
    {
        var segments = encodedPath[1..].Split('/');
        var output = new List<string>();
        for (var index = 0; index < segments.Length; index++)
        {
            var segment = segments[index];
            var last = index == segments.Length - 1;
            var lower = segment.ToLowerInvariant();
            if (lower is ".." or ".%2e" or "%2e." or "%2e%2e")
            {
                var keepsDrive = output.Count == 1 && output[0].Length == 2 && char.IsAsciiLetter(output[0][0])
                    && output[0][1] == ':';
                if (output.Count > 0 && !keepsDrive)
                    output.RemoveAt(output.Count - 1);
                if (last)
                    output.Add("");
            }
            else if (lower is "." or "%2e")
            {
                if (last)
                    output.Add("");
            }
            else
            {
                output.Add(segment);
            }
        }
        return "/" + string.Join('/', output);
    }

    /// <summary><c>decodeURIComponent</c>: null on a malformed escape or invalid UTF-8.</summary>
    private static string? TryDecodeUriComponent(string encoded)
    {
        if (!encoded.Contains('%'))
            return encoded;
        var output = new StringBuilder(encoded.Length);
        var bytes = new List<byte>();
        try
        {
            for (var index = 0; index < encoded.Length; index++)
            {
                if (encoded[index] == '%')
                {
                    if (index + 2 >= encoded.Length
                        || !byte.TryParse(encoded.AsSpan(index + 1, 2), NumberStyles.AllowHexSpecifier,
                            CultureInfo.InvariantCulture, out var value))
                        return null;
                    bytes.Add(value);
                    index += 2;
                    continue;
                }
                Flush();
                output.Append(encoded[index]);
            }
            Flush();
        }
        catch (DecoderFallbackException)
        {
            return null;
        }
        return output.ToString();

        void Flush()
        {
            if (bytes.Count == 0)
                return;
            output.Append(StrictUtf8.GetString(bytes.ToArray()));
            bytes.Clear();
        }
    }
}
