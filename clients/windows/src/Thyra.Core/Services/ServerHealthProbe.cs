namespace Thyra.Core.Services;

public sealed record ServerHealthResult(bool Reachable, int? StatusCode, long LatencyMs, string Summary);

public static class ServerHealthProbe
{
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false })
    {
        Timeout = Timeout.InfiniteTimeSpan,
    };

    public static async Task<ServerHealthResult> ProbeAsync(string url, CancellationToken ct = default)
    {
        if (!UrlRouting.TryNormalizeServerUrl(url, out var normalized, out var error))
            return new(false, null, 0, error!);

        var endpoint = new Uri(normalized);
        var stopwatch = System.Diagnostics.Stopwatch.StartNew();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromSeconds(4));

        try
        {
            using var health = await Client.GetAsync(new Uri(endpoint, "/healthz"), HttpCompletionOption.ResponseHeadersRead, deadline.Token);
            if (health.StatusCode is not (System.Net.HttpStatusCode.NotFound or System.Net.HttpStatusCode.MethodNotAllowed))
                return Summarize(health, stopwatch.ElapsedMilliseconds);

            using var root = await Client.GetAsync(new Uri(endpoint, "/"), HttpCompletionOption.ResponseHeadersRead, deadline.Token);
            return Summarize(root, stopwatch.ElapsedMilliseconds);
        }
        catch (OperationCanceledException)
        {
            return new(false, null, stopwatch.ElapsedMilliseconds, ct.IsCancellationRequested ? "Canceled." : "Connection timed out.");
        }
        catch (HttpRequestException ex)
        {
            var summary = ex.HttpRequestError == HttpRequestError.SecureConnectionError
                ? "TLS connection failed."
                : "Could not connect to the server.";
            return new(false, (int?)ex.StatusCode, stopwatch.ElapsedMilliseconds, summary);
        }
    }

    private static ServerHealthResult Summarize(HttpResponseMessage response, long milliseconds)
    {
        var code = (int)response.StatusCode;
        return new(true, code, milliseconds, $"HTTP {code}");
    }
}
