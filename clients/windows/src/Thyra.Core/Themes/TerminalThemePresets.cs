using System.Globalization;

namespace Thyra.Core.Themes;

public sealed record TerminalThemePalette(
    string Id,
    string Name,
    bool IsDark,
    uint ForegroundArgb,
    uint BackgroundArgb,
    uint CursorArgb,
    uint SelectionArgb,
    uint[] Ansi16Argb);

public static class TerminalThemePresets
{
    public static IReadOnlyList<TerminalThemePalette> All { get; } = Array.AsReadOnly(new[]
    {
        Palette("catppuccin-mocha", "Catppuccin Mocha", true, 0xcdd6f4, 0x1e1e2e, 0xf5e0dc, 0x45475a,
            0x45475a, 0xf38ba8, 0xa6e3a1, 0xf9e2af, 0x89b4fa, 0xf5c2e7, 0x94e2d5, 0xbac2de,
            0x585b70, 0xf38ba8, 0xa6e3a1, 0xf9e2af, 0x89b4fa, 0xf5c2e7, 0x94e2d5, 0xa6adc8),
        Palette("tokyo-night", "Tokyo Night", true, 0xc0caf5, 0x1a1b26, 0xc0caf5, 0x33467c,
            0x15161e, 0xf7768e, 0x9ece6a, 0xe0af68, 0x7aa2f7, 0xbb9af7, 0x7dcfff, 0xa9b1d6,
            0x414868, 0xf7768e, 0x9ece6a, 0xe0af68, 0x7aa2f7, 0xbb9af7, 0x7dcfff, 0xc0caf5),
        Palette("one-dark", "One Dark Pro", true, 0xabb2bf, 0x282c34, 0x528bff, 0x3e4451,
            0x282c34, 0xe06c75, 0x98c379, 0xe5c07b, 0x61afef, 0xc678dd, 0x56b6c2, 0xabb2bf,
            0x5c6370, 0xe06c75, 0x98c379, 0xe5c07b, 0x61afef, 0xc678dd, 0x56b6c2, 0xffffff),
        Palette("campbell", "Windows Terminal Campbell", true, 0xcccccc, 0x0c0c0c, 0xffffff, 0x404040,
            0x0c0c0c, 0xc50f1f, 0x13a10e, 0xc19c00, 0x0037da, 0x881798, 0x3a96dd, 0xcccccc,
            0x767676, 0xe74856, 0x16c60c, 0xf9f1a5, 0x3b78ff, 0xb4009e, 0x61d6d6, 0xf2f2f2),
        Palette("solarized-dark", "Solarized Dark", true, 0x839496, 0x002b36, 0x93a1a1, 0x073642,
            0x073642, 0xdc322f, 0x859900, 0xb58900, 0x268bd2, 0xd33682, 0x2aa198, 0xeee8d5,
            0x002b36, 0xcb4b16, 0x586e75, 0x657b83, 0x839496, 0x6c71c4, 0x93a1a1, 0xfdf6e3),
        Palette("catppuccin-latte", "Catppuccin Latte", false, 0x4c4f69, 0xeff1f5, 0xdc8a78, 0xccd0da,
            0x5c5f77, 0xd20f39, 0x40a02b, 0xdf8e1d, 0x1e66f5, 0xea76cb, 0x179299, 0xacb0be,
            0x6c6f85, 0xd20f39, 0x40a02b, 0xdf8e1d, 0x1e66f5, 0xea76cb, 0x179299, 0xbcc0cc),
        Palette("github-light", "GitHub Light", false, 0x24292f, 0xffffff, 0x0969da, 0xb6e3ff,
            0x24292f, 0xcf222e, 0x116329, 0x4d2d00, 0x0969da, 0x8250df, 0x1b7c83, 0x6e7781,
            0x57606a, 0xa40e26, 0x1a7f37, 0x633c01, 0x218bff, 0xa475f9, 0x3192aa, 0x8c959f),
    });

    public static TerminalThemePalette Resolve(string? themeId, bool isSystemDark) =>
        All.FirstOrDefault(palette => string.Equals(palette.Id, themeId, StringComparison.OrdinalIgnoreCase))
        ?? All.First(palette => palette.Id == (isSystemDark ? "catppuccin-mocha" : "catppuccin-latte"));

    public static string ToHexRgb(uint argb) =>
        "#" + (argb & 0xffffff).ToString("x6", CultureInfo.InvariantCulture);

    private static TerminalThemePalette Palette(
        string id, string name, bool dark, uint foreground, uint background, uint cursor, uint selection,
        params uint[] ansi) =>
        new(id, name, dark, Opaque(foreground), Opaque(background), Opaque(cursor), Opaque(selection),
            Array.ConvertAll(ansi, Opaque));

    private static uint Opaque(uint rgb) => 0xff000000 | rgb;
}
