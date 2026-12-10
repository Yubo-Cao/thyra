namespace Thyra.Core.Models;

public sealed record WinUiThemeTokens(
    bool IsDark,
    string AccentHex,
    string AccentLightHex,
    string AccentDarkHex,
    bool EnableFluentWebTheme,
    bool SyncWindowsAccentColor,
    string BackdropName);

public sealed record BridgeRequest(
    string Type,
    string? RequestId,
    string? PayloadJson,
    string? Text,
    string? Title,
    string? Body,
    string? Tag,
    string? ImageBase64,
    string? Url,
    bool? Active);
