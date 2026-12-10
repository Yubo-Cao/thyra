using Thyra.Core.Themes;

namespace Thyra.Tests;

public sealed class TerminalThemePresetsTests
{
    [Fact]
    public void EachPresetHasSixteenOpaqueAnsiColors()
    {
        Assert.Equal(new[] { "catppuccin-mocha", "tokyo-night", "one-dark", "campbell", "solarized-dark",
            "catppuccin-latte", "github-light" }, TerminalThemePresets.All.Select(palette => palette.Id));
        foreach (var palette in TerminalThemePresets.All)
        {
            Assert.Equal(16, palette.Ansi16Argb.Length);
            Assert.All(palette.Ansi16Argb, color => Assert.Equal(0xffu, color >> 24));
            Assert.NotEqual(palette.ForegroundArgb, palette.BackgroundArgb);
        }
    }

    [Theory]
    [InlineData("auto", true, "catppuccin-mocha")]
    [InlineData("auto", false, "catppuccin-latte")]
    [InlineData(null, false, "catppuccin-latte")]
    [InlineData("unknown", true, "catppuccin-mocha")]
    [InlineData("TOKYO-NIGHT", false, "tokyo-night")]
    [InlineData("github-light", true, "github-light")]
    public void ResolvesExplicitThemeOrSystemDefault(string? id, bool systemDark, string expected) =>
        Assert.Equal(expected, TerminalThemePresets.Resolve(id, systemDark).Id);

    [Theory]
    [InlineData(0xffcdd6f4u, "#cdd6f4")]
    [InlineData(0x800000ffu, "#0000ff")]
    [InlineData(0u, "#000000")]
    public void FormatsSixDigitRgbWithoutAlpha(uint argb, string expected) =>
        Assert.Equal(expected, TerminalThemePresets.ToHexRgb(argb));
}
