using System.Text;

namespace Thyra.Core.Protocol;

public static class VtInputEncoder
{
    private const string PasteStart = "\x1b[200~";
    private const string PasteEnd = "\x1b[201~";

    public static byte[]? EncodeKey(int virtualKey, bool ctrl, bool shift, bool alt, bool appCursor)
    {
        var modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
        var final = virtualKey switch
        {
            0x25 => 'D', 0x26 => 'A', 0x27 => 'C', 0x28 => 'B',
            0x24 => 'H', 0x23 => 'F',
            0x70 => 'P', 0x71 => 'Q', 0x72 => 'R', 0x73 => 'S',
            _ => '\0',
        };
        if (final != '\0')
        {
            if (modifier != 1)
                return EncodeText(FormattableString.Invariant($"\x1b[1;{modifier}{final}"));

            return EncodeText($"\x1b{(appCursor || virtualKey >= 0x70 ? 'O' : '[')}{final}");
        }

        var tilde = virtualKey switch
        {
            0x2d => 2, 0x2e => 3, 0x21 => 5, 0x22 => 6,
            0x74 => 15, 0x75 => 17, 0x76 => 18, 0x77 => 19,
            0x78 => 20, 0x79 => 21, 0x7a => 23, 0x7b => 24,
            _ => 0,
        };
        if (tilde != 0)
        {
            return EncodeText(modifier == 1
                ? FormattableString.Invariant($"\x1b[{tilde}~")
                : FormattableString.Invariant($"\x1b[{tilde};{modifier}~"));
        }

        if (virtualKey == 0x09 && shift)
            return EncodeText(modifier == 2 ? "\x1b[Z" : FormattableString.Invariant($"\x1b[1;{modifier}Z"));

        var character = virtualKey switch
        {
            0x0d => alt ? '\r' : shift ? '\n' : '\r',
            0x08 => ctrl ? '\b' : '\x7f',
            0x09 => '\t',
            0x1b => '\x1b',
            _ => ctrl ? ControlCharacter(virtualKey, shift) : alt ? PrintableAscii(virtualKey, shift) : null,
        };
        return character is char value ? (alt ? [0x1b, (byte)value] : [(byte)value]) : null;
    }

    public static byte[] EncodeText(string text) => Encoding.UTF8.GetBytes(text);

    /// <summary>xterm's paste normalization: every line ending becomes the carriage return Enter sends.</summary>
    public static string NormalizePasteLineEndings(string text) => text.Replace("\r\n", "\r").Replace('\n', '\r');

    public static byte[] EncodePaste(string text, bool bracketedPaste)
    {
        text = NormalizePasteLineEndings(text);
        if (!bracketedPaste)
            return EncodeText(text);

        if (!text.Contains(PasteEnd, StringComparison.Ordinal))
            return EncodeText(PasteStart + text + PasteEnd);

        // Removing a delimiter can join its neighbors into another delimiter.
        var sanitized = new char[text.Length];
        var length = 0;
        foreach (var character in text)
        {
            sanitized[length++] = character;
            if (character == '~' && length >= PasteEnd.Length
                && sanitized.AsSpan(length - PasteEnd.Length, PasteEnd.Length).SequenceEqual(PasteEnd))
                length -= PasteEnd.Length;
        }

        return EncodeText(PasteStart + new string(sanitized, 0, length) + PasteEnd);
    }

    public static byte[] EncodeSgrMouse(
        int button, int col1Based, int row1Based, bool pressed, bool ctrl, bool shift, bool alt)
    {
        var code = button | (shift ? 4 : 0) | (alt ? 8 : 0) | (ctrl ? 16 : 0);
        var final = pressed ? 'M' : 'm';
        return EncodeText(FormattableString.Invariant($"\x1b[<{code};{col1Based};{row1Based}{final}"));
    }

    private static char? ControlCharacter(int key, bool shift) => key switch
    {
        >= 0x41 and <= 0x5a => (char)(key - 0x40),
        0x20 or 0x32 => '\0',
        0xdb => '\x1b',
        0xdc or 0xe2 => '\x1c',
        0xdd => '\x1d',
        0x36 when shift => '\x1e',
        0xbf => '\x1f',
        0xbd when shift => '\x1f',
        _ => null,
    };

    // Virtual keys have no layout context. The caller supplies actual typed
    // characters separately; these mappings cover ASCII Alt shortcuts.
    private static char? PrintableAscii(int key, bool shift) => key switch
    {
        >= 0x41 and <= 0x5a => (char)(shift ? key : key + 0x20),
        >= 0x30 and <= 0x39 => shift ? ")!@#$%^&*("[key - 0x30] : (char)key,
        >= 0x60 and <= 0x69 => (char)('0' + key - 0x60),
        0x20 => ' ', 0x6a => '*', 0x6b => '+', 0x6d => '-', 0x6e => '.', 0x6f => '/',
        0xba => shift ? ':' : ';', 0xbb => shift ? '+' : '=', 0xbc => shift ? '<' : ',',
        0xbd => shift ? '_' : '-', 0xbe => shift ? '>' : '.', 0xbf => shift ? '?' : '/',
        0xc0 => shift ? '~' : '`', 0xdb => shift ? '{' : '[', 0xdc or 0xe2 => shift ? '|' : '\\',
        0xdd => shift ? '}' : ']', 0xde => shift ? '"' : '\'',
        _ => null,
    };
}
