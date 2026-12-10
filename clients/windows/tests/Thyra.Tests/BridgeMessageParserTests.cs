using System.Text.Json;
using Thyra.Core.Services;

namespace Thyra.Tests;

public sealed class BridgeMessageParserTests
{
    [Theory]
    [InlineData("clipboard.readText")]
    [InlineData("clipboard.writeText")]
    [InlineData("clipboard.readImage")]
    [InlineData("clipboard.writeImage")]
    [InlineData("notification.show")]
    [InlineData("tab.status")]
    [InlineData("host.openExternal")]
    [InlineData("host.openSettings")]
    [InlineData("host.ready")]
    public void ParsesEverySupportedMessageType(string type)
    {
        var message = BridgeMessageParser.TryParse(JsonSerializer.Serialize(new { type, requestId = "r1" }));

        Assert.NotNull(message);
        Assert.Equal(type, message.Type);
        Assert.Equal("r1", message.RequestId);
    }

    [Fact]
    public void ExtractsFlatFieldsAndPreservesPayload()
    {
        var message = BridgeMessageParser.TryParse("""
            {
              "type":"notification.show",
              "title":"Agent",
              "body":"Done",
              "tag":"pane-1",
              "active":false,
              "payload":{"title":"Ignored fallback","url":"https://dev.yubo.fun","text":"Sample","imageBase64":"AA=="}
            }
            """);

        Assert.NotNull(message);
        Assert.Equal("Agent", message.Title);
        Assert.Equal("Done", message.Body);
        Assert.Equal("pane-1", message.Tag);
        Assert.False(message.Active ?? true);
        Assert.Equal("https://dev.yubo.fun", message.Url);
        Assert.Equal("Sample", message.Text);
        Assert.Equal("AA==", message.ImageBase64);
        Assert.NotNull(message.PayloadJson);
        using var payload = JsonDocument.Parse(message.PayloadJson);
        Assert.Equal("Ignored fallback", payload.RootElement.GetProperty("title").GetString());
    }

    [Theory]
    [InlineData("")]
    [InlineData("{")]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("\"host.ready\"")]
    [InlineData("{}")]
    [InlineData("{\"type\":1}")]
    [InlineData("{\"type\":\"unknown\"}")]
    public void IgnoresMalformedAndUnsupportedMessages(string json) =>
        Assert.Null(BridgeMessageParser.TryParse(json));

    [Fact]
    public void IgnoresMalformedOptionalFields()
    {
        var message = BridgeMessageParser.TryParse("""
            {"type":"tab.status","title":42,"active":"true","payload":[]}
            """);

        Assert.NotNull(message);
        Assert.Null(message.Title);
        Assert.Null(message.Active);
        Assert.Equal("[]", message.PayloadJson);
    }

    [Fact]
    public void ClipboardResponseEscapesAndPreservesValues()
    {
        const string text = "line one\n<clipboard> \"quoted\"";
        var json = BridgeMessageParser.BuildClipboardResponse("a\"1", true, text, "AA==");

        using var response = JsonDocument.Parse(json);
        var root = response.RootElement;
        Assert.Equal("a\"1", root.GetProperty("requestId").GetString());
        Assert.True(root.GetProperty("ok").GetBoolean());
        Assert.Equal(text, root.GetProperty("text").GetString());
        Assert.Equal("AA==", root.GetProperty("imageBase64").GetString());
        Assert.Equal(JsonValueKind.Null, root.GetProperty("error").ValueKind);
    }

    [Fact]
    public void ClipboardFailurePreservesError()
    {
        var json = BridgeMessageParser.BuildClipboardResponse("r1", false, error: "Clipboard busy");

        using var response = JsonDocument.Parse(json);
        Assert.False(response.RootElement.GetProperty("ok").GetBoolean());
        Assert.Equal("Clipboard busy", response.RootElement.GetProperty("error").GetString());
    }

    [Fact]
    public void ThemeUpdateContainsSafeJsonAndLiveCss()
    {
        var tokens = FluentBridgeScriptGeneratorTests.Tokens with { IsDark = false, BackdropName = "</script>" };
        var script = BridgeMessageParser.BuildThemeUpdateScript(tokens);
        const string prefix = "window.__thyraWinUiApplyTheme && window.__thyraWinUiApplyTheme(";

        Assert.StartsWith(prefix, script);
        Assert.EndsWith(");", script);
        Assert.DoesNotContain("</script>", script);
        using var payload = JsonDocument.Parse(script[prefix.Length..^2]);
        Assert.False(payload.RootElement.GetProperty("isDark").GetBoolean());
        Assert.Equal("</script>", payload.RootElement.GetProperty("backdropName").GetString());
        Assert.Equal(FluentBridgeScriptGenerator.BuildFluentCss(tokens), payload.RootElement.GetProperty("css").GetString());
    }

    [Fact]
    public void ResumeDispatchUsesThyraEventName() =>
        Assert.Equal("window.dispatchEvent(new Event('prothyra:resume'));", BridgeMessageParser.BuildResumeDispatchScript());
}
