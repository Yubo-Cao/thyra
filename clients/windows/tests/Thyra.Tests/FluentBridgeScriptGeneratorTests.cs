using Thyra.Core.Models;
using Thyra.Core.Services;

namespace Thyra.Tests;

public sealed class FluentBridgeScriptGeneratorTests
{
    internal static readonly WinUiThemeTokens Tokens = new(
        true, "#1278DA", "#61CDFF", "#005FB8", true, true, "MicaAlt");

    [Fact]
    public void DocumentStartDeclaresTheThyraContract()
    {
        var script = FluentBridgeScriptGenerator.BuildDocumentStartScript("1.2.3", Tokens);

        Assert.Contains("Object.defineProperty(window, \"prothyra\"", script);
        Assert.Contains("\"clipboard.read\", \"clipboard.write\", \"lifecycle.resume\", \"keyboard.fullCapture\"", script);
        Assert.Contains("platform: \"windows\", designSystem: \"winui3\"", script);
        Assert.Contains("const version = \"1.2.3\";", script);
        Assert.Contains("document.getElementById(styleId)", script);
        Assert.Contains("thyra-winui3-fluent", script);
        Assert.Contains("root.dataset.thyraTheme = theme.isDark ? \"dark\" : \"light\"", script);
        Assert.Contains("style?.remove()", script);
    }

    [Fact]
    public void InstallsClipboardNotificationsAndLiveTabTitleBridge()
    {
        var script = FluentBridgeScriptGenerator.BuildDocumentStartScript("1.0.0", Tokens);

        Assert.Contains("window.chrome?.webview", script);
        Assert.Contains("transport.addEventListener(\"message\"", script);
        Assert.Contains("window.__thyraWinUiResolve", script);
        Assert.Contains("clipboard.readText", script);
        Assert.Contains("clipboard.readImage", script);
        Assert.Contains("clipboard.writeText", script);
        Assert.Contains("clipboard.writeImage", script);
        Assert.Contains("window.Notification = NativeNotification", script);
        Assert.Contains("registration.showNotification = async", script);
        Assert.Contains("type: \"notification.show\"", script);
        Assert.Contains("new MutationObserver", script);
        Assert.Contains("type: \"tab.status\"", script);
    }

    [Fact]
    public void FluentCssStylesChromeAndPreservesTerminalGeometry()
    {
        var css = FluentBridgeScriptGenerator.BuildFluentCss(Tokens);

        Assert.Contains("\"Segoe UI Variable Text\", \"Segoe UI Variable Display\", \"Segoe UI\", system-ui, sans-serif", css);
        Assert.Contains("--accent: #1278DA", css);
        Assert.Contains("--focus: #61CDFF", css);
        Assert.Contains("border-radius: 4px", css);
        Assert.Contains("border-radius: 8px", css);
        Assert.Contains("width: 6px", css);
        Assert.DoesNotContain(".terminal-engine", css);
        Assert.DoesNotContain(".terminal-screen", css);
        Assert.DoesNotContain("canvas", css);
        Assert.DoesNotContain(".prompt-editor", css);
        Assert.DoesNotContain("monospace", css);
    }

    [Fact]
    public void LightAndDarkModesUseTheirCorrespondingAccentVariants()
    {
        var lightCss = FluentBridgeScriptGenerator.BuildFluentCss(Tokens with { IsDark = false });
        var darkCss = FluentBridgeScriptGenerator.BuildFluentCss(Tokens);

        Assert.Contains("--focus: #005FB8", lightCss);
        Assert.Contains("--focus: #61CDFF", darkCss);
        Assert.Contains("rgb(0 0 0 / 14%)", lightCss);
        Assert.Contains("rgb(255 255 255 / 12%)", darkCss);
    }

    [Fact]
    public void DisabledAccentSyncLeavesWebAccentsAlone()
    {
        var css = FluentBridgeScriptGenerator.BuildFluentCss(Tokens with { SyncWindowsAccentColor = false });

        Assert.Contains("--font-sans", css);
        Assert.DoesNotContain("--accent:", css);
        Assert.DoesNotContain("--focus:", css);
    }

    [Fact]
    public void DisabledFluentThemeProducesEmptyCss()
    {
        var disabled = Tokens with { EnableFluentWebTheme = false };

        Assert.Empty(FluentBridgeScriptGenerator.BuildFluentCss(disabled));
        Assert.Contains("\"enableFluentWebTheme\":false", BridgeMessageParser.BuildThemeUpdateScript(disabled));
    }

    [Theory]
    [InlineData("#123456; } body { display:none")]
    [InlineData("chartreuse")]
    [InlineData("#123")]
    [InlineData("#12zz90")]
    [InlineData("#123456\n")]
    public void InvalidAccentValuesCannotEnterStylesheet(string invalid)
    {
        var css = FluentBridgeScriptGenerator.BuildFluentCss(Tokens with
        {
            AccentHex = invalid, AccentLightHex = invalid, AccentDarkHex = invalid
        });

        Assert.DoesNotContain(invalid, css);
        Assert.Contains("--accent: #60CDFF", css);
        Assert.Contains("--focus: #60CDFF", css);
    }

    [Fact]
    public void ScriptEscapesTheApplicationVersion()
    {
        var script = FluentBridgeScriptGenerator.BuildDocumentStartScript("v1\";</script><script>attack()", Tokens);

        Assert.DoesNotContain("</script>", script);
        Assert.Contains("v1\\u0022;\\u003C/script\\u003E", script);
    }
}
