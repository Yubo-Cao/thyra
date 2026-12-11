using System.Text;
using Thyra.Core.Protocol;

namespace Thyra.Tests;

public sealed class VtInputEncoderTests
{
    [Theory]
    [InlineData(0x25, 'D')]
    [InlineData(0x26, 'A')]
    [InlineData(0x27, 'C')]
    [InlineData(0x28, 'B')]
    [InlineData(0x24, 'H')]
    [InlineData(0x23, 'F')]
    public void CursorKeysSupportNormalApplicationAndModifiedModes(int virtualKey, char final)
    {
        Assert.Equal($"\x1b[{final}", Key(virtualKey));
        Assert.Equal($"\x1bO{final}", Key(virtualKey, appCursor: true));
        Assert.Equal($"\x1b[1;2{final}", Key(virtualKey, shift: true));
        Assert.Equal($"\x1b[1;3{final}", Key(virtualKey, alt: true));
        Assert.Equal($"\x1b[1;5{final}", Key(virtualKey, ctrl: true));
        Assert.Equal($"\x1b[1;8{final}", Key(virtualKey, ctrl: true, shift: true, alt: true, appCursor: true));
    }

    [Theory]
    [InlineData(0x70, "\x1bOP", "\x1b[1;6P")]
    [InlineData(0x71, "\x1bOQ", "\x1b[1;6Q")]
    [InlineData(0x72, "\x1bOR", "\x1b[1;6R")]
    [InlineData(0x73, "\x1bOS", "\x1b[1;6S")]
    [InlineData(0x74, "\x1b[15~", "\x1b[15;6~")]
    [InlineData(0x75, "\x1b[17~", "\x1b[17;6~")]
    [InlineData(0x76, "\x1b[18~", "\x1b[18;6~")]
    [InlineData(0x77, "\x1b[19~", "\x1b[19;6~")]
    [InlineData(0x78, "\x1b[20~", "\x1b[20;6~")]
    [InlineData(0x79, "\x1b[21~", "\x1b[21;6~")]
    [InlineData(0x7a, "\x1b[23~", "\x1b[23;6~")]
    [InlineData(0x7b, "\x1b[24~", "\x1b[24;6~")]
    [InlineData(0x2d, "\x1b[2~", "\x1b[2;6~")]
    [InlineData(0x2e, "\x1b[3~", "\x1b[3;6~")]
    [InlineData(0x21, "\x1b[5~", "\x1b[5;6~")]
    [InlineData(0x22, "\x1b[6~", "\x1b[6;6~")]
    public void FunctionAndNavigationKeysCarryModifiers(int virtualKey, string plain, string modified)
    {
        Assert.Equal(plain, Key(virtualKey));
        Assert.Equal(modified, Key(virtualKey, ctrl: true, shift: true));
    }

    [Fact]
    public void ControlLettersMapToTheC0Range()
    {
        for (var key = 'A'; key <= 'Z'; key++)
        {
            Assert.Equal(((char)(key - 0x40)).ToString(), Key(key, ctrl: true));
            Assert.Equal(((char)(key - 0x40)).ToString(), Key(key, ctrl: true, shift: true));
        }
    }

    [Theory]
    [InlineData(0x0d, false, false, false, "\r")]
    [InlineData(0x0d, false, true, false, "\n")]
    [InlineData(0x0d, false, false, true, "\x1b\r")]
    [InlineData(0x08, false, false, false, "\x7f")]
    [InlineData(0x08, true, false, false, "\b")]
    [InlineData(0x08, false, false, true, "\x1b\x7f")]
    [InlineData(0x09, false, false, false, "\t")]
    [InlineData(0x09, false, true, false, "\x1b[Z")]
    [InlineData(0x1b, false, false, false, "\x1b")]
    [InlineData(0xdb, true, false, false, "\x1b")]
    [InlineData(0xdc, true, false, false, "\x1c")]
    [InlineData(0xdd, true, false, false, "\x1d")]
    [InlineData(0x20, true, false, false, "\0")]
    [InlineData(0xbf, true, false, false, "\x1f")]
    [InlineData(0xbd, true, true, false, "\x1f")]
    [InlineData(0x41, false, false, true, "\x1b" + "a")]
    [InlineData(0x32, false, true, true, "\x1b@")]
    [InlineData(0x41, false, false, false, null)]
    public void EncodesSpecialControlAndAltKeys(int key, bool ctrl, bool shift, bool alt, string? expected) =>
        Assert.Equal(expected, Key(key, ctrl, shift, alt));

    [Fact]
    public void PasteWrapsUtf8AndStripsEmbeddedClosingMarkers()
    {
        const string input = "λ\n\x1b[2\x1b[201~01~text\x1b[201~";
        Assert.Equal(Encoding.UTF8.GetBytes("λ"), VtInputEncoder.EncodeText("λ"));
        Assert.Equal(input.Replace('\n', '\r'), Encoding.UTF8.GetString(VtInputEncoder.EncodePaste(input, false)));
        Assert.Equal("\x1b[200~λ\rtext\x1b[201~", Encoding.UTF8.GetString(VtInputEncoder.EncodePaste(input, true)));
    }

    [Theory]
    [InlineData(0, true, false, "\x1b[<0;15;3M")]
    [InlineData(2, false, true, "\x1b[<30;15;3m")]
    [InlineData(64, true, false, "\x1b[<64;15;3M")]
    [InlineData(65, true, true, "\x1b[<93;15;3M")]
    public void MouseEncodesPressReleaseWheelAndModifiers(int button, bool pressed, bool modified, string expected) =>
        Assert.Equal(expected,
            Encoding.UTF8.GetString(VtInputEncoder.EncodeSgrMouse(button, 15, 3, pressed, modified, modified, modified)));

    private static string? Key(int key, bool ctrl = false, bool shift = false, bool alt = false, bool appCursor = false)
    {
        var data = VtInputEncoder.EncodeKey(key, ctrl, shift, alt, appCursor);
        return data is null ? null : Encoding.UTF8.GetString(data);
    }
}
