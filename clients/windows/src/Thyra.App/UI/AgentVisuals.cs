using System.Text;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Thyra.Core.Protocol;
using Windows.UI;

namespace Thyra.App.UI;

public enum AgentKind
{
    Pi,
    Claude,
    Codex,
    Gemini,
    Cursor,
    Devin,
    Agy,
    Cline,
    Omp,
    OpenCode,
    Copilot,
    Kimi,
    Kiro,
    Droid,
    Amp,
    Grok,
    Hermes,
    Kilo,
    QoderCli,
    Shell,
    Unknown,
}

public sealed record AgentVisualProfile(
    AgentKind Kind,
    string DisplayName,
    Color AccentColor,
    Color BadgeBackground,
    Color BadgeBorder,
    Color SelectedBackground,
    Color SelectedBorder,
    string FallbackGlyph);

/// <summary>
/// Brand classification, calibrated light/dark palettes, cached official product SVGs,
/// and reusable SolidColorBrush instances for every coding agent recognized by Thyra.
/// </summary>
public static class AgentVisuals
{
    private static readonly Dictionary<(AgentKind Kind, bool IsDark), AgentVisualProfile> ProfileCache = [];
    private static readonly Dictionary<(AgentKind Kind, bool IsDark), SvgImageSource?> SvgCache = [];
    private static readonly Dictionary<uint, SolidColorBrush> BrushCache = [];

    /// <summary>
    /// Classifies a Herdr pane agent string using the exact matching rules from thyra/web/src/agentKind.ts,
    /// mapping empty/shell values to <see cref="AgentKind.Shell"/>.
    /// </summary>
    public static AgentKind Classify(string? agent)
    {
        if (string.IsNullOrWhiteSpace(agent))
            return AgentKind.Shell;

        var name = Normalize(agent);
        if (name.Length == 0)
            return AgentKind.Shell;

        return name switch
        {
            "pi" or "pi-agent" or "pi-coding-agent" => AgentKind.Pi,
            "claude" or "claude-code" => AgentKind.Claude,
            "codex" => AgentKind.Codex,
            "gemini" or "gemini-cli" => AgentKind.Gemini,
            "cursor" or "cursor-agent" => AgentKind.Cursor,
            "devin" or "devin-cli" => AgentKind.Devin,
            "agy" or "antigravity" or "antigravity-cli" => AgentKind.Agy,
            "cline" => AgentKind.Cline,
            "omp" => AgentKind.Omp,
            "opencode" or "open-code" => AgentKind.OpenCode,
            "copilot" or "github-copilot" or "ghcs" => AgentKind.Copilot,
            "kimi" or "kimi-code" => AgentKind.Kimi,
            "kiro" or "kiro-cli" => AgentKind.Kiro,
            "droid" => AgentKind.Droid,
            "amp" or "amp-local" => AgentKind.Amp,
            "grok" or "grok-build" => AgentKind.Grok,
            "hermes" or "hermes-agent" => AgentKind.Hermes,
            "kilo" or "kilo-code" => AgentKind.Kilo,
            "qodercli" or "qoderclicn" or "qoder" or "qodercn" => AgentKind.QoderCli,
            "shell" or "bash" or "zsh" or "fish" or "sh" or "pwsh" or "powershell" or "cmd"
                or "nu" or "nushell" or "elvish" or "tcsh" or "ksh" => AgentKind.Shell,
            _ => AgentKind.Unknown,
        };
    }

    public static AgentKind ClassifyPane(PaneInfo pane)
    {
        if (!string.IsNullOrWhiteSpace(pane.Agent))
        {
            var kind = Classify(pane.Agent);
            if (kind != AgentKind.Unknown)
                return kind;
        }

        if (!string.IsNullOrWhiteSpace(pane.DisplayAgent))
        {
            var kind = Classify(pane.DisplayAgent);
            if (kind != AgentKind.Unknown)
                return kind;
        }

        return string.IsNullOrWhiteSpace(pane.Agent) && string.IsNullOrWhiteSpace(pane.DisplayAgent)
            ? AgentKind.Shell
            : AgentKind.Unknown;
    }

    public static bool IsAgentPane(PaneInfo pane) =>
        (!string.IsNullOrWhiteSpace(pane.Agent) || !string.IsNullOrWhiteSpace(pane.DisplayAgent))
        && ClassifyPane(pane) != AgentKind.Shell;

    public static string GetDisplayName(PaneInfo pane)
    {
        var kind = ClassifyPane(pane);
        if (kind != AgentKind.Unknown)
            return GetProfile(kind, isDark: true).DisplayName;
        if (!string.IsNullOrWhiteSpace(pane.DisplayAgent))
            return pane.DisplayAgent.Trim();
        if (!string.IsNullOrWhiteSpace(pane.Agent))
            return pane.Agent.Trim();
        return "Agent";
    }

    public static AgentVisualProfile GetProfile(AgentKind kind, bool isDark)
    {
        var key = (kind, isDark);
        if (ProfileCache.TryGetValue(key, out var cached))
            return cached;

        var profile = BuildProfile(kind, isDark);
        ProfileCache[key] = profile;
        return profile;
    }

    public static SvgImageSource? GetSvgSource(AgentKind kind, bool isDark)
    {
        var key = (kind, isDark);
        if (SvgCache.TryGetValue(key, out var cached))
            return cached;

        var fileName = GetSvgFileName(kind, isDark);
        SvgImageSource? source = null;
        if (fileName is not null)
        {
            var fullPath = Path.Combine(AppContext.BaseDirectory, "Assets", "Agents", fileName);
            if (File.Exists(fullPath))
            {
                source = new SvgImageSource(new Uri(fullPath))
                {
                    RasterizePixelWidth = 48,
                    RasterizePixelHeight = 48,
                };
            }
        }

        SvgCache[key] = source;
        return source;
    }

    public static SolidColorBrush GetBrush(Color color)
    {
        uint key = ((uint)color.A << 24) | ((uint)color.R << 16) | ((uint)color.G << 8) | color.B;
        if (BrushCache.TryGetValue(key, out var cached))
            return cached;

        var brush = new SolidColorBrush(color);
        BrushCache[key] = brush;
        return brush;
    }

    public static Color WithAlpha(Color color, byte alpha) =>
        Color.FromArgb(alpha, color.R, color.G, color.B);

    private static string? GetSvgFileName(AgentKind kind, bool isDark) => kind switch
    {
        AgentKind.Claude => "claude.svg",
        AgentKind.Codex => "codex.svg",
        AgentKind.Gemini => "gemini.svg",
        AgentKind.Amp => "amp.svg",
        AgentKind.Agy => "agy.svg",
        AgentKind.Devin => "devin.svg",
        AgentKind.Kimi => "kimi.svg",
        AgentKind.Kiro => "kiro.svg",
        AgentKind.Cursor => isDark ? "cursor-dark.svg" : "cursor-light.svg",
        AgentKind.Copilot => isDark ? "copilot-dark.svg" : "copilot-light.svg",
        AgentKind.OpenCode => isDark ? "opencode-dark.svg" : "opencode-light.svg",
        AgentKind.Pi => isDark ? "pi-dark.svg" : "pi-light.svg",
        AgentKind.Cline => isDark ? "cline-dark.svg" : "cline-light.svg",
        AgentKind.Grok => isDark ? "grok-dark.svg" : "grok-light.svg",
        AgentKind.Kilo => isDark ? "kilo-dark.svg" : "kilo-light.svg",
        AgentKind.QoderCli => isDark ? "qodercli-dark.svg" : "qodercli-light.svg",
        AgentKind.Shell => isDark ? "shell-dark.svg" : "shell-light.svg",
        _ => null,
    };

    private static AgentVisualProfile BuildProfile(AgentKind kind, bool isDark) => kind switch
    {
        AgentKind.Claude => Make(kind, "Claude Code", isDark, Rgb(0xD9, 0x77, 0x57), Rgb(0xC2, 0x55, 0x33)),
        AgentKind.Codex => Make(kind, "Codex", isDark, Rgb(0x7A, 0x9D, 0xFF), Rgb(0x3B, 0x49, 0xDF)),
        AgentKind.Cursor => Make(kind, "Cursor", isDark, Rgb(0xE4, 0xE4, 0xE7), Rgb(0x27, 0x27, 0x2A), neutral: true),
        AgentKind.Gemini => Make(kind, "Gemini CLI", isDark, Rgb(0x60, 0xA5, 0xFA), Rgb(0x25, 0x63, 0xEB)),
        AgentKind.Copilot => Make(kind, "GitHub Copilot", isDark, Rgb(0x79, 0xB8, 0xFF), Rgb(0x1D, 0x4E, 0xD8)),
        AgentKind.OpenCode => Make(kind, "OpenCode", isDark, Rgb(0xC0, 0x84, 0xFC), Rgb(0x7E, 0x22, 0xCE)),
        AgentKind.Pi => Make(kind, "Pi", isDark, Rgb(0x34, 0xD3, 0x99), Rgb(0x05, 0x96, 0x69)),
        AgentKind.Devin => Make(kind, "Devin", isDark, Rgb(0x22, 0xD3, 0xEE), Rgb(0x08, 0x91, 0xB2)),
        AgentKind.Agy => Make(kind, "Antigravity", isDark, Rgb(0x81, 0x8C, 0xF8), Rgb(0x4F, 0x46, 0xE5)),
        AgentKind.Cline => Make(kind, "Cline", isDark, Rgb(0xA1, 0xA1, 0xAA), Rgb(0x3F, 0x3F, 0x46), neutral: true),
        AgentKind.Grok => Make(kind, "Grok", isDark, Rgb(0xFB, 0xBF, 0x24), Rgb(0xB4, 0x53, 0x09)),
        AgentKind.Kimi => Make(kind, "Kimi", isDark, Rgb(0x38, 0xBD, 0xF8), Rgb(0x02, 0x84, 0xC7)),
        AgentKind.Kiro => Make(kind, "Kiro", isDark, Rgb(0xA7, 0x8B, 0xFA), Rgb(0x6D, 0x28, 0xD9)),
        AgentKind.Amp => Make(kind, "Amp", isDark, Rgb(0xFB, 0x71, 0x85), Rgb(0xE1, 0x1D, 0x48)),
        AgentKind.Kilo => Make(kind, "Kilo Code", isDark, Rgb(0xD8, 0xB4, 0xFE), Rgb(0x7C, 0x3A, 0xED)),
        AgentKind.QoderCli => Make(kind, "Qoder", isDark, Rgb(0x2A, 0xDB, 0x5C), Rgb(0x15, 0x80, 0x3D)),
        AgentKind.Omp => Make(kind, "OMP", isDark, Rgb(0x2D, 0xD4, 0xBF), Rgb(0x0D, 0x94, 0x88)),
        AgentKind.Droid => Make(kind, "Droid", isDark, Rgb(0x4A, 0xDE, 0x80), Rgb(0x15, 0x80, 0x3D)),
        AgentKind.Hermes => Make(kind, "Hermes", isDark, Rgb(0xFB, 0x92, 0x3C), Rgb(0xC2, 0x41, 0x0C)),
        AgentKind.Shell => Make(kind, "Shell", isDark, Rgb(0x94, 0xA3, 0xB8), Rgb(0x47, 0x55, 0x69),
            fallbackGlyph: "\uE756", neutral: true),
        _ => Make(kind, "Agent", isDark, Rgb(0xA1, 0xA1, 0xAA), Rgb(0x52, 0x52, 0x5B), neutral: true),
    };

    private static AgentVisualProfile Make(
        AgentKind kind,
        string displayName,
        bool isDark,
        Color darkAccent,
        Color lightAccent,
        string fallbackGlyph = "\uE99A",
        bool neutral = false)
    {
        var accent = isDark ? darkAccent : lightAccent;
        byte badgeBg = isDark ? (neutral ? (byte)26 : (byte)34) : (neutral ? (byte)18 : (byte)24);
        byte badgeBorder = isDark ? (neutral ? (byte)56 : (byte)72) : (neutral ? (byte)42 : (byte)56);
        byte selBg = isDark ? (neutral ? (byte)24 : (byte)28) : (neutral ? (byte)16 : (byte)20);
        byte selBorder = isDark ? (neutral ? (byte)70 : (byte)85) : (neutral ? (byte)52 : (byte)68);
        return new AgentVisualProfile(
            kind,
            displayName,
            accent,
            WithAlpha(accent, badgeBg),
            WithAlpha(accent, badgeBorder),
            WithAlpha(accent, selBg),
            WithAlpha(accent, selBorder),
            fallbackGlyph);
    }

    private static Color Rgb(byte r, byte g, byte b) => Color.FromArgb(255, r, g, b);

    private static string Normalize(string value)
    {
        var trimmed = value.Trim().ToLowerInvariant();
        if (trimmed.EndsWith(".exe", StringComparison.Ordinal))
            trimmed = trimmed[..^4];

        var builder = new StringBuilder(trimmed.Length);
        bool inSeparator = false;
        foreach (char ch in trimmed)
        {
            if (ch == '_' || char.IsWhiteSpace(ch))
            {
                if (!inSeparator)
                {
                    builder.Append('-');
                    inSeparator = true;
                }
            }
            else
            {
                builder.Append(ch);
                inSeparator = false;
            }
        }

        return builder.ToString();
    }
}
