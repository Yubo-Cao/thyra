using Thyra.Core.Models;
using Thyra.Core.Services;

namespace Thyra.Tests;

public sealed class UrlRoutingTests
{
    [Theory]
    [InlineData(" localhost ", "http://localhost")]
    [InlineData("LOCALHOST:8787/", "http://localhost:8787")]
    [InlineData("127.0.0.1:8787/thyra/", "http://127.0.0.1:8787/thyra/")]
    [InlineData("::1", "http://[::1]")]
    [InlineData("[::1]:8787/healthz", "http://[::1]:8787/healthz")]
    [InlineData("example.org/", "https://example.org")]
    [InlineData("example.org:8443/layout?q=1#top", "https://example.org:8443/layout?q=1#top")]
    [InlineData("https://localhost:443/", "https://localhost")]
    [InlineData("http://example.org/", "http://example.org")]
    [InlineData("https://example.org/path%20with%20space", "https://example.org/path%20with%20space")]
    public void NormalizesHttpUrls(string input, string expected)
    {
        Assert.True(UrlRouting.TryNormalizeServerUrl(input, out var url, out var error));
        Assert.Equal(expected, url);
        Assert.Null(error);
    }

    [Theory]
    [InlineData("")]
    [InlineData("//example.org")]
    [InlineData("https://")]
    [InlineData("https://a b.local")]
    [InlineData("https://user:password@example.org/")]
    [InlineData("javascript:alert(1)")]
    [InlineData("javascript:123")]
    [InlineData("file:///C:/Windows")]
    [InlineData("ftp://example.org")]
    [InlineData("mailto:help@example.org")]
    public void RejectsInvalidServerUrls(string input)
    {
        Assert.False(UrlRouting.TryNormalizeServerUrl(input, out var url, out var error));
        Assert.Empty(url);
        Assert.False(string.IsNullOrWhiteSpace(error));
    }

    [Theory]
    [InlineData("https://ORIGIN.example:443/another#pane", UrlNavigationTarget.NewThyraTab)]
    [InlineData("https://saved.example:8443/other", UrlNavigationTarget.NewThyraTab)]
    [InlineData("http://origin.example/path", UrlNavigationTarget.ExternalBrowser)]
    [InlineData("https://origin.example:8443/path", UrlNavigationTarget.ExternalBrowser)]
    [InlineData("https://saved.example/path", UrlNavigationTarget.ExternalBrowser)]
    [InlineData("https://origin.example.other/path", UrlNavigationTarget.ExternalBrowser)]
    [InlineData("javascript:alert(1)", UrlNavigationTarget.Blocked)]
    [InlineData("file:///tmp/item", UrlNavigationTarget.Blocked)]
    [InlineData("data:text/plain,hello", UrlNavigationTarget.Blocked)]
    [InlineData("mailto:a@example.org", UrlNavigationTarget.Blocked)]
    public void ClassifiesNewWindowRequests(string destination, UrlNavigationTarget expected)
    {
        var current = new Uri("https://origin.example/workspace");
        var target = new Uri(destination);
        ServerProfile[] servers = [new() { Url = "saved.example:8443/base" }];

        Assert.Equal(expected, UrlRouting.ClassifyNewWindowRequest(current, target, servers));
        Assert.Equal(expected == UrlNavigationTarget.NewThyraTab, UrlRouting.IsSameThyraOrigin(current, target, servers));
    }

    [Fact]
    public void AllowsSavedOriginWithoutCurrentDocument()
    {
        var saved = new Uri("http://localhost:8787/home");
        ServerProfile[] servers = [new() { Url = "http://localhost:8787" }];

        Assert.Equal(UrlNavigationTarget.NewThyraTab, UrlRouting.ClassifyNewWindowRequest(null, saved, servers));
        Assert.Equal(UrlNavigationTarget.ExternalBrowser, UrlRouting.ClassifyNewWindowRequest(null, saved, []));
        Assert.Equal(UrlNavigationTarget.Blocked,
            UrlRouting.ClassifyNewWindowRequest(null, new Uri("/relative", UriKind.Relative), servers));
    }

    [Theory]
    [InlineData("https://example.org/path", "example.org")]
    [InlineData("localhost:8787/home", "localhost:8787")]
    [InlineData("file:///tmp/foo", "file:///tmp/foo")]
    public void DisplayHostIncludesNonDefaultPort(string input, string expected) =>
        Assert.Equal(expected, UrlRouting.GetDisplayHost(input));
}
