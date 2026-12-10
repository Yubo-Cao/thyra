using System.Text.RegularExpressions;
using Thyra.Core.Models;

namespace Thyra.Core.Services;

public enum UrlNavigationTarget { InCurrentTab, NewThyraTab, ExternalBrowser, Blocked }

public static partial class UrlRouting
{
    [GeneratedRegex(@"^(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex LoopbackHost();

    [GeneratedRegex(@"^[A-Za-z][A-Za-z0-9+.-]*:", RegexOptions.CultureInvariant)]
    private static partial Regex SchemePrefix();

    [GeneratedRegex(@"^(?:localhost|[^:/?#]+\.[^:/?#]+):[0-9]+(?=[/?#]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex HostWithPort();

    public static bool TryNormalizeServerUrl(string raw, out string normalized, out string? error)
    {
        normalized = string.Empty;
        error = "Enter an absolute HTTP or HTTPS server URL.";
        var candidate = raw?.Trim() ?? string.Empty;
        if (candidate.Length == 0 || candidate.Any(char.IsControl) || candidate.Contains('\\'))
            return false;

        // Bracket the bare IPv6 loopback literal before constructing an authority.
        if (candidate == "::1" || candidate.StartsWith("::1/", StringComparison.Ordinal)
            || candidate.StartsWith("::1?", StringComparison.Ordinal)
            || candidate.StartsWith("::1#", StringComparison.Ordinal))
            candidate = "[::1]" + candidate[3..];

        if (!SchemePrefix().IsMatch(candidate) || HostWithPort().IsMatch(candidate))
        {
            if (candidate[0] is '/' or '?' or '#')
                return false;
            candidate = (LoopbackHost().IsMatch(candidate) ? "http://" : "https://") + candidate;
        }
        if (!Uri.TryCreate(candidate, UriKind.Absolute, out var uri)
            || !IsHttp(uri) || string.IsNullOrEmpty(uri.Host) || !string.IsNullOrEmpty(uri.UserInfo))
            return false;

        var rest = uri.PathAndQuery + uri.Fragment;
        normalized = uri.GetLeftPart(UriPartial.Authority) + (rest == "/" ? string.Empty : rest);
        error = null;
        return true;
    }

    public static bool IsSameThyraOrigin(Uri currentUri, Uri targetUri, IEnumerable<ServerProfile> servers) =>
        IsHttp(targetUri) && (SameOrigin(currentUri, targetUri) || IsSavedOrigin(targetUri, servers));

    public static UrlNavigationTarget ClassifyNewWindowRequest(
        Uri? currentUri, Uri targetUri, IEnumerable<ServerProfile> servers)
    {
        if (!IsHttp(targetUri))
            return UrlNavigationTarget.Blocked;

        var trusted = currentUri is null
            ? IsSavedOrigin(targetUri, servers)
            : IsSameThyraOrigin(currentUri, targetUri, servers);
        return trusted ? UrlNavigationTarget.NewThyraTab : UrlNavigationTarget.ExternalBrowser;
    }

    public static string GetDisplayHost(string url) =>
        TryNormalizeServerUrl(url, out var normalized, out _)
        && Uri.TryCreate(normalized, UriKind.Absolute, out var uri)
            ? (uri.IsDefaultPort ? uri.Host : uri.Authority)
            : url;

    private static bool IsSavedOrigin(Uri target, IEnumerable<ServerProfile> servers) =>
        servers.Any(server =>
            TryNormalizeServerUrl(server.Url, out var normalized, out _)
            && Uri.TryCreate(normalized, UriKind.Absolute, out var saved)
            && SameOrigin(saved, target));

    private static bool SameOrigin(Uri left, Uri right) =>
        IsHttp(left)
        && left.Scheme == right.Scheme
        && string.Equals(left.IdnHost, right.IdnHost, StringComparison.OrdinalIgnoreCase)
        && left.Port == right.Port;

    private static bool IsHttp(Uri uri) =>
        uri.IsAbsoluteUri && uri.Scheme is "http" or "https";
}
