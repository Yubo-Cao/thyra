namespace Thyra.App.Services;

internal static class ServerCookie
{
    public static string? Normalize(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    public static bool TryValidate(string url, string? value, out string? error)
    {
        error = null;
        if (Normalize(value) is null)
            return true;

        var endpoint = new Uri(url);
        if (value!.Any(char.IsControl))
            error = "Enter the cookie on a single line.";
        else if (endpoint.Scheme != Uri.UriSchemeHttps && !endpoint.IsLoopback)
            error = "Use HTTPS when sending an auth cookie to a remote server.";
        return error is null;
    }
}
