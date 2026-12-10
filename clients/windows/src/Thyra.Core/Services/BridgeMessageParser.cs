using System.Text.Json;
using Thyra.Core.Models;

namespace Thyra.Core.Services;

public static class BridgeMessageParser
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public static BridgeRequest? TryParse(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return null;

        try
        {
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            var type = GetString(root, "type");
            if (type is not ("clipboard.readText" or "clipboard.writeText" or "clipboard.readImage"
                or "clipboard.writeImage" or "notification.show" or "tab.status" or "host.openExternal"
                or "host.openSettings" or "host.ready"))
                return null;

            var payload = root.TryGetProperty("payload", out var element) ? element : default;
            var active = ReadField(root, payload, "active");
            return new BridgeRequest(
                type,
                GetString(root, "requestId"),
                payload.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null ? null : payload.GetRawText(),
                ReadString(root, payload, "text"),
                ReadString(root, payload, "title"),
                ReadString(root, payload, "body"),
                ReadString(root, payload, "tag"),
                ReadString(root, payload, "imageBase64"),
                ReadString(root, payload, "url"),
                active.ValueKind is JsonValueKind.True or JsonValueKind.False ? active.GetBoolean() : null);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static string BuildClipboardResponse(
        string requestId, bool ok, string? text = null, string? imageBase64 = null, string? error = null) =>
        JsonSerializer.Serialize(new { type = "clipboard.response", requestId, ok, text, imageBase64, error }, JsonOptions);

    public static string BuildThemeUpdateScript(WinUiThemeTokens tokens) =>
        $"window.__thyraWinUiApplyTheme && window.__thyraWinUiApplyTheme({SerializeTheme(tokens)});";

    public static string BuildResumeDispatchScript() =>
        "window.dispatchEvent(new Event('prothyra:resume'));";

    internal static string SerializeTheme(WinUiThemeTokens tokens) =>
        JsonSerializer.Serialize(new
        {
            tokens.IsDark,
            tokens.AccentHex,
            tokens.AccentLightHex,
            tokens.AccentDarkHex,
            tokens.EnableFluentWebTheme,
            tokens.SyncWindowsAccentColor,
            tokens.BackdropName,
            css = FluentBridgeScriptGenerator.BuildFluentCss(tokens),
        }, JsonOptions);

    private static string? GetString(JsonElement element, string name)
    {
        return element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var property)
            && property.ValueKind == JsonValueKind.String ? property.GetString() : null;
    }

    private static string? ReadString(JsonElement root, JsonElement payload, string name)
    {
        var value = ReadField(root, payload, name);
        return value.ValueKind == JsonValueKind.String ? value.GetString() : null;
    }

    private static JsonElement ReadField(JsonElement root, JsonElement payload, string name) =>
        root.TryGetProperty(name, out var value) || (payload.ValueKind == JsonValueKind.Object
            && payload.TryGetProperty(name, out value)) ? value : default;
}
