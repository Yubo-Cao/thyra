using System.Text.Json;
using Wire = Thyra.Core.Protocol.Generated;

namespace Thyra.Tests;

public sealed class GeneratedProtocolTests
{
    [Fact]
    public void DistinguishesMicrophoneControlsFromPause()
    {
        const string close = """{"type":"remote_mic","channel":5,"code":4100}""";
        var mic = Assert.IsType<Wire.BridgeControlMsg.AsRemoteMicControl>(
            JsonSerializer.Deserialize<Wire.BridgeControlMsg>(close));
        Assert.Equal(5, mic.Value.Channel);
        Assert.IsType<Wire.BridgeControlMsg.AsPauseConnectionControl>(
            JsonSerializer.Deserialize<Wire.BridgeControlMsg>("""{"type":"pause_connection"}"""));
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize<Wire.BridgeControlMsg>("""{"type":"remote_mic"}"""));
    }

    [Fact]
    public void ReadsTypedPushAndWritesRowTuples()
    {
        const string json = """
            {"connection_id":"alpha","terminal":{"terminal_id":"t","full":true,"width":4,"height":2,
            "frame_seq":9,"base_seq":4,"changed":[[1,"new"]],"future_field":true}}
            """;
        var push = Assert.IsType<Wire.ServerPush.AsFrameMessage>(JsonSerializer.Deserialize<Wire.ServerPush>(json));
        var delta = Assert.IsType<Wire.WireFrame.AsDeltaFrame>(push.Value.Terminal).Value;
        Assert.Equal(new Wire.ChangedRow(1, "new"), Assert.Single(delta.Changed));
        Assert.Equal("""[[1,"new"]]""", JsonSerializer.Serialize(delta.Changed));
    }

    [Fact]
    public void PreservesFutureEncodingsAndOmitsAbsentStreamSettings()
    {
        var value = JsonSerializer.Deserialize<Wire.TerminalStreamParams>("""{"encoding":"next","future":3}""");
        Assert.Equal("""{"encoding":"next"}""", JsonSerializer.Serialize(value));
        var rename = new Wire.PaneRenameParams { PaneId = "p", Label = null };
        Assert.Equal(JsonValueKind.Null, JsonSerializer.SerializeToElement(rename).GetProperty("label").ValueKind);
    }
}
